// Public API surface for solana-predictions-sdk.
// Import everything you need from this single entry point:
//
//   import { PredictionsClient, type Market, type Order } from 'solana-predictions-sdk';

// Root client
export { PredictionsClient, type PredictionsClientConfig } from './client.js';

// Sub-clients (for direct use if needed)
export { ClobClient, type ClobClientConfig, type MarketSubscription } from './clob.js';
export { ChainClient, type ChainClientConfig } from './chain.js';

// All shared types
export {
  // Result helpers
  ok,
  err,
  type Result,
  // Errors
  type SdkError,
  type SdkErrorCode,
  // Market
  type Market,
  // Orders
  type Side,
  type OrderType,
  type OrderStatus,
  type Order,
  type PlaceOrderParams,
  // Fills
  type Fill,
  // Order book
  type PriceLevel,
  type OrderBookSide,
  type OrderBook,
  // Positions
  type Position,
} from './types.js';
