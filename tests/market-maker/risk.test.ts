import { describe, it, expect } from 'vitest'
import { checkLimits } from '../../src/market-maker/risk.js'
import type { Position } from '../../src/types.js'

function makePosition(overrides: Partial<Position> = {}): Position {
  return {
    marketId: 'market-1',
    yesShares: 0,
    noShares: 0,
    unrealisedPnl: 0,
    ...overrides,
  }
}

describe('checkLimits', () => {
  it('returns canQuote: true when position is undefined (no fills yet)', () => {
    expect(checkLimits(undefined, {})).toEqual({ canQuote: true })
  })

  it('returns canQuote: true when within all limits', () => {
    // delta = |100 − 50| = 50; maxDelta = 100 → ok
    const pos = makePosition({ yesShares: 100, noShares: 50 })
    expect(checkLimits(pos, { maxDelta: 100 })).toEqual({ canQuote: true })
  })

  it('returns canQuote: false when maxDelta is exceeded', () => {
    // delta = |200 − 50| = 150; maxDelta = 100 → exceeded
    const pos = makePosition({ yesShares: 200, noShares: 50 })
    const result = checkLimits(pos, { maxDelta: 100 })
    expect(result.canQuote).toBe(false)
    expect(result.reason).toMatch(/maxDelta/)
  })

  it('returns canQuote: false when maxLoss is exceeded', () => {
    // unrealisedPnl = −500; −500 < −200 → exceeded
    const pos = makePosition({ unrealisedPnl: -500 })
    const result = checkLimits(pos, { maxLoss: 200 })
    expect(result.canQuote).toBe(false)
    expect(result.reason).toMatch(/maxLoss/)
  })

  it('defaults to Infinity for both limits — never blocks with empty config', () => {
    const pos = makePosition({
      yesShares: 1_000_000,
      noShares: 0,
      unrealisedPnl: -9_999_999,
    })
    expect(checkLimits(pos, {})).toEqual({ canQuote: true })
  })

  it('maxDelta at exact limit is not exceeded', () => {
    // delta = |100 − 0| = 100; maxDelta = 100 → not exceeded (strict >)
    const pos = makePosition({ yesShares: 100, noShares: 0 })
    expect(checkLimits(pos, { maxDelta: 100 }).canQuote).toBe(true)
  })

  it('maxLoss at exact limit is not exceeded', () => {
    // unrealisedPnl = −100; −100 < −100 is false → not exceeded
    const pos = makePosition({ unrealisedPnl: -100 })
    expect(checkLimits(pos, { maxLoss: 100 }).canQuote).toBe(true)
  })

  it('checks both limits independently — maxDelta passes but maxLoss fails', () => {
    const pos = makePosition({ yesShares: 10, noShares: 0, unrealisedPnl: -999 })
    const result = checkLimits(pos, { maxDelta: 100, maxLoss: 500 })
    expect(result.canQuote).toBe(false)
    expect(result.reason).toMatch(/maxLoss/)
  })
})
