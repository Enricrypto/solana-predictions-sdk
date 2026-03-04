/**
 * ClobClient — off-chain CLOB REST + WebSocket client.
 *
 * Data flow:
 *
 *   Agent
 *     │
 *     ├── placeOrder() / cancelOrder() / amendOrder()
 *     │       └── REST POST/DELETE/PATCH ──► CLOB API
 *     │                                      (keypair-signed headers)
 *     │
 *     └── subscribeMarket(marketId, { onBook, onFill })
 *             └── WebSocket ◄──── CLOB API streams diffs + fills
 *                     │
 *                     ├── snapshot msg  → replace internal OrderBook state
 *                     ├── diff msg      → apply diff, check seq gap
 *                     │     seq gap detected → reconnect + re-sync
 *                     └── fill msg      → emit Fill to subscriber
 *
 * Reconnect state machine:
 *
 *   ┌──────────────┐
 *   │ DISCONNECTED │◄──────────────────────────────────── max retries exceeded
 *   └──────┬───────┘
 *          │ subscribeMarket() or _connect()
 *          ▼
 *   ┌──────────────┐
 *   │  CONNECTING  │──── error ──────────────────────────────────────────────┐
 *   └──────┬───────┘                                                         │
 *          │ open                                                             │
 *          ▼                                                                  │
 *   ┌──────────────┐   close / error / seq gap                               │
 *   │  CONNECTED   │─────────────────────────► ┌──────────────────────────┐  │
 *   └──────────────┘                           │ RECONNECTING (exp backoff)├──┘
 *                                              └────────────┬─────────────┘
 *                                                           │ retry after delay
 *                                                           ▼
 *                                                  ┌──────────────┐
 *                                                  │  CONNECTING  │
 *                                                  └──────────────┘
 */

import WebSocket from "ws"
import type { KeyPairSigner } from "@solana/kit"
import {
  ok,
  err,
  type Result,
  type Order,
  type PlaceOrderParams,
  type Fill,
  type OrderBook,
  type OrderBookDiff,
  type OrderBookSnapshot,
  type PriceLevel,
  type SdkError
} from "./types.js"

// ─── Config ───────────────────────────────────────────────────────────────────

export interface ClobClientConfig {
  /** Base URL of the CLOB REST API. Must use HTTPS in production. */
  baseUrl: string
  /** WebSocket URL of the CLOB streaming API. Must use WSS in production. */
  wsUrl: string
  /**
   * Solana keypair signer. Used to sign auth headers for every REST request
   * and for WS auth frames when wsAuth.signedFrame is enabled.
   *
   * Auth header scheme:
   *   X-Timestamp:  Unix ms (string)
   *   X-Public-Key: base58 address (from signer.address)
   *   X-Signature:  base64url Ed25519 sig of "<timestamp>:<METHOD>:<path>:<body>"
   *                 body is "" for requests with no body.
   */
  signer: KeyPairSigner
  reconnect?: {
    /** Initial backoff in ms. Default: 500 */
    initialDelayMs?: number
    /** Maximum backoff in ms. Default: 30_000 */
    maxDelayMs?: number
    /** Maximum number of reconnect attempts before giving up. Default: 10 */
    maxAttempts?: number
  }
  /**
   * WebSocket authentication. Configure to match the server's auth scheme.
   * By default no WS auth is sent (backward compatible).
   */
  wsAuth?: {
    /**
     * If true, sends a signed AUTH frame on WS open, before any SUBSCRIBE
     * messages. Signed with the agent's existing keypair — no additional
     * secret needed. Recommended for production.
     *
     * Frame shape: { type: "AUTH", publicKey, timestamp, signature }
     * where signature = base64url(Ed25519(privateKey, "WS_AUTH:<timestamp>"))
     */
    signedFrame?: boolean
    /**
     * If set, appends ?token=<value> to the WS URL at connection time.
     * Use for servers that authenticate via a pre-shared token in the URL.
     */
    urlToken?: string
  }
}

// ─── WS message shapes (internal) ────────────────────────────────────────────

type WsMessage =
  | { type: "snapshot"; data: OrderBookSnapshot }
  | { type: "diff"; data: OrderBookDiff }
  | { type: "fill"; data: Fill }

// ─── Subscription callbacks ───────────────────────────────────────────────────

export interface MarketSubscription {
  /**
   * Called with a full OrderBook snapshot after every update.
   * The snapshot is always consistent — never partial.
   */
  onBook: (book: OrderBook) => void
  onFill: (fill: Fill) => void
}

// ─── Runtime schema validation ────────────────────────────────────────────────

/**
 * Guards against malformed, unexpected, or malicious server payloads.
 * TypeScript casts provide no runtime safety — this does.
 */
function isValidWsMessage(raw: unknown): raw is WsMessage {
  if (typeof raw !== "object" || raw === null) return false
  const obj = raw as Record<string, unknown>
  if (typeof obj.data !== "object" || obj.data === null) return false
  const data = obj.data as Record<string, unknown>

  switch (obj.type) {
    case "snapshot":
      return typeof data.marketId === "string" && typeof data.seq === "number"
    case "diff":
      return (
        typeof data.marketId === "string" &&
        typeof data.seq === "number" &&
        typeof data.prevSeq === "number"
      )
    case "fill":
      return (
        typeof data.marketId === "string" &&
        typeof data.orderId === "string" &&
        typeof data.size === "number" &&
        (data.size as number) > 0
      )
    default:
      return false
  }
}

// ─── ClobClient ───────────────────────────────────────────────────────────────

export class ClobClient {
  private readonly cfg: {
    baseUrl: string
    wsUrl: string
    signer: KeyPairSigner
    reconnect: {
      initialDelayMs: number
      maxDelayMs: number
      maxAttempts: number
    }
    wsAuth: ClobClientConfig["wsAuth"]
  }

  private ws: WebSocket | null = null
  /** Internal order book state per market. */
  private readonly books = new Map<string, OrderBook>()
  /** Active subscriptions per market. */
  private readonly subscriptions = new Map<string, MarketSubscription>()
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(config: ClobClientConfig) {
    if (!config.baseUrl.startsWith("https://")) {
      throw new Error(
        `[ClobClient] baseUrl must use HTTPS (got: "${config.baseUrl}"). ` +
        "Signed auth headers must never travel over plaintext."
      )
    }
    if (!config.wsUrl.startsWith("wss://")) {
      throw new Error(
        `[ClobClient] wsUrl must use WSS (got: "${config.wsUrl}"). ` +
        "Signed auth frames must never travel over plaintext."
      )
    }

    this.cfg = {
      baseUrl: config.baseUrl,
      wsUrl: config.wsUrl,
      signer: config.signer,
      reconnect: {
        initialDelayMs: config.reconnect?.initialDelayMs ?? 500,
        maxDelayMs: config.reconnect?.maxDelayMs ?? 30_000,
        maxAttempts: config.reconnect?.maxAttempts ?? 10
      },
      wsAuth: config.wsAuth
    }
  }

  // ── Auth ──────────────────────────────────────────────────────────────────

  private async _buildAuthHeaders(
    method: string,
    path: string,
    body: string
  ): Promise<Record<string, string>> {
    const timestamp = Date.now().toString()
    const message = `${timestamp}:${method.toUpperCase()}:${path}:${body}`
    const messageBytes = new TextEncoder().encode(message)

    const signatureBuffer = await crypto.subtle.sign(
      "Ed25519",
      this.cfg.signer.keyPair.privateKey,
      messageBytes
    )

    return {
      "X-Timestamp": timestamp,
      "X-Public-Key": this.cfg.signer.address,
      "X-Signature": Buffer.from(signatureBuffer).toString("base64url")
    }
  }

  // ── REST ──────────────────────────────────────────────────────────────────

  private async _request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<Result<T, SdkError>> {
    const bodyStr = body !== undefined ? JSON.stringify(body) : ""

    let authHeaders: Record<string, string>
    try {
      authHeaders = await this._buildAuthHeaders(method, path, bodyStr)
    } catch (cause) {
      return err({ code: "UNKNOWN", message: "Failed to sign request", cause })
    }

    let response: Response
    try {
      response = await fetch(`${this.cfg.baseUrl}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...authHeaders
        },
        body: bodyStr !== "" ? bodyStr : undefined
      })
    } catch (cause) {
      return err({
        code: "CLOB_REQUEST_FAILED",
        message: "Network error",
        cause
      })
    }

    if (!response.ok) {
      let message = `HTTP ${response.status}`
      try {
        const text = await response.text()
        if (text) {
          // Truncate verbose server errors to prevent internal details leaking into logs.
          const truncated = text.length > 200 ? `${text.slice(0, 200)}…` : text
          message = `HTTP ${response.status}: ${truncated}`
        }
      } catch {
        /* ignore */
      }
      return err({ code: "CLOB_REQUEST_FAILED", message })
    }

    try {
      return ok((await response.json()) as T)
    } catch (cause) {
      return err({
        code: "CLOB_REQUEST_FAILED",
        message: "Failed to parse response JSON",
        cause
      })
    }
  }

  // ── Order management ──────────────────────────────────────────────────────

  async placeOrder(params: PlaceOrderParams): Promise<Result<Order, SdkError>> {
    return this._request<Order>("POST", "/orders", params)
  }

  async cancelOrder(
    orderId: string
  ): Promise<Result<{ cancelled: true }, SdkError>> {
    return this._request("DELETE", `/orders/${encodeURIComponent(orderId)}`)
  }

  async amendOrder(
    orderId: string,
    params: Partial<Pick<PlaceOrderParams, "price" | "size">>
  ): Promise<Result<Order, SdkError>> {
    return this._request<Order>(
      "PATCH",
      `/orders/${encodeURIComponent(orderId)}`,
      params
    )
  }

  async getOrder(orderId: string): Promise<Result<Order, SdkError>> {
    return this._request<Order>("GET", `/orders/${encodeURIComponent(orderId)}`)
  }

  async getOpenOrders(marketId: string): Promise<Result<Order[], SdkError>> {
    return this._request<Order[]>(
      "GET",
      `/orders?marketId=${encodeURIComponent(marketId)}&status=OPEN`
    )
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────

  private _buildWsUrl(): string {
    if (this.cfg.wsAuth?.urlToken) {
      return `${this.cfg.wsUrl}?token=${encodeURIComponent(this.cfg.wsAuth.urlToken)}`
    }
    return this.cfg.wsUrl
  }

  /**
   * Sends a signed AUTH frame. No extra secret — uses the existing agent keypair.
   * Server verifies Ed25519 signature against the agent's public key.
   */
  private async _sendSignedAuthFrame(ws: WebSocket): Promise<void> {
    const timestamp = Date.now().toString()
    const messageBytes = new TextEncoder().encode(`WS_AUTH:${timestamp}`)
    const signatureBuffer = await crypto.subtle.sign(
      "Ed25519",
      this.cfg.signer.keyPair.privateKey,
      messageBytes
    )
    ws.send(JSON.stringify({
      type: "AUTH",
      publicKey: this.cfg.signer.address,
      timestamp,
      signature: Buffer.from(signatureBuffer).toString("base64url")
    }))
  }

  private _sendSubscriptions(ws: WebSocket): void {
    for (const marketId of this.subscriptions.keys()) {
      ws.send(JSON.stringify({ type: "SUBSCRIBE", marketId }))
    }
  }

  private _connect(): void {
    if (this.stopped) return

    const ws = new WebSocket(this._buildWsUrl())
    this.ws = ws

    ws.on("open", () => {
      this.reconnectAttempts = 0

      if (this.cfg.wsAuth?.signedFrame) {
        // Auth frame requires async signing — SUBSCRIBE sent only after auth completes.
        this._sendSignedAuthFrame(ws)
          .then(() => this._sendSubscriptions(ws))
          .catch((cause) => {
            console.error("[ClobClient] WS auth frame signing failed — closing", cause)
            ws.close()
          })
      } else {
        // No signed frame — subscribe synchronously (URL token is already in the URL).
        this._sendSubscriptions(ws)
      }
    })

    ws.on("message", (data) => {
      let raw: unknown
      try {
        raw = JSON.parse(data.toString())
      } catch {
        return // ignore malformed frames
      }

      if (!isValidWsMessage(raw)) {
        console.warn("[ClobClient] Received WS message with unexpected shape — ignoring")
        return
      }

      this._handleMessage(raw)
    })

    ws.on("close", () => {
      if (!this.stopped) this._scheduleReconnect()
    })

    ws.on("error", () => {
      // 'close' always fires after 'error' in the ws library.
      // Reconnect is handled in the 'close' handler.
    })
  }

  private _handleMessage(msg: WsMessage): void {
    switch (msg.type) {
      case "snapshot":
        this._applySnapshot(msg.data)
        break
      case "diff":
        this._applyDiff(msg.data)
        break
      case "fill": {
        const sub = this.subscriptions.get(msg.data.marketId)
        sub?.onFill(msg.data)
        break
      }
    }
  }

  private _applySnapshot(snapshot: OrderBookSnapshot): void {
    const book: OrderBook = {
      marketId: snapshot.marketId,
      seq: snapshot.seq,
      bids: snapshot.bids,
      asks: snapshot.asks,
      updatedAt: Date.now()
    }
    this.books.set(snapshot.marketId, book)
    this.subscriptions.get(snapshot.marketId)?.onBook(book)
  }

  private _applyDiff(diff: OrderBookDiff): void {
    const current = this.books.get(diff.marketId)

    // Sequence gap: our local state is behind or ahead of the server.
    // Invalidate and reconnect to get a fresh snapshot.
    if (!current || current.seq !== diff.prevSeq) {
      this._handleSeqGap(diff.marketId, current?.seq, diff.prevSeq)
      return
    }

    const updated: OrderBook = {
      marketId: diff.marketId,
      seq: diff.seq,
      bids: {
        yes: mergePriceLevels(current.bids.yes, diff.bids.yes, false),
        no: mergePriceLevels(current.bids.no, diff.bids.no, false)
      },
      asks: {
        yes: mergePriceLevels(current.asks.yes, diff.asks.yes, true),
        no: mergePriceLevels(current.asks.no, diff.asks.no, true)
      },
      updatedAt: Date.now()
    }

    this.books.set(diff.marketId, updated)
    this.subscriptions.get(diff.marketId)?.onBook(updated)
  }

  /**
   * Detected a sequence gap for a market. Invalidates local book state for
   * that market and closes the WS so the reconnect loop fetches fresh snapshots.
   */
  private _handleSeqGap(
    marketId: string,
    localSeq: number | undefined,
    expectedPrevSeq: number
  ): void {
    this.books.delete(marketId)
    console.warn(
      `[ClobClient] Sequence gap on market ${marketId}: ` +
        `local seq=${localSeq ?? "none"}, diff.prevSeq=${expectedPrevSeq}. ` +
        "Reconnecting to re-sync."
    )
    this.ws?.close()
    // The 'close' event fires next → _scheduleReconnect().
  }

  private _scheduleReconnect(): void {
    const { initialDelayMs, maxDelayMs, maxAttempts } = this.cfg.reconnect

    if (this.reconnectAttempts >= maxAttempts) {
      console.error(
        `[ClobClient] Max reconnect attempts (${maxAttempts}) reached. Giving up.`
      )
      return
    }

    const delay = Math.min(
      initialDelayMs * Math.pow(2, this.reconnectAttempts),
      maxDelayMs
    )
    this.reconnectAttempts += 1

    this.reconnectTimer = setTimeout(() => {
      this._connect()
    }, delay)
  }

  /**
   * Subscribe to live order book snapshots and fill events for a market.
   * The first `onBook` call will arrive once the server sends the initial
   * snapshot; until then `getBook()` returns undefined for this market.
   */
  subscribeMarket(marketId: string, callbacks: MarketSubscription): void {
    this.subscriptions.set(marketId, callbacks)

    if (
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      this._connect()
    } else if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "SUBSCRIBE", marketId }))
    }
    // If CONNECTING, the 'open' handler sends SUBSCRIBE for all active markets.
  }

  /** Stop receiving events for a market. */
  unsubscribeMarket(marketId: string): void {
    this.subscriptions.delete(marketId)
    this.books.delete(marketId)
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "UNSUBSCRIBE", marketId }))
    }
  }

  /**
   * Returns the last known full order book snapshot for a market.
   * Returns undefined if no snapshot has been received yet (e.g. still
   * connecting, or after a seq gap before re-sync completes).
   */
  getBook(marketId: string): OrderBook | undefined {
    return this.books.get(marketId)
  }

  /** Close the WebSocket and cancel all pending reconnects. */
  disconnect(): void {
    this.stopped = true
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.ws?.close()
    this.ws = null
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Merges a list of diff price levels into existing levels.
 * A diff entry with size=0 means "remove this price level".
 *
 * @param ascending  true → sort ascending (asks), false → sort descending (bids)
 */
function mergePriceLevels(
  existing: PriceLevel[],
  diff: PriceLevel[],
  ascending: boolean
): PriceLevel[] {
  const map = new Map<number, number>(existing.map((l) => [l.price, l.size]))

  for (const level of diff) {
    if (level.size === 0) {
      map.delete(level.price)
    } else {
      map.set(level.price, level.size)
    }
  }

  const result: PriceLevel[] = Array.from(map.entries()).map(
    ([price, size]) => ({
      price,
      size
    })
  )

  result.sort((a, b) => (ascending ? a.price - b.price : b.price - a.price))
  return result
}
