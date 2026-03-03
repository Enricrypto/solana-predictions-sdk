/**
 * simple-mm.ts — minimal market-maker agent example.
 *
 * Strategy: fixed-spread quoting around the current mid-price.
 *
 *   On every order book update:
 *     1. Cancel all open quotes
 *     2. Compute mid-price from best YES bid/ask
 *     3. Place a new BID at (mid - halfSpread) and ASK at (mid + halfSpread)
 *
 *   On every fill:
 *     Log the fill. (Real agents would update inventory and adjust quotes here.)
 *
 * Prerequisites:
 *   - Set env vars: CLOB_URL, CLOB_WS_URL, RPC_URL, RPC_WS_URL,
 *                   PROGRAM_ID, COLLATERAL_MINT, AGENT_KEYPAIR_B64
 *   - AGENT_KEYPAIR_B64: base64-encoded 64-byte Ed25519 secret key
 *
 * Run:
 *   npx tsx examples/simple-mm.ts
 */

import {
  createKeyPairSignerFromBytes,
  type Address,
} from "@solana/kit"
import { PredictionsClient } from "../src/index.js"
import type { OrderBook, Fill } from "../src/index.js"

// ─── Config ───────────────────────────────────────────────────────────────────

const MARKET_ID = process.env.MARKET_ID ?? "market-1"
const HALF_SPREAD = Number(process.env.HALF_SPREAD ?? "2") // USDC cents
const QUOTE_SIZE = Number(process.env.QUOTE_SIZE ?? "100") // outcome shares
const CLOB_URL = requireEnv("CLOB_URL")
const CLOB_WS_URL = requireEnv("CLOB_WS_URL")
const RPC_URL = requireEnv("RPC_URL")
const RPC_WS_URL = requireEnv("RPC_WS_URL")
const PROGRAM_ID = requireEnv("PROGRAM_ID") as Address
const COLLATERAL_MINT = requireEnv("COLLATERAL_MINT") as Address
const KEYPAIR_B64 = requireEnv("AGENT_KEYPAIR_B64")

function requireEnv(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env var: ${name}`)
  return v
}

// ─── Agent state ──────────────────────────────────────────────────────────────

// Track live quote order IDs so we can cancel before re-quoting.
// null = no open quote on that side.
let openBidId: string | null = null
let openAskId: string | null = null

// ─── Quoting logic ────────────────────────────────────────────────────────────

/**
 * Computes mid-price from the best YES bid and ask.
 * Returns null if either side of the book is empty.
 *
 *   best YES bid ──► price buyers will pay
 *   best YES ask ──► price sellers will take
 *   mid          ──► (bid + ask) / 2
 */
function computeMid(book: OrderBook): number | null {
  const bestBid = book.bids.yes[0]?.price  // highest bid (sorted desc)
  const bestAsk = book.asks.yes[0]?.price  // lowest ask (sorted asc)
  if (bestBid === undefined || bestAsk === undefined) return null
  return (bestBid + bestAsk) / 2
}

async function requote(client: PredictionsClient, book: OrderBook): Promise<void> {
  const mid = computeMid(book)
  if (mid === null) {
    console.log("[MM] Book too thin to quote — skipping")
    return
  }

  const bidPrice = Math.max(1, Math.round(mid - HALF_SPREAD))
  const askPrice = Math.min(99, Math.round(mid + HALF_SPREAD))

  // Cancel existing quotes before placing new ones.
  await cancelIfOpen(client, openBidId, "BID")
  await cancelIfOpen(client, openAskId, "ASK")
  openBidId = null
  openAskId = null

  // Place new quotes in parallel.
  const [bidResult, askResult] = await Promise.all([
    client.clob.placeOrder({
      marketId: MARKET_ID,
      side: "YES",
      type: "BID",
      price: bidPrice,
      size: QUOTE_SIZE,
    }),
    client.clob.placeOrder({
      marketId: MARKET_ID,
      side: "YES",
      type: "ASK",
      price: askPrice,
      size: QUOTE_SIZE,
    }),
  ])

  if (bidResult.ok) {
    openBidId = bidResult.value.id
    console.log(`[MM] BID placed @ ${bidPrice}¢  id=${openBidId}`)
  } else {
    console.error(`[MM] BID failed: ${bidResult.error.message}`)
  }

  if (askResult.ok) {
    openAskId = askResult.value.id
    console.log(`[MM] ASK placed @ ${askPrice}¢  id=${openAskId}`)
  } else {
    console.error(`[MM] ASK failed: ${askResult.error.message}`)
  }
}

async function cancelIfOpen(
  client: PredictionsClient,
  orderId: string | null,
  side: string,
): Promise<void> {
  if (!orderId) return
  const result = await client.clob.cancelOrder(orderId)
  if (result.ok) {
    console.log(`[MM] Cancelled ${side} ${orderId}`)
  } else {
    // Order may have been fully filled — not necessarily an error worth stopping for.
    console.warn(`[MM] Cancel ${side} ${orderId} failed: ${result.error.message}`)
  }
}

function onFill(fill: Fill): void {
  console.log(
    `[MM] Fill: ${fill.side} ${fill.type} ${fill.size} shares @ ${fill.price}¢  ` +
    `(orderId=${fill.orderId})`,
  )
  // Clear the tracked order ID if it was fully consumed.
  // A real agent would update inventory and adjust quotes here.
  if (fill.orderId === openBidId) openBidId = null
  if (fill.orderId === openAskId) openAskId = null
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────

function registerShutdown(client: PredictionsClient): void {
  const shutdown = async () => {
    console.log("\n[MM] Shutting down — cancelling open quotes...")
    await Promise.all([
      cancelIfOpen(client, openBidId, "BID"),
      cancelIfOpen(client, openAskId, "ASK"),
    ])
    client.disconnect()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // Load keypair from base64-encoded 64-byte secret key.
  const secretBytes = Buffer.from(KEYPAIR_B64, "base64")
  const signer = await createKeyPairSignerFromBytes(secretBytes)
  console.log(`[MM] Agent address: ${signer.address}`)

  const client = new PredictionsClient({
    clob: { baseUrl: CLOB_URL, wsUrl: CLOB_WS_URL },
    chain: {
      rpcUrl: RPC_URL,
      rpcWsUrl: RPC_WS_URL,
      programId: PROGRAM_ID,
      collateralMint: COLLATERAL_MINT,
    },
    signer,
  })

  registerShutdown(client)

  console.log(`[MM] Subscribing to market ${MARKET_ID}...`)
  client.clob.subscribeMarket(MARKET_ID, {
    onBook: (book) => {
      // Fire-and-forget requote on every book update.
      // A production agent would debounce or rate-limit this.
      requote(client, book).catch((e) =>
        console.error("[MM] requote error:", e),
      )
    },
    onFill,
  })

  console.log("[MM] Running. Press Ctrl+C to stop.")
}

main().catch((e) => {
  console.error("[MM] Fatal:", e)
  process.exit(1)
})
