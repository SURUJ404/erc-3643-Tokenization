import { isAddress, type Address } from "viem";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface SplitHolder {
  holder: Address;
  balance: bigint;
}

export interface SplitEntitlement {
  holder: Address;
  oldBalance: bigint;
  /** Post-split total holding (`floor(oldBalance * numerator / denominator)`). */
  mintedTokens: bigint;
  /** Same value as `mintedTokens`, named for the post-split balance. */
  newBalance: bigint;
  /**
   * Net tokens to mint for this holder: `newBalance - oldBalance`.
   * Forward splits are positive; reverse splits are negative (a burn).
   */
  tokensToMint: bigint;
  fractionalNumerator: bigint;
  numerator: bigint;
  denominator: bigint;
  fractionalEntitlement: string;
}

export interface SplitPlan {
  numerator: bigint;
  denominator: bigint;
  oldSupply: bigint;
  /** Post-split supply after floor rounding. */
  totalMintedTokens: bigint;
  /** Sum of per-holder `tokensToMint` (the net increase in supply). */
  totalTokensToMint: bigint;
  totalFractionalNumerator: bigint;
  totalFractionalEntitlement: string;
  entitlements: SplitEntitlement[];
}

/**
 * Plans a whole-unit stock split.
 *
 * The token in this exercise has zero decimals, so every balance is already a whole
 * share count. For each holder the exact entitlement is:
 *
 *   oldBalance * numerator / denominator
 *
 * `newBalance` (kept as `mintedTokens` for compatibility) is the floor of that
 * entitlement. `tokensToMint` is the additional amount the issuer must mint:
 *
 *   tokensToMint = newBalance - oldBalance
 *
 * so `tokensToMint` describes the mint call, while `newBalance` describes the
 * resulting holding. `fractionalNumerator` is the remainder over `denominator`.
 * Rounding is always down: a holder can never receive more than their exact
 * entitlement. The fractional remainder is reported, not minted.
 *
 * Conservation invariants:
 *
 *   sum(newBalance * denominator + fractionalNumerator) === oldSupply * numerator
 *   sum(tokensToMint) === totalTokensToMint
 *   newBalance === oldBalance + tokensToMint
 *
 * Every quantity is bigint. No JavaScript Number or floating point is used.
 */
export function planSplit(
  holders: readonly SplitHolder[],
  numerator: bigint,
  denominator: bigint,
): SplitPlan {
  if (!Array.isArray(holders)) {
    throw new TypeError("holders must be an array");
  }
  if (typeof numerator !== "bigint" || numerator <= 0n) {
    throw new RangeError("numerator must be a positive bigint");
  }
  if (typeof denominator !== "bigint" || denominator <= 0n) {
    throw new RangeError("denominator must be a positive bigint");
  }

  const seen = new Set<string>();
  let oldSupply = 0n;
  let totalMintedTokens = 0n;
  let totalTokensToMint = 0n;
  let totalFractionalNumerator = 0n;
  const entitlements: SplitEntitlement[] = [];

  for (const holder of holders) {
    if (holder === null || typeof holder !== "object") {
      throw new TypeError("each holder entry must be an object");
    }
    if (
      typeof holder.holder !== "string" ||
      !isAddress(holder.holder) ||
      holder.holder.toLowerCase() === ZERO_ADDRESS
    ) {
      throw new TypeError(`invalid holder address: ${String(holder.holder)}`);
    }
    if (typeof holder.balance !== "bigint") {
      throw new TypeError("holder balance must be a bigint");
    }
    if (holder.balance < 0n) {
      throw new RangeError("holder balance cannot be negative");
    }

    const normalized = holder.holder.toLowerCase() as Address;
    if (seen.has(normalized)) {
      throw new Error(`duplicate holder: ${holder.holder}`);
    }
    seen.add(normalized);

    const scaled = holder.balance * numerator;
    const mintedTokens = scaled / denominator;
    const tokensToMint = mintedTokens - holder.balance;
    const fractionalNumerator = scaled % denominator;

    // Defense in depth: floor rounding must never allocate more than the exact
    // entitlement. This is implied by integer division but asserted explicitly.
    if (mintedTokens * denominator > scaled) {
      throw new Error("split over-allocation invariant failed");
    }

    oldSupply += holder.balance;
    totalMintedTokens += mintedTokens;
    totalTokensToMint += tokensToMint;
    totalFractionalNumerator += fractionalNumerator;
    entitlements.push({
      holder: normalized,
      oldBalance: holder.balance,
      mintedTokens,
      newBalance: mintedTokens,
      tokensToMint,
      fractionalNumerator,
      numerator,
      denominator,
      fractionalEntitlement: `${fractionalNumerator}/${denominator}`,
    });
  }

  const exactScaledSupply = oldSupply * numerator;
  const allocatedScaledSupply = totalMintedTokens * denominator + totalFractionalNumerator;
  if (allocatedScaledSupply !== exactScaledSupply) {
    throw new Error("split conservation invariant failed");
  }

  return {
    numerator,
    denominator,
    oldSupply,
    totalMintedTokens,
    totalTokensToMint,
    totalFractionalNumerator,
    totalFractionalEntitlement: `${totalFractionalNumerator}/${denominator}`,
    entitlements,
  };
}
