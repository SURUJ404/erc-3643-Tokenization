/**
 * Shared finality and canonical-chain helpers.
 *
 * The confirmation convention matches the B1 issuance submitter: the block that
 * includes an event counts as confirmation one. An event at block B is final when
 * `head - B + 1 >= confirmationDepth`.
 *
 * Keeping this in one module prevents the B1 submitter and B2 reconciliation from
 * drifting into two different definitions of finality.
 */

export function confirmationsFor(headBlock: number, blockNumber: number): number {
  assertNonNegativeSafeInteger(headBlock, "headBlock");
  assertNonNegativeSafeInteger(blockNumber, "blockNumber");
  return headBlock >= blockNumber ? headBlock - blockNumber + 1 : 0;
}

export function isFinalized(
  headBlock: number,
  blockNumber: number,
  confirmationDepth: number,
): boolean {
  if (!Number.isSafeInteger(confirmationDepth) || confirmationDepth < 1) {
    throw new RangeError("confirmationDepth must be a positive safe integer");
  }
  return confirmationsFor(headBlock, blockNumber) >= confirmationDepth;
}

export function hashEquals(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function addressEquals(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function assertNonNegativeSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}
