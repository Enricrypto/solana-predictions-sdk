import { describe, it, expect, beforeEach } from 'vitest'
import { InventoryTracker } from '../../src/market-maker/inventory.js'
import type { Fill } from '../../src/types.js'

const MARKET_ID = 'market-1'

function makeFill(overrides: Partial<Fill> = {}): Fill {
  return {
    id: 'fill-1',
    orderId: 'order-1',
    marketId: MARKET_ID,
    side: 'YES',
    type: 'BID',
    price: 50,
    size: 100,
    filledAt: Date.now(),
    ...overrides,
  }
}

describe('InventoryTracker', () => {
  let tracker: InventoryTracker

  beforeEach(() => {
    tracker = new InventoryTracker()
  })

  // ── Fill direction matrix (Gap 1 — all 4 combos) ──────────────────────────

  describe('applyFill — direction matrix', () => {
    it('side=YES type=BID → increases yesShares', () => {
      tracker.applyFill(makeFill({ side: 'YES', type: 'BID', size: 100 }))
      expect(tracker.getPosition(MARKET_ID)).toMatchObject({
        yesShares: 100,
        noShares: 0,
      })
    })

    it('side=YES type=ASK → decreases yesShares', () => {
      tracker.applyFill(makeFill({ side: 'YES', type: 'BID', size: 100 }))
      tracker.applyFill(makeFill({ side: 'YES', type: 'ASK', size: 40 }))
      expect(tracker.getPosition(MARKET_ID)).toMatchObject({
        yesShares: 60,
        noShares: 0,
      })
    })

    it('side=NO type=BID → increases noShares', () => {
      tracker.applyFill(makeFill({ side: 'NO', type: 'BID', size: 200 }))
      expect(tracker.getPosition(MARKET_ID)).toMatchObject({
        yesShares: 0,
        noShares: 200,
      })
    })

    it('side=NO type=ASK → decreases noShares', () => {
      tracker.applyFill(makeFill({ side: 'NO', type: 'BID', size: 200 }))
      tracker.applyFill(makeFill({ side: 'NO', type: 'ASK', size: 50 }))
      expect(tracker.getPosition(MARKET_ID)).toMatchObject({
        yesShares: 0,
        noShares: 150,
      })
    })
  })

  // ── General behaviour ─────────────────────────────────────────────────────

  it('creates a new Position entry for an unknown market', () => {
    expect(tracker.getPosition('new-market')).toBeUndefined()
    tracker.applyFill(makeFill({ marketId: 'new-market' }))
    const pos = tracker.getPosition('new-market')
    expect(pos).toBeDefined()
    expect(pos?.marketId).toBe('new-market')
  })

  it('accumulates multiple fills correctly', () => {
    tracker.applyFill(makeFill({ side: 'YES', type: 'BID', size: 100 }))
    tracker.applyFill(makeFill({ side: 'YES', type: 'BID', size: 50 }))
    tracker.applyFill(makeFill({ side: 'NO', type: 'BID', size: 30 }))
    expect(tracker.getPosition(MARKET_ID)).toMatchObject({
      yesShares: 150,
      noShares: 30,
    })
  })

  it('unrealisedPnl is always 0', () => {
    tracker.applyFill(makeFill({ side: 'YES', type: 'BID', size: 100 }))
    expect(tracker.getPosition(MARKET_ID)?.unrealisedPnl).toBe(0)
  })

  it('getPosition returns undefined for an untracked market', () => {
    expect(tracker.getPosition('unknown')).toBeUndefined()
  })

  it('clear() removes the position entry', () => {
    tracker.applyFill(makeFill())
    expect(tracker.getPosition(MARKET_ID)).toBeDefined()
    tracker.clear(MARKET_ID)
    expect(tracker.getPosition(MARKET_ID)).toBeUndefined()
  })

  it('clear() is a no-op for an untracked market', () => {
    expect(() => tracker.clear('nonexistent')).not.toThrow()
  })

  it('getAllPositions reflects current state', () => {
    tracker.applyFill(makeFill({ marketId: 'market-1' }))
    tracker.applyFill(makeFill({ marketId: 'market-2' }))
    expect(tracker.getAllPositions().size).toBe(2)
  })
})
