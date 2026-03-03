/**
 * AgentClient — high-level façade over PredictionsClient for the common
 * market-maker quoting loop.
 *
 * Data flow per market:
 *
 *   startQuoting(marketId, strategy)
 *     │
 *     └── subscribeMarket
 *           │
 *           ├── onBook ──► [quotingInProgress guard]
 *           │                  │
 *           │             computeQuote
 *           │                  │
 *           │             checkLimits
 *           │                  │
 *           │             cancel tracked BID + ASK
 *           │                  │
 *           │             place new BID + ASK
 *           │
 *           └── onFill ──► inventory.applyFill
 *
 * Multi-market state:
 *
 *   markets Map ──► { market-1: QuotingState, market-2: QuotingState, ... }
 *                              │
 *                   { strategy, openBidId, openAskId, quotingInProgress }
 */

import type { OrderBook, SdkError } from '../types.js'
import { ok, type Result } from '../types.js'
import type { PredictionsClient } from '../client.js'
import { InventoryTracker } from '../market-maker/inventory.js'
import { computeQuote, type QuoteStrategy } from '../market-maker/spreads.js'
import { checkLimits } from '../market-maker/risk.js'

// ─── Internal state ───────────────────────────────────────────────────────────

interface QuotingState {
  strategy: QuoteStrategy
  openBidId: string | null
  openAskId: string | null
  /** True while a requote async chain is in flight. Prevents concurrent requotes. */
  quotingInProgress: boolean
}

// ─── AgentClient ──────────────────────────────────────────────────────────────

export class AgentClient {
  private readonly client: PredictionsClient
  private readonly inventory = new InventoryTracker()
  /** Active quoting state keyed by marketId. */
  private readonly markets = new Map<string, QuotingState>()

  constructor(client: PredictionsClient) {
    this.client = client
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Start the quoting loop for a market.
   * If already quoting this market, the strategy is replaced.
   */
  startQuoting(marketId: string, strategy: QuoteStrategy): void {
    const state: QuotingState = {
      strategy,
      openBidId: null,
      openAskId: null,
      quotingInProgress: false,
    }
    this.markets.set(marketId, state)

    this.client.clob.subscribeMarket(marketId, {
      onBook: (book) => {
        const s = this.markets.get(marketId)
        if (!s || s.quotingInProgress) return
        s.quotingInProgress = true
        this._requote(marketId, s, book).finally(() => {
          s.quotingInProgress = false
        })
      },
      onFill: (fill) => {
        this.inventory.applyFill(fill)
        const s = this.markets.get(marketId)
        if (!s) return
        if (fill.orderId === s.openBidId) s.openBidId = null
        if (fill.orderId === s.openAskId) s.openAskId = null
      },
    })
  }

  /**
   * Stop quoting a market: cancel tracked open quotes and unsubscribe.
   */
  async stopQuoting(marketId: string): Promise<void> {
    const state = this.markets.get(marketId)
    if (!state) return

    await this._cancelTracked(state)
    this.markets.delete(marketId)
    this.inventory.clear(marketId)
    this.client.clob.unsubscribeMarket(marketId)
  }

  /**
   * Cancel tracked open orders for a market without stopping the quoting loop.
   * Uses in-memory state — no extra REST call to getOpenOrders.
   *
   * Note: only affects orders tracked by this AgentClient instance. Orders
   * placed directly via client.clob are not affected.
   *
   * @returns Number of successfully cancelled orders.
   */
  async flattenPosition(
    marketId: string,
  ): Promise<Result<{ cancelled: number }, SdkError>> {
    const state = this.markets.get(marketId)
    if (!state) return ok({ cancelled: 0 })

    let cancelled = 0

    if (state.openBidId) {
      const result = await this.client.clob.cancelOrder(state.openBidId)
      if (result.ok) {
        state.openBidId = null
        cancelled++
      } else {
        console.warn(
          `[AgentClient] flattenPosition: cancel BID failed: ${result.error.message}`,
        )
      }
    }

    if (state.openAskId) {
      const result = await this.client.clob.cancelOrder(state.openAskId)
      if (result.ok) {
        state.openAskId = null
        cancelled++
      } else {
        console.warn(
          `[AgentClient] flattenPosition: cancel ASK failed: ${result.error.message}`,
        )
      }
    }

    return ok({ cancelled })
  }

  /** Return the current tracked position for a market. */
  getPosition(marketId: string) {
    return this.inventory.getPosition(marketId)
  }

  /** Stop all quoting loops and disconnect the underlying client. */
  async disconnect(): Promise<void> {
    await Promise.all([...this.markets.keys()].map((id) => this.stopQuoting(id)))
    this.client.disconnect()
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private async _requote(
    marketId: string,
    state: QuotingState,
    book: OrderBook,
  ): Promise<void> {
    const onError =
      state.strategy.onError ??
      ((e: SdkError) => console.error(`[AgentClient] ${e.message}`))

    const position = this.inventory.getPosition(marketId)

    // Risk check
    const risk = checkLimits(position, {
      maxDelta: state.strategy.maxDelta,
      maxLoss: state.strategy.maxLoss,
    })
    if (!risk.canQuote) {
      onError({ code: 'UNKNOWN', message: risk.reason ?? 'Risk limit exceeded' })
      return
    }

    // Compute quote
    const quote = computeQuote(book, position, state.strategy)
    if (!quote) return // book too thin to quote

    // Cancel existing quotes before re-quoting
    await this._cancelTracked(state)

    // Place new quotes in parallel
    const [bidResult, askResult] = await Promise.all([
      this.client.clob.placeOrder({
        marketId,
        side: 'YES',
        type: 'BID',
        price: quote.bidPrice,
        size: quote.size,
      }),
      this.client.clob.placeOrder({
        marketId,
        side: 'YES',
        type: 'ASK',
        price: quote.askPrice,
        size: quote.size,
      }),
    ])

    if (bidResult.ok) {
      state.openBidId = bidResult.value.id
    } else {
      onError(bidResult.error)
    }

    if (askResult.ok) {
      state.openAskId = askResult.value.id
    } else {
      onError(askResult.error)
    }
  }

  private async _cancelTracked(state: QuotingState): Promise<void> {
    if (state.openBidId) {
      const result = await this.client.clob.cancelOrder(state.openBidId)
      if (result.ok) {
        state.openBidId = null
      } else {
        console.warn(
          `[AgentClient] Cancel BID ${state.openBidId} failed: ${result.error.message}`,
        )
      }
    }

    if (state.openAskId) {
      const result = await this.client.clob.cancelOrder(state.openAskId)
      if (result.ok) {
        state.openAskId = null
      } else {
        console.warn(
          `[AgentClient] Cancel ASK ${state.openAskId} failed: ${result.error.message}`,
        )
      }
    }
  }
}
