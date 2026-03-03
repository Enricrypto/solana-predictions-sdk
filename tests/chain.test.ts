/**
 * Tests for ChainClient (src/chain.ts).
 *
 * NOTE: Instruction builders are stubs (see TODOS.md #5). Two tiers of tests:
 *
 *   Tier 1 — Stub behavior (always runnable):
 *     Verify that deposit/withdraw/claimWinnings return err(CHAIN_TX_FAILED)
 *     with a descriptive message when the stub throws.
 *
 *   Tier 2 — _sendInstruction internals (mocked @solana/kit):
 *     Verify RPC error and sendAndConfirm error paths by bypassing the stubs
 *     and calling _sendInstruction directly. Uses vi.mock to override just
 *     the RPC/signing calls while keeping the rest of @solana/kit real.
 *
 *   Tier 3 — TODO: Add LiteSVM happy-path tests once real Codama-generated
 *     instruction builders replace the stubs (see TODOS.md #5).
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"
import { ChainClient } from "../src/chain.js"
import type { KeyPairSigner, Address, IInstruction } from "@solana/kit"

// ─── Mock @solana/kit RPC and signing layer ───────────────────────────────────
//
//  vi.hoisted() ensures these vi.fn() refs exist before vi.mock() runs.
//  Tests can configure per-case behavior via .mockResolvedValueOnce / etc.
//
const mockSendAndConfirm = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

const mockGetLatestBlockhash = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    value: {
      blockhash: "testblockhash1111111111111111111111111111111",
      lastValidBlockHeight: 1000n,
    },
  }),
)

// Spy on the outer getLatestBlockhash(opts) call so tests can assert
// the commitment option was forwarded correctly.
const mockGetLatestBlockhashRpc = vi.hoisted(() =>
  vi.fn((_opts?: unknown) => ({ send: mockGetLatestBlockhash })),
)

// signTransactionMessageWithSigners is mocked so tests don't need a real
// Ed25519 CryptoKeyPair that can sign Solana transaction messages.
const mockSignTx = vi.hoisted(() => vi.fn(async (msg: unknown) => msg))
const mockGetSig = vi.hoisted(() =>
  vi.fn(() => "mockTxSig111111111111111111111111111111111111111111111111111"),
)

vi.mock("@solana/kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/kit")>()

  const mockRpc = {
    getLatestBlockhash: mockGetLatestBlockhashRpc,
  }

  return {
    ...actual,
    createSolanaRpc: vi.fn(() => mockRpc),
    createSolanaRpcSubscriptions: vi.fn(() => ({})),
    sendAndConfirmTransactionFactory: vi.fn(() => mockSendAndConfirm),
    // Override signing so tests don't need a real CryptoKeyPair
    signTransactionMessageWithSigners: mockSignTx,
    getSignatureFromTransaction: mockGetSig,
  }
})

// ─── Fixtures ─────────────────────────────────────────────────────────────────

let mockSigner: KeyPairSigner

beforeAll(async () => {
  // Ed25519 key pair is only used to satisfy the signer type — signing itself
  // is intercepted by the mockSignTx mock above.
  const keyPair = await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ])
  mockSigner = {
    address: "AgentPubkey1111111111111111111111111111111" as Address,
    keyPair,
    signMessages: vi.fn(),
    signTransactions: vi.fn(),
  } as unknown as KeyPairSigner
})

function makeClient() {
  return new ChainClient({
    rpcUrl: "https://api.devnet.solana.com",
    rpcWsUrl: "wss://api.devnet.solana.com",
    programId: "PredictProgram11111111111111111111111111111" as Address,
    collateralMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as Address,
    signer: mockSigner,
  })
}

/** A minimal valid IInstruction (no accounts or data needed for mock tests). */
const MOCK_INSTRUCTION: IInstruction = {
  programAddress: "PredictProgram11111111111111111111111111111" as Address,
}

const MOCK_ACCOUNTS = {
  signerUsdcAta: "AgentUsdcAta111111111111111111111111111111" as Address,
  escrowAccount: "EscrowAccount111111111111111111111111111111" as Address,
}

beforeEach(() => {
  vi.clearAllMocks()
  // Re-apply default happy-path behaviour after clearAllMocks
  mockGetLatestBlockhash.mockResolvedValue({
    value: {
      blockhash: "testblockhash1111111111111111111111111111111",
      lastValidBlockHeight: 1000n,
    },
  })
  mockGetLatestBlockhashRpc.mockImplementation(
    (_opts?: unknown) => ({ send: mockGetLatestBlockhash }),
  )
  mockSendAndConfirm.mockResolvedValue(undefined)
  mockSignTx.mockImplementation(async (msg: unknown) => msg)
  mockGetSig.mockReturnValue(
    "mockTxSig111111111111111111111111111111111111111111111111111",
  )
})

// ─── Tier 1: Stub behavior ────────────────────────────────────────────────────
//
//  All three methods return err(CHAIN_TX_FAILED) because the instruction
//  builders are stubs. Tests verify:
//    - Result type is err
//    - Error code is CHAIN_TX_FAILED
//    - Error message mentions the stub (so developers know what to fix)

describe("deposit (stub)", () => {
  it("returns err(CHAIN_TX_FAILED) with stub message", async () => {
    const client = makeClient()

    const result = await client.deposit(1_000_000n, MOCK_ACCOUNTS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("CHAIN_TX_FAILED")
      expect(result.error.message).toContain("deposit instruction")
    }
  })

  it("does not throw — always returns a Result", async () => {
    const client = makeClient()
    await expect(client.deposit(1_000_000n, MOCK_ACCOUNTS)).resolves.toBeDefined()
  })
})

describe("withdraw (stub)", () => {
  it("returns err(CHAIN_TX_FAILED) with stub message", async () => {
    const client = makeClient()

    const result = await client.withdraw(500_000n, MOCK_ACCOUNTS)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("CHAIN_TX_FAILED")
      expect(result.error.message).toContain("withdraw instruction")
    }
  })
})

describe("claimWinnings (stub)", () => {
  it("returns err(CHAIN_TX_FAILED) with stub message", async () => {
    const client = makeClient()

    const result = await client.claimWinnings("market-1", {
      ...MOCK_ACCOUNTS,
      outcomeTokenAccount:
        "AgentYesTokenAccount111111111111111111111111" as Address,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("CHAIN_TX_FAILED")
      expect(result.error.message).toContain("claimWinnings instruction")
    }
  })
})

// ─── Tier 2: _sendInstruction internals ──────────────────────────────────────
//
//  Bypasses the stubs by calling _sendInstruction directly (via `as any`).
//  Tests the RPC and sendAndConfirm error paths.

describe("_sendInstruction (internal)", () => {
  it("returns ok(txSig) on happy path", async () => {
    const client = makeClient()
    const txSig = "happyPathSig1111111111111111111111111111111111111111111111"
    mockGetSig.mockReturnValue(txSig)

    const result = await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBe(txSig)
  })

  it("returns err(CHAIN_RPC_ERROR) when blockhash fetch fails", async () => {
    const client = makeClient()
    mockGetLatestBlockhash.mockRejectedValueOnce(new Error("RPC timeout"))

    const result = await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("CHAIN_RPC_ERROR")
      expect(result.error.message).toContain("blockhash")
    }
  })

  it("returns err(CHAIN_RPC_ERROR) when RPC returns 429", async () => {
    const client = makeClient()
    mockGetLatestBlockhash.mockRejectedValueOnce(
      Object.assign(new Error("Too Many Requests"), { status: 429 }),
    )

    const result = await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe("CHAIN_RPC_ERROR")
  })

  it("returns err(CHAIN_TX_FAILED) when sendAndConfirm throws", async () => {
    const client = makeClient()
    mockSendAndConfirm.mockRejectedValueOnce(
      new Error("Transaction simulation failed: market not resolved"),
    )

    const result = await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("CHAIN_TX_FAILED")
      expect(result.error.message).toContain("Transaction failed")
    }
  })

  it("fetches a fresh blockhash for every call (no stale blockhash reuse)", async () => {
    const client = makeClient()

    await (client as any)._sendInstruction(MOCK_INSTRUCTION)
    await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(mockGetLatestBlockhash).toHaveBeenCalledTimes(2)
  })
})

// ─── Constructor ──────────────────────────────────────────────────────────────

describe("ChainClient constructor", () => {
  it("constructs without throwing", () => {
    expect(() => makeClient()).not.toThrow()
  })

  it("uses 'confirmed' commitment by default", async () => {
    const client = makeClient()

    await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(mockGetLatestBlockhashRpc).toHaveBeenCalledWith({
      commitment: "confirmed",
    })
  })

  it("uses custom commitment when specified", async () => {
    const client = new ChainClient({
      rpcUrl: "https://api.devnet.solana.com",
      rpcWsUrl: "wss://api.devnet.solana.com",
      programId: "PredictProgram11111111111111111111111111111" as Address,
      collateralMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as Address,
      signer: mockSigner,
      commitment: "finalized",
    })

    await (client as any)._sendInstruction(MOCK_INSTRUCTION)

    expect(mockGetLatestBlockhashRpc).toHaveBeenCalledWith({
      commitment: "finalized",
    })
  })
})
