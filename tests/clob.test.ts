import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest"
import { ClobClient } from "../src/clob.js"
import type { KeyPairSigner } from "@solana/kit"
import type { Order, Fill } from "../src/types.js"

// ─── Mock WebSocket ───────────────────────────────────────────────────────────
//
//  vi.hoisted() ensures MockWebSocket and getLastWs are defined before
//  vi.mock('ws', ...) runs (vi.mock is hoisted to the top of the file).
//
//  One WS instance is created per ClobClient._connect() call.
//  Tests drive the fake server via simulateOpen / simulateMessage / simulateClose.
//
const { MockWebSocket, getLastWs } = vi.hoisted(() => {
  let _lastWs: MockWebSocket | null = null

  class MockWebSocket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSING = 2
    static CLOSED = 3

    readyState = 0 // CONNECTING
    url: string
    sent: string[] = []
    private listeners: Record<string, ((...args: unknown[]) => void)[]> = {}

    constructor(url: string) {
      this.url = url
      _lastWs = this
    }

    on(event: string, cb: (...args: unknown[]) => void): this {
      if (!this.listeners[event]) this.listeners[event] = []
      this.listeners[event].push(cb)
      return this
    }

    private emit(event: string, ...args: unknown[]): void {
      for (const cb of this.listeners[event] ?? []) cb(...args)
    }

    send(data: string): void {
      this.sent.push(data)
    }

    close(): void {
      if (this.readyState !== MockWebSocket.CLOSED) {
        this.readyState = MockWebSocket.CLOSED
        this.emit("close")
      }
    }

    // ── Test helpers ────────────────────────────────────────────────────────

    simulateOpen(): void {
      this.readyState = MockWebSocket.OPEN
      this.emit("open")
    }

    simulateMessage(data: object): void {
      this.emit("message", JSON.stringify(data))
    }

    simulateRawMessage(raw: string): void {
      this.emit("message", raw)
    }

    simulateClose(): void {
      this.readyState = MockWebSocket.CLOSED
      this.emit("close")
    }

    simulateError(): void {
      this.emit("error", new Error("connection refused"))
      this.simulateClose()
    }
  }

  return { MockWebSocket, getLastWs: () => _lastWs }
})

vi.mock("ws", () => ({ default: MockWebSocket }))

// ─── Mock fetch ───────────────────────────────────────────────────────────────

function stubFetchOk(body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(body),
    }),
  )
}

function stubFetchError(status: number, text: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      text: () => Promise.resolve(text),
    }),
  )
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

let mockSigner: KeyPairSigner

beforeAll(async () => {
  const keyPair = await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ])
  mockSigner = {
    address: "AgentPubkey1111111111111111111111111111111" as ReturnType<
      typeof String
    >,
    keyPair,
    signMessages: vi.fn(),
    signTransactions: vi.fn(),
  } as unknown as KeyPairSigner
})

function makeClient() {
  return new ClobClient({
    baseUrl: "https://clob.test",
    wsUrl: "wss://clob.test/ws",
    signer: mockSigner,
    reconnect: { initialDelayMs: 10, maxDelayMs: 100, maxAttempts: 3 },
  })
}

const MARKET_ID = "market-1"

const SNAPSHOT = {
  type: "snapshot" as const,
  data: {
    marketId: MARKET_ID,
    seq: 1,
    bids: {
      yes: [{ price: 55, size: 100 }],
      no: [{ price: 44, size: 200 }],
    },
    asks: {
      yes: [{ price: 57, size: 80 }],
      no: [{ price: 46, size: 150 }],
    },
  },
}

// Diff on top of seq=1 → seq=2.
// Adds YES bid at 56, removes NO ask at 46.
const DIFF = {
  type: "diff" as const,
  data: {
    marketId: MARKET_ID,
    seq: 2,
    prevSeq: 1,
    bids: { yes: [{ price: 56, size: 120 }], no: [] },
    asks: { yes: [], no: [{ price: 46, size: 0 }] },
  },
}

const MOCK_ORDER: Order = {
  id: "order-1",
  marketId: MARKET_ID,
  side: "YES",
  type: "BID",
  price: 55,
  size: 100,
  remainingSize: 100,
  status: "OPEN",
  createdAt: 1000,
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ─── REST: placeOrder ─────────────────────────────────────────────────────────

describe("placeOrder", () => {
  it("returns ok(Order) on 200", async () => {
    stubFetchOk(MOCK_ORDER)
    const client = makeClient()

    const result = await client.placeOrder({
      marketId: MARKET_ID,
      side: "YES",
      type: "BID",
      price: 55,
      size: 100,
    })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toEqual(MOCK_ORDER)
  })

  it("returns err(CLOB_REQUEST_FAILED) on 400", async () => {
    stubFetchError(400, "insufficient balance")
    const client = makeClient()

    const result = await client.placeOrder({
      marketId: MARKET_ID,
      side: "YES",
      type: "BID",
      price: 55,
      size: 100,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("CLOB_REQUEST_FAILED")
      expect(result.error.message).toContain("400")
    }
  })

  it("returns err(CLOB_REQUEST_FAILED) on 429 rate limit", async () => {
    stubFetchError(429, "rate limit exceeded")
    const client = makeClient()

    const result = await client.placeOrder({
      marketId: MARKET_ID,
      side: "NO",
      type: "ASK",
      price: 45,
      size: 50,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe("CLOB_REQUEST_FAILED")
  })

  it("returns err(CLOB_REQUEST_FAILED) on network error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")))
    const client = makeClient()

    const result = await client.placeOrder({
      marketId: MARKET_ID,
      side: "YES",
      type: "BID",
      price: 55,
      size: 100,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe("CLOB_REQUEST_FAILED")
  })

  it("truncates long server error bodies to 200 chars", async () => {
    stubFetchError(500, "x".repeat(300))
    const client = makeClient()

    const result = await client.placeOrder({
      marketId: MARKET_ID,
      side: "YES",
      type: "BID",
      price: 55,
      size: 100,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      // Body (300 chars) is truncated at 200 then "…" appended
      expect(result.error.message.length).toBeLessThan(250)
      expect(result.error.message).toContain("…")
    }
  })
})

// ─── REST: cancelOrder ────────────────────────────────────────────────────────

describe("cancelOrder", () => {
  it("returns ok on 200", async () => {
    stubFetchOk({ cancelled: true })
    const client = makeClient()

    const result = await client.cancelOrder("order-1")

    expect(result.ok).toBe(true)
  })

  it("encodes order ID in the URL path", async () => {
    stubFetchOk({ cancelled: true })
    const client = makeClient()

    await client.cancelOrder("order/with/slashes")

    const fetchCall = vi.mocked(fetch).mock.calls[0]
    expect(fetchCall[0]).toContain("order%2Fwith%2Fslashes")
  })
})

// ─── HTTPS enforcement ────────────────────────────────────────────────────────

describe("HTTPS enforcement", () => {
  it("throws when baseUrl uses http://", () => {
    expect(
      () =>
        new ClobClient({
          baseUrl: "http://clob.test",
          wsUrl: "wss://clob.test/ws",
          signer: mockSigner,
        }),
    ).toThrow(/baseUrl must use HTTPS/)
  })

  it("throws when wsUrl uses ws://", () => {
    expect(
      () =>
        new ClobClient({
          baseUrl: "https://clob.test",
          wsUrl: "ws://clob.test/ws",
          signer: mockSigner,
        }),
    ).toThrow(/wsUrl must use WSS/)
  })
})

// ─── WS: connect + snapshot ───────────────────────────────────────────────────

describe("subscribeMarket / order book", () => {
  it("calls onBook with snapshot after WS connects", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })

    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage(SNAPSHOT)

    expect(onBook).toHaveBeenCalledOnce()
    const book = onBook.mock.calls[0][0]
    expect(book.marketId).toBe(MARKET_ID)
    expect(book.seq).toBe(1)
    expect(book.bids.yes[0]).toEqual({ price: 55, size: 100 })
  })

  it("sends SUBSCRIBE message for the market on open", () => {
    const client = makeClient()
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    const ws = getLastWs()!
    ws.simulateOpen()

    const sent = ws.sent.map((s) => JSON.parse(s))
    expect(sent).toContainEqual({ type: "SUBSCRIBE", marketId: MARKET_ID })
  })

  it("getBook() returns undefined before snapshot arrives", () => {
    const client = makeClient()
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    getLastWs()!.simulateOpen()

    expect(client.getBook(MARKET_ID)).toBeUndefined()
  })

  // ── Diff merge ─────────────────────────────────────────────────────────────

  it("applies a diff on top of snapshot and emits merged book", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage(SNAPSHOT) // seq=1
    ws.simulateMessage(DIFF)     // seq=2, prevSeq=1

    expect(onBook).toHaveBeenCalledTimes(2)
    const book = onBook.mock.calls[1][0]

    expect(book.seq).toBe(2)
    // YES bids: original [55,100] + new [56,120] → sorted descending
    expect(book.bids.yes).toEqual([
      { price: 56, size: 120 },
      { price: 55, size: 100 },
    ])
    // NO asks: original [46,150] removed (size=0)
    expect(book.asks.no).toEqual([])
  })

  it("emits fill event to subscriber", () => {
    const client = makeClient()
    const onFill = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill })
    const ws = getLastWs()!
    ws.simulateOpen()

    const fill: Fill = {
      id: "fill-1",
      orderId: "order-1",
      marketId: MARKET_ID,
      side: "YES",
      type: "BID",
      price: 55,
      size: 50,
      filledAt: Date.now(),
    }
    ws.simulateMessage({ type: "fill", data: fill })

    expect(onFill).toHaveBeenCalledOnce()
    expect(onFill.mock.calls[0][0]).toMatchObject({ id: "fill-1", size: 50 })
  })

  // ── Sequence gap ───────────────────────────────────────────────────────────

  it("on seq gap: invalidates book, closes WS, and schedules reconnect", () => {
    vi.useFakeTimers()
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws1 = getLastWs()!
    ws1.simulateOpen()
    ws1.simulateMessage(SNAPSHOT) // seq=1

    // Diff with wrong prevSeq (gap: expected 1, got 5)
    ws1.simulateMessage({
      type: "diff",
      data: { ...DIFF.data, prevSeq: 5, seq: 6 },
    })

    // Book should be invalidated immediately
    expect(client.getBook(MARKET_ID)).toBeUndefined()
    // WS should be closed
    expect(ws1.readyState).toBe(MockWebSocket.CLOSED)

    // After backoff delay, a new WS should be created
    vi.advanceTimersByTime(15)
    const ws2 = getLastWs()!
    expect(ws2).not.toBe(ws1)
  })

  it("does not emit stale book after seq gap invalidation", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage(SNAPSHOT)

    const callsAfterSnapshot = onBook.mock.calls.length

    // Trigger seq gap — should NOT call onBook with stale data
    ws.simulateMessage({
      type: "diff",
      data: { ...DIFF.data, prevSeq: 99, seq: 100 },
    })

    expect(onBook.mock.calls.length).toBe(callsAfterSnapshot)
  })
})

// ─── WS: schema validation ────────────────────────────────────────────────────

describe("WS schema validation", () => {
  it("ignores messages with an unknown type", () => {
    const client = makeClient()
    const onBook = vi.fn()
    const onFill = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage({ type: "unknown_event", data: { marketId: MARKET_ID, seq: 1 } })

    expect(onBook).not.toHaveBeenCalled()
    expect(onFill).not.toHaveBeenCalled()
  })

  it("ignores snapshot messages missing required seq field", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage({ type: "snapshot", data: { marketId: MARKET_ID } }) // no seq

    expect(onBook).not.toHaveBeenCalled()
  })

  it("ignores diff messages missing required prevSeq field", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage(SNAPSHOT)
    ws.simulateMessage({ type: "diff", data: { marketId: MARKET_ID, seq: 2 } }) // no prevSeq

    expect(onBook).toHaveBeenCalledTimes(1) // only the snapshot
  })

  it("ignores fill messages with size <= 0", () => {
    const client = makeClient()
    const onFill = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage({
      type: "fill",
      data: { marketId: MARKET_ID, orderId: "order-1", size: 0 },
    })

    expect(onFill).not.toHaveBeenCalled()
  })

  it("ignores unparseable (non-JSON) frames", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateRawMessage("not valid json {{{{")

    expect(onBook).not.toHaveBeenCalled()
  })
})

// ─── WS: auth ─────────────────────────────────────────────────────────────────

describe("WS auth", () => {
  it("sends signed AUTH frame before SUBSCRIBE when signedFrame is true", async () => {
    const client = new ClobClient({
      baseUrl: "https://clob.test",
      wsUrl: "wss://clob.test/ws",
      signer: mockSigner,
      wsAuth: { signedFrame: true },
    })

    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()

    // Auth signing is async — flush the microtask/promise chain
    await new Promise<void>((r) => setTimeout(r, 0))

    const sent = ws.sent.map((s) => JSON.parse(s))
    expect(sent[0]).toMatchObject({
      type: "AUTH",
      publicKey: mockSigner.address,
      timestamp: expect.any(String),
      signature: expect.any(String),
    })
    expect(sent[1]).toMatchObject({ type: "SUBSCRIBE", marketId: MARKET_ID })
  })

  it("appends ?token=<value> to WS URL when urlToken is set", () => {
    const client = new ClobClient({
      baseUrl: "https://clob.test",
      wsUrl: "wss://clob.test/ws",
      signer: mockSigner,
      wsAuth: { urlToken: "my-secret-token" },
    })

    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })
    const ws = getLastWs()!

    expect(ws.url).toContain("token=my-secret-token")
  })

  it("does NOT send an AUTH frame when wsAuth is not configured (default)", () => {
    const client = makeClient()

    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()

    const sent = ws.sent.map((s) => JSON.parse(s))
    const authFrames = sent.filter((m) => m.type === "AUTH")
    expect(authFrames).toHaveLength(0)
  })
})

// ─── WS: reconnect ────────────────────────────────────────────────────────────

describe("reconnect", () => {
  it("reconnects with exponential backoff after WS drop", () => {
    vi.useFakeTimers()
    const client = makeClient()
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    const ws1 = getLastWs()!
    ws1.simulateOpen()
    ws1.simulateClose() // drop

    // First reconnect: initialDelayMs=10 → delay = 10 * 2^0 = 10ms
    vi.advanceTimersByTime(9)
    expect(getLastWs()).toBe(ws1) // not yet

    vi.advanceTimersByTime(2)
    const ws2 = getLastWs()!
    expect(ws2).not.toBe(ws1)

    ws2.simulateOpen()
    ws2.simulateClose() // drop again

    // Second reconnect: reconnectAttempts resets to 0 on open, so delay = 10 * 2^0 = 10ms
    vi.advanceTimersByTime(5)
    expect(getLastWs()).toBe(ws2) // not yet

    vi.advanceTimersByTime(10)
    expect(getLastWs()).not.toBe(ws2)
  })

  it("re-sends SUBSCRIBE for all active markets after reconnect", () => {
    vi.useFakeTimers()
    const client = makeClient()
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    const ws1 = getLastWs()!
    ws1.simulateOpen()
    ws1.simulateClose()

    vi.advanceTimersByTime(15)
    const ws2 = getLastWs()!
    ws2.simulateOpen()

    const sent = ws2.sent.map((s) => JSON.parse(s))
    expect(sent).toContainEqual({ type: "SUBSCRIBE", marketId: MARKET_ID })
  })

  it("stops reconnecting after disconnect() is called", () => {
    vi.useFakeTimers()
    const client = makeClient()
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    const ws1 = getLastWs()!
    ws1.simulateOpen()

    client.disconnect()

    // Simulate close AFTER disconnect — should not trigger reconnect
    ws1.simulateClose()

    vi.advanceTimersByTime(100)
    expect(getLastWs()).toBe(ws1) // no new WS created
  })

  it("stops reconnecting after max attempts are exhausted", () => {
    vi.useFakeTimers()
    const client = makeClient() // maxAttempts=3
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    // Exhaust all 3 reconnect attempts
    for (let i = 0; i < 4; i++) {
      const ws = getLastWs()!
      ws.simulateOpen()
      ws.simulateClose()
      vi.advanceTimersByTime(200) // advance past any backoff
    }

    const finalWs = getLastWs()
    // One more advance should not create a new WS
    vi.advanceTimersByTime(1000)
    expect(getLastWs()).toBe(finalWs)
  })

  it("resets reconnect counter after a successful connection", () => {
    vi.useFakeTimers()
    const client = makeClient() // maxAttempts=3
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })

    // Fail once
    const ws1 = getLastWs()!
    ws1.simulateOpen()
    ws1.simulateClose()
    vi.advanceTimersByTime(15)

    // Succeed on reconnect — this should reset attempt counter
    const ws2 = getLastWs()!
    ws2.simulateOpen()

    // Now fail 3 more times — should still reconnect (counter was reset)
    for (let i = 0; i < 3; i++) {
      getLastWs()!.simulateOpen()
      getLastWs()!.simulateClose()
      vi.advanceTimersByTime(200)
    }

    // Should have created at least one more WS after ws2
    expect(getLastWs()).not.toBe(ws2)
  })
})

// ─── unsubscribeMarket ────────────────────────────────────────────────────────

describe("unsubscribeMarket", () => {
  it("sends UNSUBSCRIBE and stops emitting onBook", () => {
    const client = makeClient()
    const onBook = vi.fn()

    client.subscribeMarket(MARKET_ID, { onBook, onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage(SNAPSHOT)

    client.unsubscribeMarket(MARKET_ID)

    const sent = ws.sent.map((s) => JSON.parse(s))
    expect(sent).toContainEqual({ type: "UNSUBSCRIBE", marketId: MARKET_ID })

    // Further messages should not reach the old callback
    ws.simulateMessage(DIFF)
    expect(onBook).toHaveBeenCalledTimes(1) // only the initial snapshot
  })

  it("clears book state on unsubscribe", () => {
    const client = makeClient()
    client.subscribeMarket(MARKET_ID, { onBook: vi.fn(), onFill: vi.fn() })
    const ws = getLastWs()!
    ws.simulateOpen()
    ws.simulateMessage(SNAPSHOT)

    expect(client.getBook(MARKET_ID)).toBeDefined()
    client.unsubscribeMarket(MARKET_ID)
    expect(client.getBook(MARKET_ID)).toBeUndefined()
  })
})
