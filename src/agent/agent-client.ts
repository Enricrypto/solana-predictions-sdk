/**
 * AgentClient — high-level façade over PredictionsClient for the common
 * market-maker quoting loop.
 *
 * Data flow per market:
 *
 *   startQuoting(marketId, strategy)
 *     │
 *     ├── getOpenOrders (ghost-order sweep)
 *     │       └── cancelOrder for each ghost order → onAction STARTUP_CANCEL
 *     │
 *     └── subscribeMarket
 *           │
 *           ├── onBook ──► [quotingInProgress guard]
 *           │                  │
 *           │             computeQuote
 *           │                  │
 *           │             checkLimits
 *           │                  │
 *           │             cancel tracked BID + ASK → onAction ORDER_CANCELLED
 *           │                  │
 *           │             place new BID + ASK   → onAction ORDER_PLACED
 *           │
 *           └── onFill ──► inventory.applyFill
 *
 * Multi-market state:
 *
 *   markets Map ──► { market-1: QuotingState, market-2: QuotingState, ... }
 *                              │
 *                   { marketId, strategy, openBidId, openAskId, quotingInProgress }
 */

import type { OrderBook, SdkError, AgentAction } from '../types.js'
import { ok, type Result } from '../types.js'
import type { PredictionsClient } from '../client.js'
import { InventoryTracker } from '../market-maker/inventory.js'
import { computeQuote, type QuoteStrategy } from '../market-maker/spreads.js'
import { checkLimits } from '../market-maker/risk.js'

// ─── Internal state ───────────────────────────────────────────────────────────

interface QuotingState {
  marketId: string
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
   * Performs a ghost-order sweep on startup: any open orders left from a
   * previous session are cancelled before subscribing.
   * If already quoting this market, the strategy is replaced.
   */
  async startQuoting(marketId: string, strategy: QuoteStrategy): Promise<void> {
    const state: QuotingState = {
      marketId,
      strategy,
      openBidId: null,
      openAskId: null,
      quotingInProgress: false,
    }
    this.markets.set(marketId, state)

    // Ghost-order sweep: cancel any open orders from a prior session.
    const openResult = await this.client.clob.getOpenOrders(marketId)
    if (openResult.ok) {
      await Promise.all(
        openResult.value.map(async (order) => {
          const cancelResult = await this.client.clob.cancelOrder(order.id)
          if (cancelResult.ok) {
            state.strategy.onAction?.({
              type: 'STARTUP_CANCEL',
              marketId,
              orderId: order.id,
            })
          } else {
            console.warn(
              `[AgentClient] startQuoting: ghost-order cancel failed for ${order.id}: ${cancelResult.error.message}`,
            )
          }
        }),
      )
    } else {
      console.warn(
        `[AgentClient] startQuoting: getOpenOrders failed: ${openResult.error.message}`,
      )
    }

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
      const orderId = state.openBidId
      const result = await this.client.clob.cancelOrder(orderId)
      if (result.ok) {
        state.strategy.onAction?.({
          type: 'ORDER_CANCELLED',
          marketId,
          side: 'BID',
          orderId,
        })
        state.openBidId = null
        cancelled++
      } else {
        console.warn(
          `[AgentClient] flattenPosition: cancel BID failed: ${result.error.message}`,
        )
      }
    }

    if (state.openAskId) {
      const orderId = state.openAskId
      const result = await this.client.clob.cancelOrder(orderId)
      if (result.ok) {
        state.strategy.onAction?.({
          type: 'ORDER_CANCELLED',
          marketId,
          side: 'ASK',
          orderId,
        })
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
      const reason = risk.reason ?? 'Risk limit exceeded'
      state.strategy.onAction?.({ type: 'QUOTE_SKIPPED', marketId, reason })
      onError({ code: 'UNKNOWN', message: reason })
      return
    }

    // Compute quote
    const quote = computeQuote(book, position, state.strategy)
    if (!quote) {
      state.strategy.onAction?.({ type: 'QUOTE_SKIPPED', marketId, reason: 'book too thin' })
      return
    }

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
      state.strategy.onAction?.({
        type: 'ORDER_PLACED',
        marketId,
        side: 'BID',
        orderId: bidResult.value.id,
        price: quote.bidPrice,
        size: quote.size,
      })
    } else {
      onError(bidResult.error)
    }

    if (askResult.ok) {
      state.openAskId = askResult.value.id
      state.strategy.onAction?.({
        type: 'ORDER_PLACED',
        marketId,
        side: 'ASK',
        orderId: askResult.value.id,
        price: quote.askPrice,
        size: quote.size,
      })
    } else {
      onError(askResult.error)
    }
  }

  private async _cancelTracked(state: QuotingState): Promise<void> {
    if (state.openBidId) {
      const orderId = state.openBidId
      const result = await this.client.clob.cancelOrder(orderId)
      if (result.ok) {
        state.strategy.onAction?.({
          type: 'ORDER_CANCELLED',
          marketId: state.marketId,
          side: 'BID',
          orderId,
        })
        state.openBidId = null
      } else {
        console.warn(
          `[AgentClient] Cancel BID ${orderId} failed: ${result.error.message}`,
        )
      }
    }

    if (state.openAskId) {
      const orderId = state.openAskId
      const result = await this.client.clob.cancelOrder(orderId)
      if (result.ok) {
        state.strategy.onAction?.({
          type: 'ORDER_CANCELLED',
          marketId: state.marketId,
          side: 'ASK',
          orderId,
        })
        state.openAskId = null
      } else {
        console.warn(
          `[AgentClient] Cancel ASK ${orderId} failed: ${result.error.message}`,
        )
      }
    }
  }
}
