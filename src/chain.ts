/**
 * ChainClient — on-chain settlement layer.
 *
 * Handles deposit, withdrawal, and winnings claims against the predictions
 * market program on Solana using @solana/kit.
 *
 * Transaction flow per operation:
 *
 *   Agent
 *     │
 *     ├── deposit(amount)
 *     │     ├── 1. Fetch latest blockhash
 *     │     ├── 2. Build deposit instruction (program CPI: transfer USDC to escrow)
 *     │     ├── 3. Build transaction message
 *     │     ├── 4. Sign with agent keypair
 *     │     └── 5. Send + confirm → Result<TxSig>
 *     │
 *     ├── withdraw(amount)
 *     │     └── same flow, withdraw instruction
 *     │
 *     └── claimWinnings(marketId)
 *           └── same flow, claimWinnings instruction
 *                 (burns winning outcome tokens → receives USDC)
 *
 * NOTE: Instruction builders below are STUBS. Replace with Codama-generated
 * clients once the real Anchor IDL is available (see TODOS.md item #5).
 */

import {
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  signTransactionMessageWithSigners,
  sendAndConfirmTransactionFactory,
  getSignatureFromTransaction,
  pipe,
  address,
  type KeyPairSigner,
  type Address,
  type IInstruction,
  type Commitment,
} from '@solana/kit';
import { ok, err, type Result, type SdkError } from './types.js';

// ─── Config ───────────────────────────────────────────────────────────────────

export interface ChainClientConfig {
  /** Solana RPC HTTP URL, e.g. "https://api.devnet.solana.com" */
  rpcUrl: string;
  /** Solana RPC WebSocket URL, e.g. "wss://api.devnet.solana.com" */
  rpcWsUrl: string;
  /** On-chain predictions market program address. */
  programId: Address;
  /** USDC SPL token mint address. */
  collateralMint: Address;
  /** Agent keypair signer — fee payer and authority for all transactions. */
  signer: KeyPairSigner;
  /** Confirmation commitment level. Default: "confirmed" */
  commitment?: Commitment;
}

// ─── Mock program instruction interfaces ─────────────────────────────────────
//
// TODO: Replace these stub builders with Codama-generated instructions once the
//       real Anchor IDL is available. See TODOS.md item #5 and:
//       .claude/skills/solana-dev/idl-codegen.md
//
//   Steps:
//     1. Export the IDL:  anchor build && cp target/idl/predictions.json src/idl/
//     2. Generate:        npx @codama/cli generate --idl src/idl/predictions.json \
//                                                  --out src/generated/
//     3. Replace the stubs below with imports from src/generated/instructions/

interface DepositParams {
  programId: Address;
  signer: Address;
  /** Agent's USDC associated token account (source). */
  signerUsdcAta: Address;
  /** Program USDC escrow token account (destination). */
  escrowAccount: Address;
  collateralMint: Address;
  /** Amount in USDC base units (6 decimals). */
  amount: bigint;
}

interface WithdrawParams {
  programId: Address;
  signer: Address;
  signerUsdcAta: Address;
  escrowAccount: Address;
  collateralMint: Address;
  amount: bigint;
}

interface ClaimWinningsParams {
  programId: Address;
  signer: Address;
  /** Market PDA. */
  market: Address;
  signerUsdcAta: Address;
  escrowAccount: Address;
  /** Agent's winning outcome token account (to be burned). */
  outcomeTokenAccount: Address;
  collateralMint: Address;
}

/**
 * STUB — returns a placeholder IInstruction.
 * Replace with the Codama-generated `getDepositInstruction()`.
 */
function buildDepositInstruction(params: DepositParams): IInstruction {
  void params; // params will be used by the real implementation
  throw new Error(
    '[ChainClient] buildDepositInstruction is a stub. ' +
    'Replace with the Codama-generated instruction from the real Anchor IDL. ' +
    'See TODOS.md item #5.',
  );
}

/**
 * STUB — returns a placeholder IInstruction.
 * Replace with the Codama-generated `getWithdrawInstruction()`.
 */
function buildWithdrawInstruction(params: WithdrawParams): IInstruction {
  void params;
  throw new Error(
    '[ChainClient] buildWithdrawInstruction is a stub. ' +
    'Replace with the Codama-generated instruction from the real Anchor IDL. ' +
    'See TODOS.md item #5.',
  );
}

/**
 * STUB — returns a placeholder IInstruction.
 * Replace with the Codama-generated `getClaimWinningsInstruction()`.
 */
function buildClaimWinningsInstruction(params: ClaimWinningsParams): IInstruction {
  void params;
  throw new Error(
    '[ChainClient] buildClaimWinningsInstruction is a stub. ' +
    'Replace with the Codama-generated instruction from the real Anchor IDL. ' +
    'See TODOS.md item #5.',
  );
}

// ─── ChainClient ──────────────────────────────────────────────────────────────

export class ChainClient {
  private readonly cfg: Required<ChainClientConfig>;
  private readonly rpc: ReturnType<typeof createSolanaRpc>;
  private readonly sendAndConfirm: ReturnType<typeof sendAndConfirmTransactionFactory>;

  constructor(config: ChainClientConfig) {
    this.cfg = { commitment: 'confirmed', ...config };
    this.rpc = createSolanaRpc(config.rpcUrl);
    const rpcSubscriptions = createSolanaRpcSubscriptions(config.rpcWsUrl);
    this.sendAndConfirm = sendAndConfirmTransactionFactory({
      rpc: this.rpc,
      rpcSubscriptions,
    });
  }

  // ── Shared transaction helper ─────────────────────────────────────────────

  /**
   * Fetches a fresh blockhash, builds a v0 transaction message with the given
   * instruction, signs it with the agent keypair, sends, and confirms.
   *
   * Returns the base58 transaction signature on success.
   */
  private async _sendInstruction(
    instruction: IInstruction,
  ): Promise<Result<string, SdkError>> {
    // 1. Fetch latest blockhash.
    // Parameters<...>[0] gives us exactly the BlockhashLifetimeConstraint type
    // that setTransactionMessageLifetimeUsingBlockhash expects.
    let latestBlockhash!: Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0];
    try {
      const response = await this.rpc
        .getLatestBlockhash({ commitment: this.cfg.commitment })
        .send();
      latestBlockhash = response.value;
    } catch (cause) {
      return err({ code: 'CHAIN_RPC_ERROR', message: 'Failed to fetch latest blockhash', cause });
    }

    // 2. Build, sign, send, and confirm.
    try {
      const signedTx = await pipe(
        createTransactionMessage({ version: 0 }),
        (msg) => setTransactionMessageFeePayerSigner(this.cfg.signer, msg),
        (msg) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, msg),
        (msg) => appendTransactionMessageInstruction(instruction, msg),
        (msg) => signTransactionMessageWithSigners(msg),
      );

      await this.sendAndConfirm(signedTx, {
        commitment: this.cfg.commitment,
        skipPreflight: false,
      });

      return ok(getSignatureFromTransaction(signedTx));
    } catch (cause) {
      return err({ code: 'CHAIN_TX_FAILED', message: 'Transaction failed', cause });
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Deposit USDC collateral into the predictions program escrow.
   *
   * @param amount   Amount in USDC base units (1 USDC = 1_000_000).
   * @param accounts Program accounts required for the deposit instruction.
   *
   * @returns Transaction signature on success.
   *
   * Risk note: This transfers tokens from the agent's ATA to the program escrow.
   * Ensure `accounts.signerUsdcAta` has sufficient balance before calling.
   */
  async deposit(
    amount: bigint,
    accounts: Pick<DepositParams, 'signerUsdcAta' | 'escrowAccount'>,
  ): Promise<Result<string, SdkError>> {
    if (amount <= 0n) {
      return err({ code: 'UNKNOWN', message: 'deposit amount must be greater than 0' });
    }
    let instruction: IInstruction;
    try {
      instruction = buildDepositInstruction({
        programId: this.cfg.programId,
        signer: this.cfg.signer.address,
        collateralMint: this.cfg.collateralMint,
        amount,
        ...accounts,
      });
    } catch (cause) {
      return err({ code: 'CHAIN_TX_FAILED', message: 'Failed to build deposit instruction', cause });
    }
    return this._sendInstruction(instruction);
  }

  /**
   * Withdraw USDC collateral from the predictions program escrow.
   *
   * @param amount   Amount in USDC base units (1 USDC = 1_000_000).
   * @param accounts Program accounts required for the withdraw instruction.
   *
   * @returns Transaction signature on success.
   */
  async withdraw(
    amount: bigint,
    accounts: Pick<WithdrawParams, 'signerUsdcAta' | 'escrowAccount'>,
  ): Promise<Result<string, SdkError>> {
    if (amount <= 0n) {
      return err({ code: 'UNKNOWN', message: 'withdraw amount must be greater than 0' });
    }
    let instruction: IInstruction;
    try {
      instruction = buildWithdrawInstruction({
        programId: this.cfg.programId,
        signer: this.cfg.signer.address,
        collateralMint: this.cfg.collateralMint,
        amount,
        ...accounts,
      });
    } catch (cause) {
      return err({ code: 'CHAIN_TX_FAILED', message: 'Failed to build withdraw instruction', cause });
    }
    return this._sendInstruction(instruction);
  }

  /**
   * Claim USDC winnings for a resolved market by burning winning outcome tokens.
   *
   * @param marketId The market PDA address (from Market.programAddress).
   * @param accounts Program accounts required for the claimWinnings instruction.
   *
   * @returns Transaction signature on success.
   *
   * Risk note: The market must be resolved before calling. Calling on an
   * unresolved market will result in a program error returned as SdkError
   * with code CHAIN_TX_FAILED.
   */
  async claimWinnings(
    marketId: string,
    accounts: Pick<ClaimWinningsParams, 'signerUsdcAta' | 'escrowAccount' | 'outcomeTokenAccount'>,
  ): Promise<Result<string, SdkError>> {
    let instruction: IInstruction;
    try {
      instruction = buildClaimWinningsInstruction({
        programId: this.cfg.programId,
        signer: this.cfg.signer.address,
        market: address(marketId),
        collateralMint: this.cfg.collateralMint,
        ...accounts,
      });
    } catch (cause) {
      return err({ code: 'CHAIN_TX_FAILED', message: 'Failed to build claimWinnings instruction', cause });
    }
    return this._sendInstruction(instruction);
  }
}
