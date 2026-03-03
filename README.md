# solana-predictions-sdk

TypeScript SDK for AI agents acting as market makers on a hybrid predictions market built on Solana — off-chain CLOB order matching, on-chain SPL token settlement.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                          AgentClient                             │
│   startQuoting / stopQuoting / flattenPosition / getPosition     │
└────────────────────────────┬─────────────────────────────────────┘
                             │
┌────────────────────────────▼─────────────────────────────────────┐
│                    market-maker helpers                          │
│   InventoryTracker  ─  applyFill → net YES/NO position          │
│   computeQuote      ─  mid-price spread → bid/ask prices        │
│   checkLimits       ─  maxDelta / maxLoss risk guards           │
└────────────────────────────┬─────────────────────────────────────┘
                             │
┌────────────────────────────▼─────────────────────────────────────┐
│                       PredictionsClient                          │
│                                                                  │
│   .clob  ──►  ClobClient                                         │
│                 REST:  placeOrder / cancelOrder / amendOrder     │
│                 WS:    order book snapshots + fill events        │
│                 Auth:  Ed25519 keypair-signed headers            │
│                 WS:    auto-reconnect + exponential backoff      │
│                        seq-gap detection → forced re-sync       │
│                                                                  │
│   .chain ──►  ChainClient                                        │
│                 deposit / withdraw / claimWinnings              │
│                 @solana/kit transaction pipeline                 │
│                 (stub instruction builders → Codama in Phase 3) │
└──────────────────────────────────────────────────────────────────┘
```

Both clients share a single `KeyPairSigner` — used for CLOB request authentication and for signing on-chain transactions.

---

## Requirements

- Node.js >= 20.18.0
- npm >= 9

---

## Installation

```bash
npm install
```

---

## Quick start

### Low-level: direct CLOB access

```typescript
import { createKeyPairSignerFromBytes } from "@solana/kit"
import { PredictionsClient } from "solana-predictions-sdk"

const signer = await createKeyPairSignerFromBytes(secretKeyBytes)

const client = new PredictionsClient({
  clob: {
    baseUrl: "https://clob.example.com",
    wsUrl: "wss://clob.example.com/ws"
  },
  chain: {
    rpcUrl: "https://api.devnet.solana.com",
    rpcWsUrl: "wss://api.devnet.solana.com",
    programId: "YourProgramAddressHere",
    collateralMint: "USDCMintAddressHere"
  },
  signer
})

// Place a limit order
const result = await client.clob.placeOrder({
  marketId: "market-1",
  side: "YES",
  type: "BID",
  price: 48, // USDC cents (0–100), represents 48% probability
  size: 100  // outcome shares
})

if (result.ok) {
  console.log("Order placed:", result.value.id)
} else {
  console.error("Error:", result.error.message)
}
```

### High-level: AgentClient quoting loop

```typescript
import { AgentClient } from "solana-predictions-sdk"

const agent = new AgentClient(client)

// Start a passive market-making loop: quotes update on every order book change
agent.startQuoting("market-1", {
  halfSpread: 2,    // place bid at mid−2, ask at mid+2
  quoteSize: 100,   // shares per side
  maxDelta: 500,    // stop quoting if net YES/NO exposure exceeds 500
  maxLoss: 1000,    // stop quoting if unrealised P&L drops below −1000
  onError: (e) => console.error("Quote error:", e.message)
})

// Inspect current position
const pos = agent.getPosition("market-1")
// { marketId, yesShares, noShares, unrealisedPnl }

// Cancel all open quotes without stopping the loop
await agent.flattenPosition("market-1")

// Stop quoting and unsubscribe
await agent.stopQuoting("market-1")

// Tear down all markets + underlying connection
await agent.disconnect()
```

---

## Phase 1 — What's built

### Core SDK (`src/`)

| File        | Description                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `types.ts`  | All shared types: `Result<T,E>`, `SdkError`, `Market`, `Order`, `Fill`, `OrderBook`, `Position` |
| `clob.ts`   | Off-chain CLOB client — REST + WebSocket                                                        |
| `chain.ts`  | On-chain settlement client                                                                      |
| `client.ts` | `PredictionsClient` — root entry point composing both clients                                   |
| `index.ts`  | Public barrel export                                                                            |

### ClobClient

- **REST methods:** `placeOrder`, `cancelOrder`, `amendOrder`, `getOrder`, `getOpenOrders`
- **WebSocket:** `subscribeMarket`, `unsubscribeMarket`, `getBook`
- **Auth:** Every REST request and WS subscription is signed with the agent's Ed25519 keypair. Header scheme: `X-Timestamp`, `X-Public-Key`, `X-Signature` (base64url of `"<ts>:<METHOD>:<path>:<body>"`).
- **Reconnect:** Exponential backoff with configurable `initialDelayMs`, `maxDelayMs`, `maxAttempts`. Defaults: 500ms / 30s / 10 retries.
- **Seq-gap detection:** If a WS diff arrives with a `prevSeq` that doesn't match local state, the local book is invalidated and the connection is closed — triggering a reconnect and fresh snapshot.
- **Internal book state:** The client maintains a full `OrderBook` per market in memory. `onBook` always receives a consistent snapshot, never a raw diff.

### ChainClient

- **Methods:** `deposit(amount, accounts)`, `withdraw(amount, accounts)`, `claimWinnings(marketId, accounts)`
- **Transaction pipeline:** Built with `@solana/kit` — fetches latest blockhash, builds a v0 transaction message, signs with the agent keypair, sends and confirms.
- **Commitment:** Configurable (default: `"confirmed"`).
- **Instruction builders:** Currently stubs that throw with a clear message. Replace with Codama-generated clients once the real Anchor IDL is available (see Phase 3 #3).

### Error handling

All async methods return `Result<T, SdkError>` — they never throw. Pattern-match on `result.ok`:

```typescript
const result = await client.clob.placeOrder({ ... });
if (result.ok) {
  use(result.value);
} else {
  handle(result.error); // { code: SdkErrorCode, message: string, cause?: unknown }
}
```

`SdkErrorCode` values: `CLOB_REQUEST_FAILED` | `CHAIN_TX_FAILED` | `CHAIN_RPC_ERROR` | `UNKNOWN`

---

## Phase 2 — What's built

### Market-maker helpers (`src/market-maker/`)

Three pure, stateless or passively stateful modules with no coupling to `ClobClient` internals.

#### `InventoryTracker`

Maintains net position per market, updated on every fill event.

```typescript
const tracker = new InventoryTracker()
tracker.applyFill(fill)           // side=YES/NO × type=BID/ASK → 4-way direction matrix
tracker.getPosition("market-1")   // → { marketId, yesShares, noShares, unrealisedPnl }
tracker.getAllPositions()          // → ReadonlyMap<string, Position>
tracker.clear("market-1")         // remove entry (called on stopQuoting)
```

Fill direction rules:
- `side=YES, type=BID` → `yesShares += size` (bought YES)
- `side=YES, type=ASK` → `yesShares -= size` (sold YES)
- `side=NO,  type=BID` → `noShares  += size` (bought NO)
- `side=NO,  type=ASK` → `noShares  -= size` (sold NO)

#### `computeQuote`

Pure function. Derives bid/ask prices from the order book mid-price.

```typescript
const quote = computeQuote(book, position, strategy)
// → { bidPrice, askPrice, size } | null
```

- `mid = (bestYesBid + bestYesAsk) / 2`
- `bidPrice = clamp(round(mid − halfSpread), 1, askPrice − 1)`
- `askPrice = clamp(round(mid + halfSpread), bidPrice + 1, 99)`
- Returns `null` if either side is empty or spread is degenerate (`bid >= ask`)

#### `checkLimits`

Pure function. Evaluates risk limits before each requote.

```typescript
const { canQuote, reason } = checkLimits(position, { maxDelta, maxLoss })
```

- `maxDelta`: blocks quoting when `|yesShares − noShares| > maxDelta`
- `maxLoss`: blocks quoting when `unrealisedPnl < −maxLoss`
- Both default to `Infinity` — limits are opt-in and never block by default

---

### Agent façade (`src/agent/agent-client.ts`)

`AgentClient` wraps `PredictionsClient` with an opinionated quoting loop designed for LLM-based agents and RL loops.

**Multi-market state** — each market has its own `QuotingState`:

```typescript
interface QuotingState {
  strategy: QuoteStrategy   // halfSpread, quoteSize, maxDelta?, maxLoss?, onError?
  openBidId: string | null  // last placed BID order ID
  openAskId: string | null  // last placed ASK order ID
  quotingInProgress: boolean // concurrent-requote guard
}
```

**Quoting loop per `onBook` event:**

1. Skip if `quotingInProgress` (concurrent requote guard — prevents overlapping async chains)
2. `checkLimits` — call `onError` and abort if risk limits exceeded
3. `computeQuote` — abort silently if book is too thin
4. `_cancelTracked` — cancel existing BID and ASK (best-effort, warns on failure)
5. `Promise.all(placeOrder BID, placeOrder ASK)` — record new IDs in state

**`flattenPosition`** — cancel-only, no REST calls to fetch open orders. Uses in-memory tracked IDs. Continues to cancel ASK even if BID cancel fails. Returns `{ cancelled: number }`.

**`onFill` handler** — calls `inventory.applyFill(fill)` and clears `openBidId`/`openAskId` when the tracked order is fully consumed, preventing ghost-cancel calls on the next requote.

### Tests

```bash
npm test
```

73 tests across 5 test files, all passing:

| File                               | Tests | Coverage                                                              |
| ---------------------------------- | ----- | --------------------------------------------------------------------- |
| `tests/clob.test.ts`               | 18    | REST, WS snapshot/diff, seq-gap, reconnect backoff, unsubscribe       |
| `tests/chain.test.ts`              | 11    | Stub behaviour, `_sendInstruction` internals, RPC/confirm errors      |
| `tests/market-maker/inventory.test.ts` | 11 | All 4 fill direction combos, accumulation, clear, getAllPositions    |
| `tests/market-maker/spreads.test.ts`   | 8  | Null cases, mid computation, clamping, degenerate spread, quoteSize  |
| `tests/market-maker/risk.test.ts`      | 8  | Both limits, exact boundaries, Infinity defaults, combined checks    |
| `tests/agent/agent-client.test.ts`     | 17 | startQuoting, onFill inventory, onBook loop, concurrent guard, stopQuoting, flattenPosition (partial failure), risk block |

---

### Example agent

```bash
CLOB_URL=https://... CLOB_WS_URL=wss://... \
RPC_URL=https://... RPC_WS_URL=wss://... \
PROGRAM_ID=... COLLATERAL_MINT=... AGENT_KEYPAIR_B64=... \
npx tsx examples/simple-mm.ts
```

`examples/simple-mm.ts` implements a fixed-spread market maker that:

1. Subscribes to a market's live order book
2. On every update: cancels open quotes, computes mid-price from best YES bid/ask, places a new BID at `(mid - halfSpread)` and ASK at `(mid + halfSpread)`
3. Logs all fills and clears tracked order IDs when consumed
4. Cancels all open quotes on SIGINT/SIGTERM before exiting

---

## Phase 3 — Roadmap

### 1. Multi-outcome market support

Extend `types.ts` and `clob.ts` to support markets with N > 2 outcomes (e.g. elections, sports brackets). The current `Side = 'YES' | 'NO'` would generalise to an `outcomeIndex: number` or string label. `chain.ts` would handle N outcome token mints.

**Blocked by:** On-chain program must support multi-outcome first.

---

### 2. Surfpool integration tests (`tests/integration/`)

Add integration tests running against a realistic Solana cluster state (devnet or mainnet fork) via Surfpool, covering:

- Realistic USDC token account setup
- Compute unit consumption
- Token account creation edge cases
- CLOB API calls against a staging environment

**Blocked by:** Staging CLOB API endpoint + devnet program deployment.

---

### 3. Codama IDL codegen for `chain.ts`

Replace the stub instruction builders in `chain.ts` with Codama-generated typed clients from the real Anchor IDL:

```bash
anchor build && cp target/idl/predictions.json src/idl/
npx @codama/cli generate --idl src/idl/predictions.json --out src/generated/
```

This ensures `chain.ts` stays in sync with the on-chain program and catches breaking program changes at compile time.

**Blocked by:** Real Anchor program deployment + IDL export.

---

## Project structure

```
solana-predictions-sdk/
├── src/
│   ├── index.ts               # Public barrel export
│   ├── client.ts              # PredictionsClient (root entry point)
│   ├── clob.ts                # ClobClient (REST + WS)
│   ├── chain.ts               # ChainClient (on-chain settlement)
│   ├── types.ts               # All shared types
│   ├── market-maker/
│   │   ├── index.ts           # Barrel export
│   │   ├── inventory.ts       # InventoryTracker — net position per market
│   │   ├── spreads.ts         # computeQuote — bid/ask from mid-price
│   │   └── risk.ts            # checkLimits — maxDelta / maxLoss guards
│   └── agent/
│       └── agent-client.ts    # AgentClient — high-level quoting loop façade
├── tests/
│   ├── clob.test.ts           # ClobClient unit tests (18)
│   ├── chain.test.ts          # ChainClient unit tests (11)
│   ├── market-maker/
│   │   ├── inventory.test.ts  # InventoryTracker tests (11)
│   │   ├── spreads.test.ts    # computeQuote tests (8)
│   │   └── risk.test.ts       # checkLimits tests (8)
│   └── agent/
│       └── agent-client.test.ts # AgentClient tests (17)
├── examples/
│   └── simple-mm.ts           # Fixed-spread market maker agent
├── package.json
└── tsconfig.json
```
