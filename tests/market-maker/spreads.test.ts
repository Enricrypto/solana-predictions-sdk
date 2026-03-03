import { describe, it, expect } from 'vitest'
import { computeQuote, type QuoteStrategy } from '../../src/market-maker/spreads.js'
import type { OrderBook } from '../../src/types.js'

const STRATEGY: QuoteStrategy = { halfSpread: 2, quoteSize: 100 }

function makeBook(opts: {
  yesBid?: number
  yesAsk?: number
} = {}): OrderBook {
  const { yesBid = 48, yesAsk = 52 } = opts
  return {
    marketId: 'market-1',
    seq: 1,
    bids: {
      yes: yesBid !== undefined ? [{ price: yesBid, size: 100 }] : [],
      no: [],
    },
    asks: {
      yes: yesAsk !== undefined ? [{ price: yesAsk, size: 100 }] : [],
      no: [],
    },
    updatedAt: Date.now(),
  }
}

function emptyBidBook(): OrderBook {
  return {
    marketId: 'market-1',
    seq: 1,
    bids: { yes: [], no: [] },
    asks: { yes: [{ price: 52, size: 100 }], no: [] },
    updatedAt: Date.now(),
  }
}

function emptyAskBook(): OrderBook {
  return {
    marketId: 'market-1',
    seq: 1,
    bids: { yes: [{ price: 48, size: 100 }], no: [] },
    asks: { yes: [], no: [] },
    updatedAt: Date.now(),
  }
}

describe('computeQuote', () => {
  it('returns null when YES bids are empty', () => {
    expect(computeQuote(emptyBidBook(), undefined, STRATEGY)).toBeNull()
  })

  it('returns null when YES asks are empty', () => {
    expect(computeQuote(emptyAskBook(), undefined, STRATEGY)).toBeNull()
  })

  it('computes bid and ask from mid-price', () => {
    // mid = (48 + 52) / 2 = 50; bid = 50 − 2 = 48, ask = 50 + 2 = 52
    const book = makeBook({ yesBid: 48, yesAsk: 52 })
    expect(computeQuote(book, undefined, STRATEGY)).toEqual({
      bidPrice: 48,
      askPrice: 52,
      size: 100,
    })
  })

  it('clamps bid to minimum of 1', () => {
    // mid = (1 + 3) / 2 = 2; bid = 2 − 2 = 0 → clamped to 1
    const book = makeBook({ yesBid: 1, yesAsk: 3 })
    const quote = computeQuote(book, undefined, { halfSpread: 2, quoteSize: 50 })
    expect(quote?.bidPrice).toBe(1)
  })

  it('clamps ask to maximum of 99', () => {
    // mid = (97 + 99) / 2 = 98; ask = 98 + 2 = 100 → clamped to 99
    const book = makeBook({ yesBid: 97, yesAsk: 99 })
    const quote = computeQuote(book, undefined, { halfSpread: 2, quoteSize: 50 })
    expect(quote?.askPrice).toBe(99)
  })

  it('returns null when bid >= ask after rounding (degenerate spread)', () => {
    // mid = 50; halfSpread = 0 → bid = 50, ask = 50 → crossed
    const book = makeBook({ yesBid: 50, yesAsk: 50 })
    expect(
      computeQuote(book, undefined, { halfSpread: 0, quoteSize: 100 }),
    ).toBeNull()
  })

  it('returns the strategy quoteSize', () => {
    const book = makeBook()
    const quote = computeQuote(book, undefined, { halfSpread: 2, quoteSize: 250 })
    expect(quote?.size).toBe(250)
  })

  it('ignores the position parameter (reserved for Phase 3 skew)', () => {
    const book = makeBook()
    const pos = {
      marketId: 'market-1',
      yesShares: 9999,
      noShares: 0,
      unrealisedPnl: -500,
    }
    // Position should not affect the output in Phase 2
    expect(computeQuote(book, pos, STRATEGY)).toEqual(
      computeQuote(book, undefined, STRATEGY),
    )
  })
})
