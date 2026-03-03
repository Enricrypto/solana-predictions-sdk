import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AgentClient } from '../../src/agent/agent-client.js'
import type { PredictionsClient } from '../../src/client.js'
import type { OrderBook, Fill, Order } from '../../src/types.js'
import { ok, err } from '../../src/types.js'
import type { QuoteStrategy } from '../../src/market-maker/spreads.js'

// ─── Mock PredictionsClient ───────────────────────────────────────────────────

const mockPlaceOrder = vi.fn()
const mockCancelOrder = vi.fn()
const mockSubscribeMarket = vi.fn()
const mockUnsubscribeMarket = vi.fn()
const mockClientDisconnect = vi.fn()

function makeMockClient(): PredictionsClient {
  return {
    clob: {
      placeOrder: mockPlaceOrder,
      cancelOrder: mockCancelOrder,
      subscribeMarket: mockSubscribeMarket,
      unsubscribeMarket: mockUnsubscribeMarket,
    },
    chain: {},
    disconnect: mockClientDisconnect,
  } as unknown as PredictionsClient
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const MARKET_ID = 'market-1'

const MOCK_BOOK: OrderBook = {
  marketId: MARKET_ID,
  seq: 1,
  // mid = (48 + 52) / 2 = 50 → bid = 48, ask = 52 with halfSpread = 2
  bids: { yes: [{ price: 48, size: 100 }], no: [] },
  asks: { yes: [{ price: 52, size: 100 }], no: [] },
  updatedAt: Date.now(),
}

const MOCK_ORDER: Order = {
  id: 'order-1',
  marketId: MARKET_ID,
  side: 'YES',
  type: 'BID',
  price: 48,
  size: 100,
  remainingSize: 100,
  status: 'OPEN',
  createdAt: Date.now(),
}

const STRATEGY: QuoteStrategy = { halfSpread: 2, quoteSize: 100 }

/** Returns the onBook/onFill callbacks captured by the first subscribeMarket call. */
function getCallbacks() {
  const call = mockSubscribeMarket.mock.calls[0]
  return call[1] as {
    onBook: (book: OrderBook) => void
    onFill: (fill: Fill) => void
  }
}

/** Flush microtasks + one macrotask tick. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0))

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('AgentClient', () => {
  let agent: AgentClient

  beforeEach(() => {
    vi.clearAllMocks()
    mockPlaceOrder.mockResolvedValue(ok({ ...MOCK_ORDER }))
    mockCancelOrder.mockResolvedValue(ok({ cancelled: true }))
    agent = new AgentClient(makeMockClient())
  })

  // ── startQuoting ──────────────────────────────────────────────────────────

  describe('startQuoting', () => {
    it('calls subscribeMarket with the given marketId and callbacks', () => {
      agent.startQuoting(MARKET_ID, STRATEGY)
      expect(mockSubscribeMarket).toHaveBeenCalledWith(
        MARKET_ID,
        expect.objectContaining({
          onBook: expect.any(Function),
          onFill: expect.any(Function),
        }),
      )
    })
  })

  // ── onFill → inventory ────────────────────────────────────────────────────

  describe('onFill', () => {
    it('updates inventory on fill', () => {
      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onFill } = getCallbacks()

      onFill({
        id: 'fill-1',
        orderId: 'order-1',
        marketId: MARKET_ID,
        side: 'YES',
        type: 'BID',
        price: 48,
        size: 100,
        filledAt: Date.now(),
      })

      expect(agent.getPosition(MARKET_ID)?.yesShares).toBe(100)
    })

    it('clears openBidId when tracked bid is fully filled', async () => {
      mockPlaceOrder
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'bid-1', type: 'BID' }))
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'ask-1', type: 'ASK' }))

      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook, onFill } = getCallbacks()

      onBook(MOCK_BOOK)
      await flush()

      onFill({
        id: 'fill-1',
        orderId: 'bid-1',
        marketId: MARKET_ID,
        side: 'YES',
        type: 'BID',
        price: 48,
        size: 100,
        filledAt: Date.now(),
      })

      // After fill, flattenPosition should cancel only the ASK (bid is cleared)
      vi.clearAllMocks()
      mockCancelOrder.mockResolvedValue(ok({ cancelled: true }))
      await agent.flattenPosition(MARKET_ID)
      expect(mockCancelOrder).toHaveBeenCalledTimes(1)
      expect(mockCancelOrder).toHaveBeenCalledWith('ask-1')
    })
  })

  // ── onBook → quoting loop ─────────────────────────────────────────────────

  describe('onBook quoting loop', () => {
    it('places BID and ASK when book has a valid spread', async () => {
      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()

      onBook(MOCK_BOOK)
      await flush()

      expect(mockPlaceOrder).toHaveBeenCalledTimes(2)
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'BID', price: 48 }),
      )
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ASK', price: 52 }),
      )
    })

    it('skips quoting when YES bids are empty (thin book)', async () => {
      const thinBook: OrderBook = {
        ...MOCK_BOOK,
        bids: { yes: [], no: [] },
      }
      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()

      onBook(thinBook)
      await flush()

      expect(mockPlaceOrder).not.toHaveBeenCalled()
    })

    it('calls onError when placeOrder fails', async () => {
      const onError = vi.fn()
      mockPlaceOrder.mockResolvedValue(
        err({ code: 'CLOB_REQUEST_FAILED', message: 'Order rejected' }),
      )

      agent.startQuoting(MARKET_ID, { ...STRATEGY, onError })
      const { onBook } = getCallbacks()

      onBook(MOCK_BOOK)
      await flush()

      expect(onError).toHaveBeenCalled()
    })

    it('cancels existing quotes before placing new ones', async () => {
      mockPlaceOrder
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'bid-1', type: 'BID' }))
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'ask-1', type: 'ASK' }))
        .mockResolvedValue(ok({ ...MOCK_ORDER }))

      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()

      // First requote — places bid-1 and ask-1
      onBook(MOCK_BOOK)
      await flush()

      // Second requote — should cancel bid-1 and ask-1 first
      onBook(MOCK_BOOK)
      await flush()

      expect(mockCancelOrder).toHaveBeenCalledWith('bid-1')
      expect(mockCancelOrder).toHaveBeenCalledWith('ask-1')
    })
  })

  // ── Concurrent requote guard (Gap 2) ──────────────────────────────────────

  describe('concurrent requote guard', () => {
    it('skips second onBook while first requote is in flight', async () => {
      // Make placeOrder hang so the first requote stays in-progress
      let resolvePlaceOrder!: () => void
      const hanging = new Promise<ReturnType<typeof ok>>((resolve) => {
        resolvePlaceOrder = () => resolve(ok({ ...MOCK_ORDER }))
      })
      mockPlaceOrder.mockReturnValue(hanging)

      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()

      // First onBook: starts requote (will hang at placeOrder)
      onBook(MOCK_BOOK)

      // Flush microtasks so _requote runs past its synchronous code and into
      // the first await (_cancelTracked), leaving quotingInProgress = true
      await Promise.resolve()
      await Promise.resolve()

      // Second onBook: should be a no-op because quotingInProgress = true
      onBook(MOCK_BOOK)

      // Now resolve the hanging placeOrder and let everything settle
      resolvePlaceOrder()
      await flush()

      // Only 2 placeOrder calls (BID + ASK once), not 4
      expect(mockPlaceOrder).toHaveBeenCalledTimes(2)
    })
  })

  // ── stopQuoting ───────────────────────────────────────────────────────────

  describe('stopQuoting', () => {
    it('cancels open orders and calls unsubscribeMarket', async () => {
      mockPlaceOrder
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'bid-1', type: 'BID' }))
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'ask-1', type: 'ASK' }))

      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()

      onBook(MOCK_BOOK)
      await flush()

      await agent.stopQuoting(MARKET_ID)

      expect(mockCancelOrder).toHaveBeenCalledWith('bid-1')
      expect(mockCancelOrder).toHaveBeenCalledWith('ask-1')
      expect(mockUnsubscribeMarket).toHaveBeenCalledWith(MARKET_ID)
    })

    it('is a no-op for a market that is not being quoted', async () => {
      await expect(agent.stopQuoting('unknown-market')).resolves.toBeUndefined()
      expect(mockCancelOrder).not.toHaveBeenCalled()
    })
  })

  // ── flattenPosition (Gap 3) ───────────────────────────────────────────────

  describe('flattenPosition', () => {
    it('returns ok({ cancelled: 0 }) when not quoting the market', async () => {
      const result = await agent.flattenPosition('nonexistent-market')
      expect(result).toEqual(ok({ cancelled: 0 }))
    })

    it('cancels both open orders and returns count 2', async () => {
      mockPlaceOrder
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'bid-1', type: 'BID' }))
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'ask-1', type: 'ASK' }))

      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()

      onBook(MOCK_BOOK)
      await flush()

      const result = await agent.flattenPosition(MARKET_ID)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value.cancelled).toBe(2)
      expect(mockCancelOrder).toHaveBeenCalledWith('bid-1')
      expect(mockCancelOrder).toHaveBeenCalledWith('ask-1')
    })

    it('partial failure: continues cancelling ASK even when BID cancel fails', async () => {
      mockPlaceOrder
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'bid-1', type: 'BID' }))
        .mockResolvedValueOnce(ok({ ...MOCK_ORDER, id: 'ask-1', type: 'ASK' }))

      agent.startQuoting(MARKET_ID, STRATEGY)
      const { onBook } = getCallbacks()
      onBook(MOCK_BOOK)
      await flush()

      // BID cancel fails, ASK cancel succeeds
      mockCancelOrder
        .mockResolvedValueOnce(
          err({ code: 'CLOB_REQUEST_FAILED', message: 'Order not found' }),
        )
        .mockResolvedValueOnce(ok({ cancelled: true }))

      const result = await agent.flattenPosition(MARKET_ID)

      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value.cancelled).toBe(1) // only ASK cancelled
      expect(mockCancelOrder).toHaveBeenCalledTimes(2) // tried both
    })
  })

  // ── Risk limits ───────────────────────────────────────────────────────────

  describe('risk limits', () => {
    it('calls onError and skips quoting when maxDelta is exceeded', async () => {
      const onError = vi.fn()

      agent.startQuoting(MARKET_ID, { ...STRATEGY, maxDelta: 100, onError })
      const { onBook, onFill } = getCallbacks()

      // Build a position with delta = 500 (exceeds maxDelta 100)
      onFill({
        id: 'fill-1',
        orderId: 'order-1',
        marketId: MARKET_ID,
        side: 'YES',
        type: 'BID',
        price: 48,
        size: 500,
        filledAt: Date.now(),
      })

      onBook(MOCK_BOOK)
      await flush()

      expect(mockPlaceOrder).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('maxDelta') }),
      )
    })
  })
})
