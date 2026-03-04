// ─── Result type ─────────────────────────────────────────────────────────────
//
//  All async SDK methods return Result<T, SdkError> — never throw.
//  Pattern-match with:
//
//    if (result.ok) {
//      use(result.value);
//    } else {
//      handle(result.error);
//    }
//
export type Result<T, E = SdkError> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

// ─── Errors ───────────────────────────────────────────────────────────────────

export type SdkErrorCode =
  | "CLOB_REQUEST_FAILED"
  | "CHAIN_TX_FAILED"
  | "CHAIN_RPC_ERROR"
  | "UNKNOWN";

export interface SdkError {
  code: SdkErrorCode;
  message: string;
  cause?: unknown;
}

// ─── Market ───────────────────────────────────────────────────────────────────

/** Binary YES/NO predictions market. */
export interface Market {
  id: string;
  question: string;
  /** Unix timestamp (seconds) */
  expiresAt: number;
  /** On-chain program address for this market */
  programAddress: string;
  /** SPL token mints for YES and NO outcome shares */
  yesMint: string;
  noMint: string;
  /** USDC collateral token mint */
  collateralMint: string;
  resolved: boolean;
  winningOutcome: Side | null;
}

// ─── Orders ───────────────────────────────────────────────────────────────────

/** Which outcome the order is for. */
export type Side = "YES" | "NO";

/** Whether the order is a bid (buy) or ask (sell). */
export type OrderType = "BID" | "ASK";

export type OrderStatus =
  | "OPEN"
  | "PARTIALLY_FILLED"
  | "FILLED"
  | "CANCELLED"
  | "EXPIRED";

export interface Order {
  id: string;
  marketId: string;
  side: Side;
  type: OrderType;
  /** Price in USDC cents (0–100), representing probability × 100. */
  price: number;
  /** Total size in outcome shares (base units). */
  size: number;
  /** Remaining unfilled size. */
  remainingSize: number;
  status: OrderStatus;
  /** Unix timestamp (ms) */
  createdAt: number;
}

export interface PlaceOrderParams {
  marketId: string;
  side: Side;
  type: OrderType;
  /** Price in USDC cents (0–100). */
  price: number;
  /** Size in outcome shares (base units). */
  size: number;
}

// ─── Fills ────────────────────────────────────────────────────────────────────

export interface Fill {
  id: string;
  orderId: string;
  marketId: string;
  side: Side;
  type: OrderType;
  /** Execution price in USDC cents. */
  price: number;
  /** Filled size in outcome shares. */
  size: number;
  /** Unix timestamp (ms) */
  filledAt: number;
}

// ─── Order book ───────────────────────────────────────────────────────────────
//
//  OrderBook is the full state for one market, rebuilt from WS diffs.
//  Bids and asks are sorted by price (bids descending, asks ascending).
//
//    BID side (buyers)        ASK side (sellers)
//    price  size              price  size
//    -----  ----              -----  ----
//    55     200   ← best bid  56     150  ← best ask
//    54     500               58     300
//    52     1000              60     800
//
export interface PriceLevel {
  /** Price in USDC cents (0–100). */
  price: number;
  /** Aggregate size at this price level. */
  size: number;
}

export interface OrderBookSide {
  /** YES outcome book. */
  yes: PriceLevel[];
  /** NO outcome book. */
  no: PriceLevel[];
}

export interface OrderBook {
  marketId: string;
  /** Monotonically increasing sequence number. Used to detect gaps. */
  seq: number;
  /** Sorted descending by price. */
  bids: OrderBookSide;
  /** Sorted ascending by price. */
  asks: OrderBookSide;
  /** Unix timestamp (ms) of last update. */
  updatedAt: number;
}

// ─── Positions ────────────────────────────────────────────────────────────────

export interface Position {
  marketId: string;
  /** Net YES shares held (positive = long, negative = short). */
  yesShares: number;
  /** Net NO shares held (positive = long, negative = short). */
  noShares: number;
  /** Unrealised P&L in USDC cents. */
  unrealisedPnl: number;
}

// ─── WS diff messages (internal — not exported as public API) ─────────────────

export interface OrderBookDiff {
  marketId: string;
  seq: number;
  /** Previous seq this diff applies on top of. Used to detect gaps. */
  prevSeq: number;
  bids: { yes: PriceLevel[]; no: PriceLevel[] };
  asks: { yes: PriceLevel[]; no: PriceLevel[] };
}

export interface OrderBookSnapshot {
  marketId: string;
  seq: number;
  bids: OrderBookSide;
  asks: OrderBookSide;
}

// ─── Agent actions ────────────────────────────────────────────────────────────
//
//  Structured audit record emitted by AgentClient on every significant action.
//  Wire `onAction` in QuoteStrategy to a persistent log for incident replay.
//
export type AgentAction =
  | { type: 'ORDER_PLACED';    marketId: string; side: OrderType; orderId: string; price: number; size: number }
  | { type: 'ORDER_CANCELLED'; marketId: string; side: OrderType; orderId: string }
  | { type: 'STARTUP_CANCEL';  marketId: string; orderId: string }
  | { type: 'QUOTE_SKIPPED';   marketId: string; reason: string }
