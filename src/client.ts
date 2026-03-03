/**
 * PredictionsClient — root SDK entry point.
 *
 * Composes ClobClient (off-chain CLOB) and ChainClient (on-chain settlement)
 * behind a single constructor so agents only need one import.
 *
 *   ┌─────────────────────────────────────────────┐
 *   │             PredictionsClient               │
 *   │                                             │
 *   │   .clob  ──►  ClobClient                    │
 *   │                 REST: place/cancel/amend    │
 *   │                 WS:   book snapshots/fills  │
 *   │                                             │
 *   │   .chain ──►  ChainClient                   │
 *   │                 deposit / withdraw          │
 *   │                 claimWinnings               │
 *   └─────────────────────────────────────────────┘
 *
 * Usage:
 *
 *   import { PredictionsClient } from 'solana-predictions-sdk';
 *
 *   const client = new PredictionsClient({
 *     clob: { baseUrl: '...', wsUrl: '...' },
 *     chain: { rpcUrl: '...', rpcWsUrl: '...', programId: '...', collateralMint: '...' },
 *     signer,   // KeyPairSigner — shared by both CLOB and chain layers
 *   });
 *
 *   // Place a limit order
 *   const result = await client.clob.placeOrder({ ... });
 *
 *   // Subscribe to live order book
 *   client.clob.subscribeMarket(marketId, {
 *     onBook: (book) => { ... },
 *     onFill: (fill) => { ... },
 *   });
 *
 *   // Deposit collateral
 *   const result = await client.chain.deposit(1_000_000n, { ... });
 *
 *   // Tear down
 *   client.disconnect();
 */

import type { KeyPairSigner } from '@solana/kit';
import { ClobClient, type ClobClientConfig } from './clob.js';
import { ChainClient, type ChainClientConfig } from './chain.js';

// ─── Config ───────────────────────────────────────────────────────────────────

export interface PredictionsClientConfig {
  /** CLOB-specific connection settings. */
  clob: Pick<ClobClientConfig, 'baseUrl' | 'wsUrl' | 'reconnect'>;
  /** Chain-specific connection settings. */
  chain: Pick<ChainClientConfig, 'rpcUrl' | 'rpcWsUrl' | 'programId' | 'collateralMint' | 'commitment'>;
  /**
   * Solana keypair signer shared by both layers.
   * Used for CLOB request authentication and on-chain transaction signing.
   */
  signer: KeyPairSigner;
}

// ─── PredictionsClient ────────────────────────────────────────────────────────

export class PredictionsClient {
  /** Off-chain CLOB: order placement, cancellation, and live order book. */
  readonly clob: ClobClient;
  /** On-chain settlement: deposit, withdraw, and claim winnings. */
  readonly chain: ChainClient;

  constructor(config: PredictionsClientConfig) {
    this.clob = new ClobClient({
      ...config.clob,
      signer: config.signer,
    });

    this.chain = new ChainClient({
      ...config.chain,
      signer: config.signer,
    });
  }

  /**
   * Close the WebSocket connection and cancel all pending reconnects.
   * Call this when the agent is shutting down.
   */
  disconnect(): void {
    this.clob.disconnect();
  }
}
