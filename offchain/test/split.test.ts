import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, type Address } from "viem";
import { planSplit, type SplitHolder } from "../src/split.js";

const ALICE = "0x0000000000000000000000000000000000000001" as Address;
const BOB = "0x0000000000000000000000000000000000000002" as Address;
const CAROL = "0x0000000000000000000000000000000000000003" as Address;
const DAVE = "0x0000000000000000000000000000000000000004" as Address;

function holders(...entries: Array<[Address, bigint]>): SplitHolder[] {
  return entries.map(([holder, balance]) => ({ holder, balance }));
}

test("3-for-2 split mints whole shares and reports the fractional remainder", () => {
  const plan = planSplit(holders([ALICE, 2n], [BOB, 4n], [CAROL, 1n]), 3n, 2n);

  assert.equal(plan.oldSupply, 7n);
  assert.equal(plan.totalMintedTokens, 10n);
  assert.equal(plan.totalFractionalNumerator, 1n);
  assert.equal(plan.totalFractionalEntitlement, "1/2");
  assert.deepEqual(
    plan.entitlements.map((entry) => [
      entry.holder,
      entry.oldBalance,
      entry.mintedTokens,
      entry.fractionalNumerator,
      entry.fractionalEntitlement,
    ]),
    [
      [ALICE, 2n, 3n, 0n, "0/2"],
      [BOB, 4n, 6n, 0n, "0/2"],
      [CAROL, 1n, 1n, 1n, "1/2"],
    ],
  );
  assert.equal(plan.totalMintedTokens * 2n + plan.totalFractionalNumerator, 7n * 3n);
});

test("the plan reports the tokens to mint as well as the post-split balance", () => {
  const plan = planSplit(holders([ALICE, 2n], [BOB, 4n], [CAROL, 1n]), 3n, 2n);

  assert.deepEqual(
    plan.entitlements.map((entry) => [
      entry.oldBalance,
      entry.tokensToMint,
      entry.newBalance,
      entry.mintedTokens,
    ]),
    [
      [2n, 1n, 3n, 3n],
      [4n, 2n, 6n, 6n],
      [1n, 0n, 1n, 1n],
    ],
  );
  assert.equal(plan.totalTokensToMint, 3n);
  assert.equal(plan.totalMintedTokens, 10n);
  assert.equal(plan.totalTokensToMint, plan.totalMintedTokens - plan.oldSupply);

  let delta = 0n;
  let newSupply = 0n;
  let scaledSupply = 0n;
  for (const entry of plan.entitlements) {
    assert.equal(entry.newBalance, entry.oldBalance + entry.tokensToMint);
    delta += entry.tokensToMint;
    newSupply += entry.newBalance;
    scaledSupply += entry.newBalance * plan.denominator + entry.fractionalNumerator;
  }
  assert.equal(delta, plan.totalTokensToMint);
  assert.equal(newSupply, plan.oldSupply + plan.totalTokensToMint);
  assert.equal(scaledSupply, plan.oldSupply * plan.numerator);
});

test("a reverse split reports a negative token delta", () => {
  const plan = planSplit(holders([ALICE, 1n], [BOB, 3n]), 2n, 3n);
  assert.deepEqual(
    plan.entitlements.map((entry) => entry.tokensToMint),
    [-1n, -1n],
  );
  assert.equal(plan.totalTokensToMint, plan.totalMintedTokens - plan.oldSupply);
});

test("rounding is always down for a single share in a 3-for-2 split", () => {
  const plan = planSplit(holders([ALICE, 1n]), 3n, 2n);
  assert.equal(plan.entitlements[0]!.mintedTokens, 1n);
  assert.equal(plan.entitlements[0]!.fractionalNumerator, 1n);
  assert.equal(plan.entitlements[0]!.fractionalEntitlement, "1/2");
});

test("a reverse 2-for-3 split floors holdings and preserves the remainder", () => {
  const plan = planSplit(holders([ALICE, 1n], [BOB, 3n], [CAROL, 4n]), 2n, 3n);
  assert.deepEqual(
    plan.entitlements.map((entry) => [entry.mintedTokens, entry.fractionalNumerator]),
    [
      [0n, 2n],
      [2n, 0n],
      [2n, 2n],
    ],
  );
  assert.equal(plan.totalMintedTokens * 3n + plan.totalFractionalNumerator, 8n * 2n);
});

test("an empty holder list produces a zero plan without throwing", () => {
  const plan = planSplit([], 3n, 2n);
  assert.equal(plan.oldSupply, 0n);
  assert.equal(plan.totalMintedTokens, 0n);
  assert.equal(plan.totalFractionalNumerator, 0n);
  assert.equal(plan.totalFractionalEntitlement, "0/2");
  assert.deepEqual(plan.entitlements, []);
});

test("a zero balance receives zero minted tokens and zero fractional entitlement", () => {
  const plan = planSplit(holders([ALICE, 0n], [BOB, 2n]), 3n, 2n);
  assert.equal(plan.entitlements[0]!.mintedTokens, 0n);
  assert.equal(plan.entitlements[0]!.fractionalNumerator, 0n);
  assert.equal(plan.totalMintedTokens, 3n);
});

test("a 1-for-1 split returns the same balances exactly", () => {
  const plan = planSplit(holders([ALICE, 0n], [BOB, 1n], [CAROL, 5n]), 1n, 1n);
  assert.deepEqual(
    plan.entitlements.map((entry) => entry.mintedTokens),
    [0n, 1n, 5n],
  );
  assert.equal(plan.totalFractionalNumerator, 0n);
});

test("bigint arithmetic handles balances far beyond Number.MAX_SAFE_INTEGER", () => {
  const huge = (1n << 200n) + 123n;
  const plan = planSplit(holders([ALICE, huge]), 3n, 2n);
  assert.equal(plan.entitlements[0]!.mintedTokens, (huge * 3n) / 2n);
  assert.equal(plan.entitlements[0]!.fractionalNumerator, (huge * 3n) % 2n);
  assert.equal(
    plan.totalMintedTokens * 2n + plan.totalFractionalNumerator,
    huge * 3n,
  );
});

test("the conservation invariant holds across several split ratios", () => {
  const list = holders(
    [ALICE, 1n],
    [BOB, 2n],
    [CAROL, 3n],
    [DAVE, 999_999_999_999_999_999_999n],
  );
  for (const [numerator, denominator] of [
    [3n, 2n],
    [1n, 1n],
    [2n, 3n],
    [7n, 5n],
    [1_000_000n, 3n],
  ] as const) {
    const plan = planSplit(list, numerator, denominator);
    assert.equal(
      plan.totalMintedTokens * denominator + plan.totalFractionalNumerator,
      plan.oldSupply * numerator,
      `${numerator}/${denominator} conservation`,
    );
    for (const entry of plan.entitlements) {
      assert.equal(
        entry.mintedTokens * denominator + entry.fractionalNumerator,
        entry.oldBalance * numerator,
      );
      assert.ok(
        entry.mintedTokens * denominator <= entry.oldBalance * numerator,
        "no holder may receive more than their exact entitlement",
      );
      assert.ok(entry.fractionalNumerator < denominator);
    }
  }
});

test("the plan records the numerator and denominator on every entitlement", () => {
  const plan = planSplit(holders([ALICE, 5n]), 7n, 4n);
  const entry = plan.entitlements[0]!;
  assert.equal(plan.numerator, 7n);
  assert.equal(plan.denominator, 4n);
  assert.equal(entry.numerator, 7n);
  assert.equal(entry.denominator, 4n);
  assert.equal(entry.mintedTokens, 8n);
  assert.equal(entry.fractionalNumerator, 3n);
});

test("duplicate holders are rejected case-insensitively", () => {
  assert.throws(
    () =>
      planSplit(
        holders([ALICE, 1n], [ALICE.toUpperCase().replace("0X", "0x") as Address, 2n]),
        3n,
        2n,
      ),
    /duplicate holder/,
  );
});

test("an invalid holder address is rejected", () => {
  assert.throws(
    () => planSplit([{ holder: "0x123" as Address, balance: 1n }], 3n, 2n),
    /invalid holder address/,
  );
});

test("a negative holder balance is rejected", () => {
  assert.throws(
    () => planSplit(holders([ALICE, -1n]), 3n, 2n),
    /cannot be negative/,
  );
});

test("non-bigint balances and ratios are rejected instead of being coerced", () => {
  assert.throws(
    () =>
      planSplit(
        [{ holder: ALICE, balance: 1 as unknown as bigint }],
        3n,
        2n,
      ),
    /balance must be a bigint/,
  );
  assert.throws(
    () => planSplit([], 3 as unknown as bigint, 2n),
    /numerator must be a positive bigint/,
  );
  assert.throws(
    () => planSplit([], 3n, 2 as unknown as bigint),
    /denominator must be a positive bigint/,
  );
});

test("zero and negative split ratios are rejected", () => {
  assert.throws(() => planSplit([], 0n, 2n), /numerator must be a positive bigint/);
  assert.throws(() => planSplit([], -3n, 2n), /numerator must be a positive bigint/);
  assert.throws(() => planSplit([], 3n, 0n), /denominator must be a positive bigint/);
  assert.throws(() => planSplit([], 3n, -2n), /denominator must be a positive bigint/);
});

test("holders are normalized to lowercase addresses in the plan", () => {
  const checksummed = getAddress(ALICE);
  const plan = planSplit([{ holder: checksummed, balance: 2n }], 3n, 2n);
  assert.equal(plan.entitlements[0]!.holder, ALICE);
});

test("a non-array holder list is rejected", () => {
  assert.throws(
    () => planSplit(null as unknown as SplitHolder[], 3n, 2n),
    /holders must be an array/,
  );
});
