# solana-predictions-sdk

TypeScript SDK for AI agents acting as market makers on a hybrid predictions market built on Solana — off-chain CLOB order matching, on-chain SPL token settlement.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                        PredictionsClient                         │
│                                                                  │
│   .clob  ──►  ClobClient                                         │
│                 REST:  placeOrder / cancelOrder / amendOrder      │
│                 WS:    order book snapshots + fill events         │
│                 Auth:  Ed25519 keypair-signed headers             │
│                 WS:    auto-reconnect + exponential backoff       │
│                        seq-gap detection → forced re-sync        │
│                                                                  │
│   .chain ──►  ChainClient                                        │
│                 deposit / withdraw / claimWinnings               │
│                 @solana/kit transaction pipeline                  │
│                 (stub instruction builders → Codama in Phase 2)  │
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

```typescript
import { createKeyPairSignerFromBytes } from '@solana/kit';
import { PredictionsClient } from 'solana-predictions-sdk';

const signer = await createKeyPairSignerFromBytes(secretKeyBytes);

const client = new PredictionsClient({
  clob: {
    baseUrl: 'https://clob.example.com',
    wsUrl:   'wss://clob.example.com/ws',
  },
  chain: {
    rpcUrl:         'https://api.devnet.solana.com',
    rpcWsUrl:       'wss://api.devnet.solana.com',
    programId:      'YourProgramAddressHere',
    collateralMint: 'USDCMintAddressHere',
  },
  signer,
});

// Place a limit order
const result = await client.clob.placeOrder({
  marketId: 'market-1',
  side:     'YES',
  type:     'BID',
  price:    48,    // USDC cents (0–100), represents 48% probability
  size:     100,   // outcome shares
});

if (result.ok) {
  console.log('Order placed:', result.value.id);
} else {
  console.error('Error:', result.error.message);
}

// Subscribe to live order book
client.clob.subscribeMarket('market-1', {
  onBook: (book) => console.log('Book updated:', book.bids.yes[0]),
  onFill: (fill) => console.log('Fill:', fill),
});

// Deposit USDC collateral
const deposit = await client.chain.deposit(1_000_000n, {
  signerUsdcAta:  'AgentATAAddress',
  escrowAccount:  'EscrowAddress',
});

// Tear down
client.disconnect();
```

---

## Phase 1 — What's built

### Core SDK (`src/`)

| File | Description |
|------|-------------|
| `types.ts` | All shared types: `Result<T,E>`, `SdkError`, `Market`, `Order`, `Fill`, `OrderBook`, `Position` |
| `clob.ts` | Off-chain CLOB client — REST + WebSocket |
| `chain.ts` | On-chain settlement client |
| `client.ts` | `PredictionsClient` — root entry point composing both clients |
| `index.ts` | Public barrel export |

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
- **Instruction builders:** Currently stubs that throw with a clear message. Replace with Codama-generated clients once the real Anchor IDL is available (see Phase 2 #5).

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

### Tests

```bash
npm test
```

- `tests/clob.test.ts` — 18 tests: REST happy/4xx/network-error, WS snapshot, diff merge, seq-gap detection, reconnect backoff, unsubscribe. Uses `vitest` + mocked `ws`.
- `tests/chain.test.ts` — 11 tests: stub behavior (all return `err` with `CHAIN_TX_FAILED`), `_sendInstruction` internals (RPC error, sendAndConfirm error, happy path). Uses `vitest` + mocked `@solana/kit`.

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

## Phase 2 — Roadmap

### 1. Market-maker helper layer (`src/market-maker/`)

Add `inventory.ts`, `spreads.ts`, and `risk.ts` modules that consume `onFill` and `onBook` events from `ClobClient` and maintain:

- Net position per outcome (YES/NO shares)
- Fair-value estimate from mid-price
- Configurable spread around fair value
- Exposure limits (max delta, max loss)

**Blocked by:** Phase 1 core must be stable. No external dependencies.

---

### 2. Agent façade (`src/agent/agent-client.ts`)

A high-level `AgentClient` wrapping `PredictionsClient` with an opinionated API for the common agent loop:

```typescript
await agent.startQuoting(marketId, strategy);
await agent.stopQuoting(marketId);
await agent.flattenPosition(marketId);
```

Designed as the interface an LLM-based agent or reinforcement learning loop would consume directly.

**Blocked by:** Market-maker helper layer (#1).

---

### 3. Multi-outcome market support

Extend `types.ts` and `clob.ts` to support markets with N > 2 outcomes (e.g. elections, sports brackets). The current `Side = 'YES' | 'NO'` would generalise to an `outcomeIndex: number` or string label. `chain.ts` would handle N outcome token mints.

**Blocked by:** On-chain program must support multi-outcome first.

---

### 4. Surfpool integration tests (`tests/integration/`)

Add integration tests running against a realistic Solana cluster state (devnet or mainnet fork) via Surfpool, covering:

- Realistic USDC token account setup
- Compute unit consumption
- Token account creation edge cases
- CLOB API calls against a staging environment

**Blocked by:** Staging CLOB API endpoint + devnet program deployment.

---

### 5. Codama IDL codegen for `chain.ts`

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
│   ├── index.ts          # Public barrel export
│   ├── client.ts         # PredictionsClient (root entry point)
│   ├── clob.ts           # ClobClient (REST + WS)
│   ├── chain.ts          # ChainClient (on-chain settlement)
│   └── types.ts          # All shared types
├── tests/
│   ├── clob.test.ts      # ClobClient unit tests (18)
│   └── chain.test.ts     # ChainClient unit tests (11)
├── examples/
│   └── simple-mm.ts      # Fixed-spread market maker agent
├── package.json
└── tsconfig.json
```
