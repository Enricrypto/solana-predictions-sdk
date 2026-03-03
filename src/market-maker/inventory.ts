/**
 * InventoryTracker — maintains net YES/NO share positions per market.
 *
 * Call applyFill(fill) on every Fill event from ClobClient.onFill.
 * Query positions with getPosition(marketId).
 *
 * Fill direction matrix:
 *
 *   side=YES, type=BID → bought YES shares  → yesShares += size
 *   side=YES, type=ASK → sold YES shares    → yesShares -= size
 *   side=NO,  type=BID → bought NO shares   → noShares  += size
 *   side=NO,  type=ASK → sold NO shares     → noShares  -= size
 *
 * Note: unrealisedPnl is always 0 — position tracking only.
 * To compute P&L, multiply net shares by fair-value price externally.
 *
 * Note: the internal positions Map is unbounded. If the agent subscribes
 * to many markets over its lifetime, call clear(marketId) when done with
 * a market to prevent unbounded memory growth.
 */

import type { Fill, Position } from '../types.js'

export class InventoryTracker {
  private readonly positions = new Map<string, Position>()

  /**
   * Update position based on a fill event.
   * Creates a new entry if the market hasn't been seen before.
   */
  applyFill(fill: Fill): void {
    const current = this.positions.get(fill.marketId) ?? {
      marketId: fill.marketId,
      yesShares: 0,
      noShares: 0,
      unrealisedPnl: 0,
    }

    const delta = fill.type === 'BID' ? fill.size : -fill.size

    this.positions.set(fill.marketId, {
      ...current,
      yesShares:
        fill.side === 'YES' ? current.yesShares + delta : current.yesShares,
      noShares:
        fill.side === 'NO' ? current.noShares + delta : current.noShares,
    })
  }

  getPosition(marketId: string): Position | undefined {
    return this.positions.get(marketId)
  }

  getAllPositions(): ReadonlyMap<string, Position> {
    return this.positions
  }

  /** Remove a market's position entry. Call when unsubscribing from a market. */
  clear(marketId: string): void {
    this.positions.delete(marketId)
  }
}
