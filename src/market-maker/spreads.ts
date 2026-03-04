import type { OrderBook, Position, SdkError, AgentAction } from '../types.js'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface QuoteStrategy {
  /** Half-spread in USDC cents. bid = mid − halfSpread, ask = mid + halfSpread. */
  halfSpread: number
  /** Order size in outcome shares. */
  quoteSize: number
  /**
   * Max absolute net delta: |yesShares − noShares|.
   * Quoting stops when exceeded. Default: no limit.
   */
  maxDelta?: number
  /**
   * Max unrealised loss in USDC cents.
   * Quoting stops when unrealisedPnl < −maxLoss. Default: no limit.
   */
  maxLoss?: number
  /**
   * Called when a non-fatal error occurs in the quoting loop (e.g. a place or
   * cancel fails, or a risk limit is hit). Default: console.error.
   */
  onError?: (error: SdkError) => void
  /**
   * Called on every significant agent action (order placed, cancelled, skipped).
   * Use to build a persistent audit trail. Default: no-op.
   */
  onAction?: (action: AgentAction) => void
}

export interface Quote {
  /** Bid price in USDC cents, clamped to [1, askPrice − 1]. */
  bidPrice: number
  /** Ask price in USDC cents, clamped to [bidPrice + 1, 99]. */
  askPrice: number
  /** Order size in outcome shares. */
  size: number
}

// ─── computeQuote ─────────────────────────────────────────────────────────────

/**
 * Compute a fixed-spread quote from the current YES order book.
 *
 * Returns null if:
 *   - The YES bid side is empty (can't compute mid-price)
 *   - The YES ask side is empty (can't compute mid-price)
 *   - After clamping and rounding, bid >= ask (degenerate spread)
 *
 * @param _position  Reserved for future inventory-skewed quoting. Unused in Phase 2.
 */
export function computeQuote(
  book: OrderBook,
  _position: Position | undefined,
  strategy: QuoteStrategy,
): Quote | null {
  const bestBid = book.bids.yes[0]?.price // sorted descending
  const bestAsk = book.asks.yes[0]?.price // sorted ascending

  if (bestBid === undefined || bestAsk === undefined) return null

  const mid = (bestBid + bestAsk) / 2

  const bidPrice = Math.max(1, Math.round(mid - strategy.halfSpread))
  const askPrice = Math.min(99, Math.round(mid + strategy.halfSpread))

  // After clamping, spread must remain positive
  if (bidPrice >= askPrice) return null

  return { bidPrice, askPrice, size: strategy.quoteSize }
}
