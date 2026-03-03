import type { Position } from '../types.js'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RiskConfig {
  /** Max absolute net delta: |yesShares − noShares|. Default: Infinity (no limit). */
  maxDelta?: number
  /**
   * Max unrealised loss in USDC cents.
   * Blocks quoting when unrealisedPnl < −maxLoss. Default: Infinity (no limit).
   */
  maxLoss?: number
}

export interface RiskCheckResult {
  canQuote: boolean
  /** Human-readable reason when canQuote is false. */
  reason?: string
}

// ─── checkLimits ──────────────────────────────────────────────────────────────

/**
 * Check whether the current position is within risk limits.
 * Pure function — no side effects.
 *
 * Always returns { canQuote: true } when position is undefined (no fills yet).
 */
export function checkLimits(
  position: Position | undefined,
  config: RiskConfig,
): RiskCheckResult {
  if (!position) return { canQuote: true }

  const { maxDelta = Infinity, maxLoss = Infinity } = config

  const delta = Math.abs(position.yesShares - position.noShares)
  if (delta > maxDelta) {
    return {
      canQuote: false,
      reason: `Net delta ${delta} exceeds maxDelta ${maxDelta}`,
    }
  }

  if (position.unrealisedPnl < -maxLoss) {
    return {
      canQuote: false,
      reason: `Unrealised P&L ${position.unrealisedPnl} exceeds maxLoss ${maxLoss}`,
    }
  }

  return { canQuote: true }
}
