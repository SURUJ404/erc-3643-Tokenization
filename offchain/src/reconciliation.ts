import { createHash } from "node:crypto";
import { isAddress, type Address, type Hash } from "viem";
import {
  PartBDatabase,
  type ReconciliationEventRecord,
} from "./database.js";
import { confirmationsFor, hashEquals, isFinalized } from "./finality.js";
import type {
  AuthorizationRecord,
  AuthorizationStatus,
  IssuanceRecord,
} from "./partb-types.js";
import { canonicalJson } from "./serialization.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const UINT256_MAX = (1n << 256n) - 1n;
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

export type ReconciliationEventKind =
  | "transfer"
  | "issuance"
  | "tokens-frozen"
  | "tokens-unfrozen"
  | "address-frozen"
  | "authorization-consumed"
  | "authorization-revoked"
  | "agent-operation-started"
  | "agent-operation-ended";

const EVENT_KINDS: readonly ReconciliationEventKind[] = [
  "transfer",
  "issuance",
  "tokens-frozen",
  "tokens-unfrozen",
  "address-frozen",
  "authorization-consumed",
  "authorization-revoked",
  "agent-operation-started",
  "agent-operation-ended",
];

export interface ReconciliationEvent {
  kind: ReconciliationEventKind;
  blockNumber: number;
  blockHash: Hash;
  transactionHash: Hash;
  logIndex: number;
  token: Address;
  from?: Address;
  to?: Address;
  holder?: Address;
  amount?: bigint;
  issuanceId?: Hash;
  authorizationId?: Hash;
  /** Set by the caller when the event is known to belong to an agent operation. */
  agentOperation?: boolean;
  /** Used by AddressFrozen. */
  isFrozen?: boolean;
  /** The account that performed an agent operation (AddressFrozen.owner). */
  owner?: Address;
  /** Block timestamp, preferred over the batch timestamp for expiry checks. */
  blockTimestamp?: bigint;
}

export interface BalanceSnapshot {
  holder: Address;
  balance: bigint;
  frozenAmount: bigint;
  addressFrozen?: boolean;
  blockNumber?: number;
  blockHash?: Hash;
  transactionHash?: Hash;
}

export interface ReconciliationBatch {
  currentHeadBlock: number;
  /**
   * Chain time used for expiry checks when an event has no blockTimestamp.
   * Authorization-backed transfers are rejected with a discrepancy when neither
   * this value nor the event's blockTimestamp is supplied; expiry is never skipped.
   */
  currentTimestamp?: bigint;
  canonicalBlockHashes: Record<string, Hash>;
  events: readonly ReconciliationEvent[];
  balances?: readonly BalanceSnapshot[];
  /** Optional inclusive scan range used for missing-issuance detection. */
  fromBlock?: number;
  toBlock?: number;
}

export type Discrepancy =
  | {
      type: "unauthorized-transfer";
      event: ReconciliationEvent;
      reason: string;
      authorizationId?: Hash;
    }
  | {
      type: "duplicate-issuance";
      event: ReconciliationEvent;
      issuanceId: Hash;
      reason: string;
    }
  | {
      type: "conflicting-issuance";
      event: ReconciliationEvent;
      issuanceId: Hash;
      reason: string;
    }
  | { type: "unexpected-issuance"; event: ReconciliationEvent; issuanceId: Hash }
  | {
      type: "missing-expected-issuance";
      issuanceId: Hash;
      blockNumber: number | null;
      transactionHash: Hash | null;
    }
  | {
      type: "balance-mismatch";
      holder: Address;
      expected: bigint;
      observed: bigint;
      blockNumber: number | null;
      blockHash: Hash | null;
      transactionHash: Hash | null;
    }
  | {
      type: "frozen-balance-mismatch";
      holder: Address;
      expected: bigint;
      observed: bigint;
      blockNumber: number | null;
    }
  | {
      type: "frozen-balance-invalid";
      holder: Address;
      balance: bigint;
      frozenAmount: bigint;
      reason: string;
    }
  | {
      type: "address-frozen-mismatch";
      holder: Address;
      expected: boolean;
      observed: boolean;
    }
  | { type: "negative-balance"; holder: Address; balance: bigint; eventKey: string }
  | { type: "non-canonical-event"; event: ReconciliationEvent }
  | {
      type: "non-canonical-balance-snapshot";
      snapshot: BalanceSnapshot;
      reason: string;
    }
  | {
      type: "reorg-detected";
      blockNumber: number;
      previousBlockHash: Hash;
      newBlockHash: Hash;
      revertedEvents: string[];
    }
  | {
      type: "event-identity-conflict";
      eventKey: string;
      existingBlockHash: Hash;
      eventBlockHash: Hash;
    }
  | {
      type: "authorization-mismatch";
      event: ReconciliationEvent;
      reason: string;
      authorizationId: Hash;
    };

export interface ReconciliationState {
  currentHeadBlock: number;
  balances: Array<{
    holder: Address;
    balance: bigint;
    frozenAmount: bigint;
    addressFrozen: boolean;
  }>;
  authorizations: Array<{
    id: Hash;
    token: Address;
    from: Address;
    to: Address;
    amount: bigint;
    expiry: bigint;
    epoch: bigint;
    status: AuthorizationStatus;
  }>;
  issuances: Array<{
    issuanceId: Hash;
    token: Address;
    to: Address;
    amount: bigint;
    status: IssuanceRecord["status"];
    transactionHash: Hash | null;
    blockNumber: number | null;
  }>;
  canonicalBlockHashes: Record<string, Hash>;
}

export interface ReconciliationResult {
  runId: string;
  /** Backend state after the batch has been applied, including reorg reversals. */
  state: ReconciliationState;
  appliedEvents: string[];
  skippedEvents: string[];
  pendingEvents: string[];
  finalizedEvents: string[];
  revertedEvents: string[];
  nonCanonicalEvents: string[];
  discrepancies: Discrepancy[];
}

interface BalanceDelta {
  holder: Address;
  delta: bigint;
}

interface FrozenDelta {
  holder: Address;
  delta: bigint;
}

interface IssuanceSnapshot {
  status: IssuanceRecord["status"];
  transactionHash: Hash | null;
  blockNumber: number | null;
  errorCode: string | null;
}

interface ReconciliationEffect {
  version: 1;
  kind: ReconciliationEventKind;
  balanceDeltas: BalanceDelta[];
  frozenDeltas: FrozenDelta[];
  addressFrozen?: {
    holder: Address;
    previous: boolean;
    next: boolean;
  };
  authorization?: {
    id: Hash;
    previousStatus: AuthorizationStatus;
    nextStatus: AuthorizationStatus;
  };
  issuance?: {
    id: Hash;
    previous: IssuanceSnapshot;
  };
  clearedObservations: Address[];
}

/**
 * Event identity is exactly `(blockNumber, transactionHash, logIndex)`.
 * A block hash is chain metadata, not part of identity: the same transaction can be
 * re-included after a reorg and must then be treated as a replacement, not a second
 * independent event.
 */
export function eventKey(
  event: Pick<ReconciliationEvent, "blockNumber" | "transactionHash" | "logIndex">,
): string {
  return `${event.blockNumber}:${event.transactionHash.toLowerCase()}:${event.logIndex}`;
}

export function reconciliationRunId(batch: ReconciliationBatch): string {
  return createHash("sha256").update(canonicalJson(batch)).digest("hex");
}

export class ReconciliationService {
  constructor(
    private readonly database: PartBDatabase,
    private readonly confirmationDepth: number,
  ) {
    if (!Number.isSafeInteger(confirmationDepth) || confirmationDepth < 1) {
      throw new RangeError("confirmationDepth must be a positive safe integer");
    }
  }

  reconcile(input: ReconciliationBatch): ReconciliationResult {
    const batch = validateReconciliationBatch(input);
    const runId = reconciliationRunId(batch);
    const result: ReconciliationResult = {
      runId,
      state: {
        currentHeadBlock: batch.currentHeadBlock,
        balances: [],
        authorizations: [],
        issuances: [],
        canonicalBlockHashes: {},
      },
      appliedEvents: [],
      skippedEvents: [],
      pendingEvents: [],
      finalizedEvents: [],
      revertedEvents: [],
      nonCanonicalEvents: [],
      discrepancies: [],
    };

    this.database.runInTransaction(() => {
      const canonical = normalizeCanonicalMap(batch.canonicalBlockHashes);
      // Keep reorg findings after event-level findings. A batch that both triggers a
      // reorg and contains an orphaned event should still report the orphan first,
      // matching the supplied reconciliation contract.
      const reorgDiscrepancyStart = result.discrepancies.length;
      this.handleCanonicalDivergence(canonical, runId, result);
      const reorgDiscrepancies = result.discrepancies.splice(reorgDiscrepancyStart);

      for (const [blockNumber, blockHash] of canonical) {
        const stored = this.database.getCanonicalBlock(blockNumber);
        if (!stored || !hashEquals(stored.blockHash, blockHash)) {
          this.database.upsertCanonicalBlock(blockNumber, blockHash);
        }
      }

      const activeAt = this.computeAgentOperationActivity(batch.events);

      for (const event of batch.events) {
        const key = eventKey(event);
        const canonicalHash =
          canonical.get(event.blockNumber) ??
          this.database.getCanonicalBlock(event.blockNumber)?.blockHash;
        if (!canonicalHash || !hashEquals(canonicalHash, event.blockHash)) {
          result.nonCanonicalEvents.push(key);
          this.recordDiscrepancy(
            runId,
            { type: "non-canonical-event", event },
            result,
          );
          continue;
        }

        const existing = this.database.getReconciliationEvent(key);
        if (existing?.finalized) {
          if (hashEquals(existing.blockHash, event.blockHash)) {
            result.skippedEvents.push(key);
            continue;
          }
          result.skippedEvents.push(key);
          this.recordDiscrepancy(
            runId,
            {
              type: "event-identity-conflict",
              eventKey: key,
              existingBlockHash: existing.blockHash,
              eventBlockHash: event.blockHash,
            },
            result,
          );
          continue;
        }

        if (!isFinalized(batch.currentHeadBlock, event.blockNumber, this.confirmationDepth)) {
          result.pendingEvents.push(key);
          continue;
        }

        const agentOperation =
          event.agentOperation === true || activeAt.get(key) === true;
        const timestamp = event.blockTimestamp ?? batch.currentTimestamp;
        const effect = this.applyEvent(event, agentOperation, timestamp, runId, result);
        this.database.markReconciliationEventProcessed({
          eventKey: key,
          blockNumber: event.blockNumber,
          blockHash: event.blockHash,
          transactionHash: event.transactionHash,
          logIndex: event.logIndex,
          kind: event.kind,
          token: event.token,
          from: event.from ?? null,
          to: event.to ?? null,
          holder: event.holder ?? null,
          amount: event.amount ?? null,
          issuanceId: event.issuanceId ?? null,
          authorizationId: event.authorizationId ?? null,
          agentOperation,
          effectJson: effect === null ? null : canonicalJson(effect),
        });
        result.appliedEvents.push(key);
        result.finalizedEvents.push(key);
      }

      this.reconcileBalances(batch, canonical, runId, result);
      this.detectMissingIssuances(batch, canonical, runId, result);
      result.discrepancies.push(...reorgDiscrepancies);
    });

    result.state = this.snapshotState(batch);
    return result;
  }

  private snapshotState(batch: ReconciliationBatch): ReconciliationState {
    const canonicalBlockHashes: Record<string, Hash> = {};
    for (const block of this.database.listCanonicalBlocks()) {
      canonicalBlockHashes[String(block.blockNumber)] = block.blockHash;
    }
    return {
      currentHeadBlock: batch.currentHeadBlock,
      balances: this.database.listReconciledBalances().map((record) => ({
        holder: record.holder,
        balance: record.balance,
        frozenAmount: record.frozenAmount,
        addressFrozen: record.addressFrozen,
      })),
      authorizations: this.database.listAuthorizations().map((record) => ({
        id: record.id,
        token: record.token,
        from: record.from,
        to: record.to,
        amount: record.amount,
        expiry: record.expiry,
        epoch: record.epoch,
        status: record.status,
      })),
      issuances: this.database.listIssuances().map((record) => ({
        issuanceId: record.issuanceId,
        token: record.token,
        to: record.to,
        amount: record.amount,
        status: record.status,
        transactionHash: record.transactionHash,
        blockNumber: record.blockNumber,
      })),
      canonicalBlockHashes,
    };
  }

  private handleCanonicalDivergence(
    canonical: ReadonlyMap<number, Hash>,
    runId: string,
    result: ReconciliationResult,
  ): void {
    const previousHashes = new Map<number, Hash>();
    const diverged: number[] = [];
    for (const [blockNumber, blockHash] of canonical) {
      const stored = this.database.getCanonicalBlock(blockNumber);
      if (!stored) {
        continue;
      }
      if (!hashEquals(stored.blockHash, blockHash)) {
        previousHashes.set(blockNumber, stored.blockHash);
        diverged.push(blockNumber);
      }
    }
    if (diverged.length === 0) {
      return;
    }

    diverged.sort((left, right) => left - right);
    const firstDiverged = diverged[0]!;
    const affected = this.database.listFinalizedReconciliationEventsFrom(firstDiverged);
    const revertedKeys: string[] = [];
    // Reverse newest-first so additive balance effects unwind in the opposite order.
    for (const record of [...affected].reverse()) {
      this.revertEvent(record);
      revertedKeys.push(record.eventKey);
      result.revertedEvents.push(record.eventKey);
    }
    this.database.deleteCanonicalBlocksFrom(firstDiverged);

    for (const blockNumber of diverged) {
      const previous = previousHashes.get(blockNumber);
      const replacement = canonical.get(blockNumber);
      if (previous === undefined || replacement === undefined) {
        continue;
      }
      this.recordDiscrepancy(
        runId,
        {
          type: "reorg-detected",
          blockNumber,
          previousBlockHash: previous,
          newBlockHash: replacement,
          revertedEvents: revertedKeys,
        },
        result,
      );
    }
  }

  private revertEvent(record: ReconciliationEventRecord): void {
    const effect = parseEffect(record.effect);
    if (effect !== null) {
      for (const delta of [...effect.frozenDeltas].reverse()) {
        this.applyFrozenDelta({ holder: delta.holder, delta: -delta.delta });
      }
      for (const delta of [...effect.balanceDeltas].reverse()) {
        this.applyBalanceDelta({ holder: delta.holder, delta: -delta.delta });
      }
      if (effect.addressFrozen !== undefined) {
        const current = this.database.getReconciledBalanceRecord(effect.addressFrozen.holder);
        if (current !== undefined) {
          this.database.updateExpectedBalance(effect.addressFrozen.holder, {
            balance: current.balance,
            frozenAmount: current.frozenAmount,
            addressFrozen: effect.addressFrozen.previous,
          });
        }
      }
      if (effect.authorization !== undefined) {
        this.database.setAuthorizationStatus(
          effect.authorization.id,
          effect.authorization.previousStatus,
        );
      }
      if (effect.issuance !== undefined) {
        this.database.restoreIssuance(effect.issuance.id, effect.issuance.previous);
      }
      for (const holder of effect.clearedObservations) {
        this.database.clearObservedBalance(holder);
      }
    }
    this.database.markReconciliationEventReverted(record.eventKey);
  }

  private applyBalanceDelta(delta: BalanceDelta): void {
    const record = this.getOrCreateBalance(delta.holder);
    this.database.updateExpectedBalance(delta.holder, {
      balance: record.balance + delta.delta,
      frozenAmount: record.frozenAmount,
      addressFrozen: record.addressFrozen,
    });
  }

  private applyFrozenDelta(delta: FrozenDelta): void {
    const record = this.getOrCreateBalance(delta.holder);
    this.database.updateExpectedBalance(delta.holder, {
      balance: record.balance,
      frozenAmount: record.frozenAmount + delta.delta,
      addressFrozen: record.addressFrozen,
    });
  }

  private applyEvent(
    event: ReconciliationEvent,
    agentOperation: boolean,
    timestamp: bigint | undefined,
    runId: string,
    result: ReconciliationResult,
  ): ReconciliationEffect | null {
    switch (event.kind) {
      case "transfer":
        return this.applyTransfer(event, agentOperation, timestamp, runId, result);
      case "issuance":
        return this.applyIssuance(event, runId, result);
      case "tokens-frozen":
      case "tokens-unfrozen":
        return this.applyFreezeEvent(event, runId, result);
      case "address-frozen":
        return this.applyAddressFrozenEvent(event);
      case "authorization-consumed":
      case "authorization-revoked":
        return this.applyAuthorizationEvent(event, runId, result);
      case "agent-operation-started":
      case "agent-operation-ended":
        return null;
    }
  }

  private applyTransfer(
    event: ReconciliationEvent,
    agentOperation: boolean,
    timestamp: bigint | undefined,
    runId: string,
    result: ReconciliationResult,
  ): ReconciliationEffect {
    const from = event.from!;
    const to = event.to!;
    const amount = event.amount!;
    const isMint = addressEquals(from, ZERO_ADDRESS);
    const isBurn = addressEquals(to, ZERO_ADDRESS);

    const balanceDeltas: BalanceDelta[] = [];
    if (!isMint) {
      balanceDeltas.push({ holder: from, delta: -amount });
    }
    if (!isBurn) {
      balanceDeltas.push({ holder: to, delta: amount });
    }

    const effect: ReconciliationEffect = {
      version: 1,
      kind: "transfer",
      balanceDeltas,
      frozenDeltas: [],
      clearedObservations: uniqueHolders(balanceDeltas.map((delta) => delta.holder)),
    };

    for (const delta of balanceDeltas) {
      this.applyBalanceDelta(delta);
      const record = this.database.getReconciledBalanceRecord(delta.holder);
      if (record === undefined) {
        continue;
      }
      if (record.balance < 0n) {
        this.recordDiscrepancy(
          runId,
          {
            type: "negative-balance",
            holder: delta.holder,
            balance: record.balance,
            eventKey: eventKey(event),
          },
          result,
        );
      }
      if (record.frozenAmount > record.balance) {
        this.recordDiscrepancy(
          runId,
          {
            type: "frozen-balance-invalid",
            holder: delta.holder,
            balance: record.balance,
            frozenAmount: record.frozenAmount,
            reason: "expected frozen amount exceeds expected balance after transfer",
          },
          result,
        );
      }
    }

    if (agentOperation || isMint || isBurn) {
      return effect;
    }

    const authorization = this.resolveAuthorization(event);
    if (authorization === undefined) {
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason: "no matching authorization",
        },
        result,
      );
      return effect;
    }

    if (!this.authorizationMatches(authorization, event)) {
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason: "authorization tuple mismatch",
          authorizationId: authorization.id,
        },
        result,
      );
      return effect;
    }

    if (authorization.status === "revoked" || authorization.status === "revoked-all") {
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason: `authorization status is ${authorization.status}`,
          authorizationId: authorization.id,
        },
        result,
      );
      return effect;
    }
    if (authorization.status === "consumed") {
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason: "authorization was already consumed",
          authorizationId: authorization.id,
        },
        result,
      );
      return effect;
    }
    if (
      authorization.status === "expired" ||
      (timestamp !== undefined && authorization.expiry <= timestamp)
    ) {
      if (authorization.status !== "expired") {
        this.database.setAuthorizationStatus(authorization.id, "expired");
        effect.authorization = {
          id: authorization.id,
          previousStatus: authorization.status,
          nextStatus: "expired",
        };
      }
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason: "authorization is expired",
          authorizationId: authorization.id,
        },
        result,
      );
      return effect;
    }
    if (timestamp === undefined || timestamp === 0n) {
      // Refuse to infer freshness. Treating a missing clock as time zero would make
      // every authorization look unexpired and silently accept a stale approval.
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason:
            "authorization expiry cannot be evaluated without event.blockTimestamp or batch.currentTimestamp",
          authorizationId: authorization.id,
        },
        result,
      );
      return effect;
    }
    if (authorization.status !== "valid" && authorization.status !== "unknown") {
      this.recordDiscrepancy(
        runId,
        {
          type: "unauthorized-transfer",
          event,
          reason: `authorization status is ${authorization.status}`,
          authorizationId: authorization.id,
        },
        result,
      );
      return effect;
    }

    this.database.setAuthorizationStatus(authorization.id, "consumed");
    effect.authorization = {
      id: authorization.id,
      previousStatus: authorization.status,
      nextStatus: "consumed",
    };
    return effect;
  }

  private applyIssuance(
    event: ReconciliationEvent,
    runId: string,
    result: ReconciliationResult,
  ): ReconciliationEffect | null {
    const issuanceId = event.issuanceId!;
    const existing = this.database.getIssuance(issuanceId);
    if (existing === undefined) {
      this.recordDiscrepancy(
        runId,
        { type: "unexpected-issuance", event, issuanceId },
        result,
      );
      return null;
    }

    const priorEvents = this.database
      .listReconciliationEventsForIssuance(issuanceId)
      .filter((record) => record.finalized && record.eventKey !== eventKey(event));
    if (priorEvents.length > 0) {
      this.recordDiscrepancy(
        runId,
        {
          type: "duplicate-issuance",
          event,
          issuanceId,
          reason: `issuance was already observed at ${priorEvents[0]!.eventKey}`,
        },
        result,
      );
      return null;
    }

    if (
      !addressEquals(existing.token, event.token) ||
      !addressEquals(existing.to, event.to!) ||
      existing.amount !== event.amount!
    ) {
      this.recordDiscrepancy(
        runId,
        {
          type: "conflicting-issuance",
          event,
          issuanceId,
          reason: "event token, recipient, or amount differs from the backend record",
        },
        result,
      );
      return null;
    }

    if (existing.status === "failed") {
      this.recordDiscrepancy(
        runId,
        {
          type: "conflicting-issuance",
          event,
          issuanceId,
          reason: "backend marked the issuance failed but a mint event exists",
        },
        result,
      );
      return null;
    }

    if (existing.status === "confirmed") {
      const sameTransaction =
        existing.transactionHash !== null &&
        hashEquals(existing.transactionHash, event.transactionHash);
      const sameBlock = existing.blockNumber === event.blockNumber;
      if (sameTransaction && sameBlock) {
        return null;
      }
      if (existing.transactionHash !== null || existing.blockNumber !== null) {
        this.recordDiscrepancy(
          runId,
          {
            type: "duplicate-issuance",
            event,
            issuanceId,
            reason: "issuance is already confirmed by a different transaction or block",
          },
          result,
        );
        return null;
      }
    }

    const previous = snapshotIssuance(existing);
    this.database.updateIssuance(issuanceId, {
      status: "confirmed",
      transactionHash: event.transactionHash,
      blockNumber: event.blockNumber,
      errorCode: null,
    });
    return {
      version: 1,
      kind: "issuance",
      balanceDeltas: [],
      frozenDeltas: [],
      clearedObservations: [],
      issuance: { id: issuanceId, previous },
    };
  }

  private applyFreezeEvent(
    event: ReconciliationEvent,
    runId: string,
    result: ReconciliationResult,
  ): ReconciliationEffect {
    const holder = event.holder!;
    const amount = event.amount!;
    const record = this.getOrCreateBalance(holder);
    const before = record.frozenAmount;
    let after: bigint;

    if (event.kind === "tokens-frozen") {
      after = before + amount;
      if (after > record.balance) {
        this.recordDiscrepancy(
          runId,
          {
            type: "frozen-balance-invalid",
            holder,
            balance: record.balance,
            frozenAmount: after,
            reason: "freeze would make the frozen amount exceed the expected balance",
          },
          result,
        );
      }
    } else if (amount > before) {
      after = 0n;
      this.recordDiscrepancy(
        runId,
        {
          type: "frozen-balance-invalid",
          holder,
          balance: record.balance,
          frozenAmount: before - amount,
          reason: "unfreeze exceeds the expected frozen amount",
        },
        result,
      );
    } else {
      after = before - amount;
    }

    const delta = after - before;
    if (delta !== 0n) {
      this.database.updateExpectedBalance(holder, {
        balance: record.balance,
        frozenAmount: after,
        addressFrozen: record.addressFrozen,
      });
    }
    return {
      version: 1,
      kind: event.kind,
      balanceDeltas: [],
      frozenDeltas: delta === 0n ? [] : [{ holder, delta }],
      clearedObservations: [holder],
    };
  }

  private applyAddressFrozenEvent(
    event: ReconciliationEvent,
  ): ReconciliationEffect | null {
    const holder = event.holder!;
    const next = event.isFrozen!;
    const record = this.getOrCreateBalance(holder);
    if (record.addressFrozen === next) {
      return null;
    }
    this.database.updateExpectedBalance(holder, {
      balance: record.balance,
      frozenAmount: record.frozenAmount,
      addressFrozen: next,
    });
    return {
      version: 1,
      kind: "address-frozen",
      balanceDeltas: [],
      frozenDeltas: [],
      addressFrozen: { holder, previous: record.addressFrozen, next },
      clearedObservations: [holder],
    };
  }

  private applyAuthorizationEvent(
    event: ReconciliationEvent,
    runId: string,
    result: ReconciliationResult,
  ): ReconciliationEffect | null {
    const authorizationId = event.authorizationId!;
    const authorization = this.database.getAuthorization(authorizationId);
    if (authorization === undefined) {
      this.recordDiscrepancy(
        runId,
        {
          type: "authorization-mismatch",
          event,
          reason: "authorization event references an unknown authorization",
          authorizationId,
        },
        result,
      );
      return null;
    }

    if (
      (event.from !== undefined && !addressEquals(event.from, authorization.from)) ||
      (event.to !== undefined && !addressEquals(event.to, authorization.to)) ||
      (event.amount !== undefined && event.amount !== authorization.amount)
    ) {
      this.recordDiscrepancy(
        runId,
        {
          type: "authorization-mismatch",
          event,
          reason: "authorization event tuple differs from the backend record",
          authorizationId,
        },
        result,
      );
    }

    const nextStatus: AuthorizationStatus =
      event.kind === "authorization-consumed"
        ? "consumed"
        : authorization.status === "revoked-all"
          ? "revoked-all"
          : "revoked";
    if (authorization.status === nextStatus) {
      return null;
    }
    this.database.setAuthorizationStatus(authorizationId, nextStatus);
    return {
      version: 1,
      kind: event.kind,
      balanceDeltas: [],
      frozenDeltas: [],
      clearedObservations: [],
      authorization: {
        id: authorizationId,
        previousStatus: authorization.status,
        nextStatus,
      },
    };
  }

  private reconcileBalances(
    batch: ReconciliationBatch,
    canonical: ReadonlyMap<number, Hash>,
    runId: string,
    result: ReconciliationResult,
  ): void {
    for (const snapshot of batch.balances ?? []) {
      if (snapshot.blockNumber !== undefined && snapshot.blockHash !== undefined) {
        const canonicalHash =
          canonical.get(snapshot.blockNumber) ??
          this.database.getCanonicalBlock(snapshot.blockNumber)?.blockHash;
        if (!canonicalHash || !hashEquals(canonicalHash, snapshot.blockHash)) {
          this.recordDiscrepancy(
            runId,
            {
              type: "non-canonical-balance-snapshot",
              snapshot,
              reason: "snapshot block hash is not the canonical hash for its block number",
            },
            result,
          );
          continue;
        }
      }

      if (snapshot.frozenAmount > snapshot.balance) {
        this.recordDiscrepancy(
          runId,
          {
            type: "frozen-balance-invalid",
            holder: snapshot.holder,
            balance: snapshot.balance,
            frozenAmount: snapshot.frozenAmount,
            reason: "observed frozen amount exceeds observed balance",
          },
          result,
        );
      }

      const existing = this.database.getReconciledBalanceRecord(snapshot.holder);
      if (existing === undefined) {
        this.database.seedReconciledBalance({
          holder: snapshot.holder,
          balance: snapshot.balance,
          frozenAmount: snapshot.frozenAmount,
          addressFrozen: snapshot.addressFrozen ?? false,
          observedBalance: snapshot.balance,
          observedFrozenAmount: snapshot.frozenAmount,
          observedAddressFrozen: snapshot.addressFrozen ?? false,
          observedBlockNumber: snapshot.blockNumber ?? null,
          observedBlockHash: snapshot.blockHash ?? null,
          observedTransactionHash: snapshot.transactionHash ?? null,
        });
        continue;
      }

      if (existing.balance !== snapshot.balance) {
        this.recordDiscrepancy(
          runId,
          {
            type: "balance-mismatch",
            holder: snapshot.holder,
            expected: existing.balance,
            observed: snapshot.balance,
            blockNumber: snapshot.blockNumber ?? null,
            blockHash: snapshot.blockHash ?? null,
            transactionHash: snapshot.transactionHash ?? null,
          },
          result,
        );
      }
      if (existing.frozenAmount !== snapshot.frozenAmount) {
        this.recordDiscrepancy(
          runId,
          {
            type: "frozen-balance-mismatch",
            holder: snapshot.holder,
            expected: existing.frozenAmount,
            observed: snapshot.frozenAmount,
            blockNumber: snapshot.blockNumber ?? null,
          },
          result,
        );
      }
      if (snapshot.frozenAmount > existing.balance) {
        this.recordDiscrepancy(
          runId,
          {
            type: "frozen-balance-invalid",
            holder: snapshot.holder,
            balance: existing.balance,
            frozenAmount: snapshot.frozenAmount,
            reason: "observed frozen amount exceeds the expected balance",
          },
          result,
        );
      }
      const observedAddressFrozen = snapshot.addressFrozen ?? existing.addressFrozen;
      if (existing.addressFrozen !== observedAddressFrozen) {
        this.recordDiscrepancy(
          runId,
          {
            type: "address-frozen-mismatch",
            holder: snapshot.holder,
            expected: existing.addressFrozen,
            observed: observedAddressFrozen,
          },
          result,
        );
      }

      const observedUnchanged =
        existing.observedBalance === snapshot.balance &&
        existing.observedFrozenAmount === snapshot.frozenAmount &&
        existing.observedAddressFrozen === observedAddressFrozen &&
        existing.observedBlockNumber === (snapshot.blockNumber ?? null) &&
        existing.observedBlockHash === (snapshot.blockHash ?? null) &&
        existing.observedTransactionHash === (snapshot.transactionHash ?? null);
      if (!observedUnchanged) {
        this.database.updateObservedBalance(snapshot.holder, {
          observedBalance: snapshot.balance,
          observedFrozenAmount: snapshot.frozenAmount,
          observedAddressFrozen,
          observedBlockNumber: snapshot.blockNumber ?? null,
          observedBlockHash: snapshot.blockHash ?? null,
          observedTransactionHash: snapshot.transactionHash ?? null,
        });
      }
    }
  }

  private detectMissingIssuances(
    batch: ReconciliationBatch,
    canonical: ReadonlyMap<number, Hash>,
    runId: string,
    result: ReconciliationResult,
  ): void {
    const range = resolveScanRange(batch, canonical);
    if (range === undefined) {
      return;
    }
    for (const issuance of this.database.listConfirmedIssuances()) {
      if (issuance.blockNumber === null) {
        continue;
      }
      if (issuance.blockNumber < range.from || issuance.blockNumber > range.to) {
        continue;
      }
      if (!isFinalized(batch.currentHeadBlock, issuance.blockNumber, this.confirmationDepth)) {
        continue;
      }
      const canonicalHash =
        canonical.get(issuance.blockNumber) ??
        this.database.getCanonicalBlock(issuance.blockNumber)?.blockHash;
      if (canonicalHash === undefined) {
        continue;
      }
      const observed = this.database
        .listReconciliationEventsForIssuance(issuance.issuanceId)
        .some((record) => record.finalized);
      if (!observed) {
        this.recordDiscrepancy(
          runId,
          {
            type: "missing-expected-issuance",
            issuanceId: issuance.issuanceId,
            blockNumber: issuance.blockNumber,
            transactionHash: issuance.transactionHash,
          },
          result,
        );
      }
    }
  }

  private computeAgentOperationActivity(
    events: readonly ReconciliationEvent[],
  ): Map<string, boolean> {
    const batchKeys = new Set(events.map((event) => eventKey(event)));
    const initialDepth = new Map<string, number>();
    const activeAt = new Map<string, boolean>();
    const depth = new Map<string, number>();

    const depthFor = (transactionHash: Hash): number => {
      const transactionKey = transactionHash.toLowerCase();
      const cached = depth.get(transactionKey);
      if (cached !== undefined) {
        return cached;
      }
      let current = 0;
      for (const record of this.database.listFinalizedReconciliationEventsForTransaction(
        transactionHash,
      )) {
        if (batchKeys.has(record.eventKey)) {
          continue;
        }
        if (record.kind === "agent-operation-started") {
          current += 1;
        } else if (record.kind === "agent-operation-ended") {
          current = Math.max(0, current - 1);
        }
      }
      depth.set(transactionKey, current);
      initialDepth.set(transactionKey, current);
      return current;
    };

    for (const event of events) {
      const transactionKey = event.transactionHash.toLowerCase();
      const before = depthFor(event.transactionHash);
      activeAt.set(eventKey(event), before > 0);
      if (event.kind === "agent-operation-started") {
        depth.set(transactionKey, before + 1);
      } else if (event.kind === "agent-operation-ended") {
        depth.set(transactionKey, Math.max(0, before - 1));
      }
    }
    return activeAt;
  }

  private resolveAuthorization(
    event: ReconciliationEvent,
  ): AuthorizationRecord | undefined {
    if (event.authorizationId !== undefined) {
      return this.database.getAuthorization(event.authorizationId);
    }
    return this.database.findAuthorization(
      event.token,
      event.from!,
      event.to!,
      event.amount!,
    );
  }

  private authorizationMatches(
    authorization: AuthorizationRecord,
    event: ReconciliationEvent,
  ): boolean {
    return (
      addressEquals(authorization.token, event.token) &&
      addressEquals(authorization.from, event.from!) &&
      addressEquals(authorization.to, event.to!) &&
      authorization.amount === event.amount!
    );
  }

  private getOrCreateBalance(holder: Address) {
    const existing = this.database.getReconciledBalanceRecord(holder);
    if (existing !== undefined) {
      return existing;
    }
    this.database.updateExpectedBalance(holder, {
      balance: 0n,
      frozenAmount: 0n,
      addressFrozen: false,
    });
    const created = this.database.getReconciledBalanceRecord(holder);
    if (created === undefined) {
      throw new Error("reconciled balance could not be created");
    }
    return created;
  }

  private recordDiscrepancy(
    runId: string,
    discrepancy: Discrepancy,
    result: ReconciliationResult,
  ): void {
    result.discrepancies.push(discrepancy);
    this.database.insertDiscrepancy(
      runId,
      discrepancy.type,
      canonicalJson(discrepancy),
    );
  }
}

export function validateReconciliationBatch(input: ReconciliationBatch): ReconciliationBatch {
  if (!isRecord(input)) {
    throw new TypeError("reconciliation batch must be an object");
  }
  assertSafeInteger(input.currentHeadBlock, "currentHeadBlock");
  if (input.currentTimestamp !== undefined) {
    assertUint256(input.currentTimestamp, "currentTimestamp");
  }
  if (input.fromBlock !== undefined) {
    assertSafeInteger(input.fromBlock, "fromBlock");
  }
  if (input.toBlock !== undefined) {
    assertSafeInteger(input.toBlock, "toBlock");
  }
  if (
    input.fromBlock !== undefined &&
    input.toBlock !== undefined &&
    input.fromBlock > input.toBlock
  ) {
    throw new RangeError("fromBlock cannot be greater than toBlock");
  }
  if (!isRecord(input.canonicalBlockHashes)) {
    throw new TypeError("canonicalBlockHashes must be an object");
  }
  const canonicalBlockHashes: Record<string, Hash> = {};
  for (const [key, value] of Object.entries(input.canonicalBlockHashes)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key)) {
      throw new TypeError(`canonicalBlockHashes key is not a block number: ${key}`);
    }
    const blockNumber = Number(key);
    assertSafeInteger(blockNumber, `canonicalBlockHashes[${key}]`);
    canonicalBlockHashes[String(blockNumber)] = parseHash(value, `canonicalBlockHashes[${key}]`);
  }
  if (!Array.isArray(input.events)) {
    throw new TypeError("events must be an array");
  }
  if (input.balances !== undefined && !Array.isArray(input.balances)) {
    throw new TypeError("balances must be an array");
  }

  const events = input.events
    .map((event, index) => validateReconciliationEvent(event, index))
    .sort(compareEvents);
  const balances = (input.balances ?? [])
    .map((snapshot, index) => validateBalanceSnapshot(snapshot, index))
    .sort(compareSnapshots);

  return {
    ...input,
    canonicalBlockHashes,
    events,
    balances,
  };
}

function validateReconciliationEvent(
  input: ReconciliationEvent,
  index: number,
): ReconciliationEvent {
  if (!isRecord(input)) {
    throw new TypeError(`events[${index}] must be an object`);
  }
  if (!EVENT_KINDS.includes(input.kind)) {
    throw new TypeError(`events[${index}].kind is not supported`);
  }
  assertSafeInteger(input.blockNumber, `events[${index}].blockNumber`);
  assertSafeInteger(input.logIndex, `events[${index}].logIndex`);
  const blockHash = parseHash(input.blockHash, `events[${index}].blockHash`);
  const transactionHash = parseHash(
    input.transactionHash,
    `events[${index}].transactionHash`,
  );
  const token = parseAddress(input.token, `events[${index}].token`, false);
  const from = optionalAddress(input.from, `events[${index}].from`, true);
  const to = optionalAddress(input.to, `events[${index}].to`, true);
  const holder = optionalAddress(input.holder, `events[${index}].holder`, false);
  const owner = optionalAddress(input.owner, `events[${index}].owner`, false);
  const amount = optionalAmount(input.amount, `events[${index}].amount`);
  const issuanceId = optionalHash(input.issuanceId, `events[${index}].issuanceId`);
  const authorizationId = optionalHash(
    input.authorizationId,
    `events[${index}].authorizationId`,
  );
  if (input.blockTimestamp !== undefined) {
    assertUint256(input.blockTimestamp, `events[${index}].blockTimestamp`);
  }
  if (input.agentOperation !== undefined && typeof input.agentOperation !== "boolean") {
    throw new TypeError(`events[${index}].agentOperation must be a boolean`);
  }
  if (input.isFrozen !== undefined && typeof input.isFrozen !== "boolean") {
    throw new TypeError(`events[${index}].isFrozen must be a boolean`);
  }

  if (input.kind === "transfer") {
    if (from === undefined || to === undefined || amount === undefined) {
      throw new TypeError(`events[${index}] transfer requires from, to and amount`);
    }
  }
  if (input.kind === "issuance") {
    if (issuanceId === undefined || to === undefined || amount === undefined) {
      throw new TypeError(`events[${index}] issuance requires issuanceId, to and amount`);
    }
  }
  if (input.kind === "tokens-frozen" || input.kind === "tokens-unfrozen") {
    if (holder === undefined || amount === undefined) {
      throw new TypeError(`events[${index}] ${input.kind} requires holder and amount`);
    }
  }
  if (input.kind === "address-frozen") {
    if (holder === undefined || input.isFrozen === undefined) {
      throw new TypeError(`events[${index}] address-frozen requires holder and isFrozen`);
    }
  }
  if (
    (input.kind === "authorization-consumed" || input.kind === "authorization-revoked") &&
    authorizationId === undefined
  ) {
    throw new TypeError(`events[${index}] ${input.kind} requires authorizationId`);
  }

  return {
    kind: input.kind,
    blockNumber: input.blockNumber,
    blockHash,
    transactionHash,
    logIndex: input.logIndex,
    token,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(holder === undefined ? {} : { holder }),
    ...(amount === undefined ? {} : { amount }),
    ...(issuanceId === undefined ? {} : { issuanceId }),
    ...(authorizationId === undefined ? {} : { authorizationId }),
    ...(input.agentOperation === undefined ? {} : { agentOperation: input.agentOperation }),
    ...(input.isFrozen === undefined ? {} : { isFrozen: input.isFrozen }),
    ...(owner === undefined ? {} : { owner }),
    ...(input.blockTimestamp === undefined ? {} : { blockTimestamp: input.blockTimestamp }),
  };
}

function validateBalanceSnapshot(input: BalanceSnapshot, index: number): BalanceSnapshot {
  if (!isRecord(input)) {
    throw new TypeError(`balances[${index}] must be an object`);
  }
  const holder = parseAddress(input.holder, `balances[${index}].holder`, false);
  assertUint256(input.balance, `balances[${index}].balance`);
  assertUint256(input.frozenAmount, `balances[${index}].frozenAmount`);
  if (input.addressFrozen !== undefined && typeof input.addressFrozen !== "boolean") {
    throw new TypeError(`balances[${index}].addressFrozen must be a boolean`);
  }
  if (input.blockNumber !== undefined) {
    assertSafeInteger(input.blockNumber, `balances[${index}].blockNumber`);
  }
  if ((input.blockNumber === undefined) !== (input.blockHash === undefined)) {
    throw new TypeError(
      `balances[${index}] must provide blockNumber and blockHash together`,
    );
  }
  const blockHash =
    input.blockHash === undefined
      ? undefined
      : parseHash(input.blockHash, `balances[${index}].blockHash`);
  const transactionHash =
    input.transactionHash === undefined
      ? undefined
      : parseHash(input.transactionHash, `balances[${index}].transactionHash`);
  return {
    holder,
    balance: input.balance,
    frozenAmount: input.frozenAmount,
    ...(input.addressFrozen === undefined
      ? {}
      : { addressFrozen: input.addressFrozen }),
    ...(input.blockNumber === undefined ? {} : { blockNumber: input.blockNumber }),
    ...(blockHash === undefined ? {} : { blockHash }),
    ...(transactionHash === undefined ? {} : { transactionHash }),
  };
}

function normalizeCanonicalMap(
  hashes: Record<string, Hash>,
): Map<number, Hash> {
  const result = new Map<number, Hash>();
  for (const [key, value] of Object.entries(hashes)) {
    result.set(Number(key), value.toLowerCase() as Hash);
  }
  return result;
}

function resolveScanRange(
  batch: ReconciliationBatch,
  canonical: ReadonlyMap<number, Hash>,
): { from: number; to: number } | undefined {
  if (
    batch.fromBlock === undefined &&
    batch.toBlock === undefined &&
    canonical.size === 0
  ) {
    return undefined;
  }
  const blocks = [...canonical.keys()];
  const minimum = blocks.length === 0 ? 0 : Math.min(...blocks);
  const maximum = blocks.length === 0 ? batch.currentHeadBlock : Math.max(...blocks);
  const from = batch.fromBlock ?? minimum;
  const to = batch.toBlock ?? maximum;
  return { from, to };
}

function parseEffect(value: unknown): ReconciliationEffect | null {
  if (!isRecord(value) || value.version !== 1) {
    return null;
  }
  const balanceDeltas = parseDeltas(value.balanceDeltas, "holder");
  const frozenDeltas = parseDeltas(value.frozenDeltas, "holder");
  const addressFrozen = isRecord(value.addressFrozen)
    ? {
        holder: parseAddress(value.addressFrozen.holder, "effect.addressFrozen.holder", false),
        previous: Boolean(value.addressFrozen.previous),
        next: Boolean(value.addressFrozen.next),
      }
    : undefined;
  const authorization = isRecord(value.authorization)
    ? {
        id: parseHash(value.authorization.id, "effect.authorization.id"),
        previousStatus: String(value.authorization.previousStatus) as AuthorizationStatus,
        nextStatus: String(value.authorization.nextStatus) as AuthorizationStatus,
      }
    : undefined;
  const issuance = isRecord(value.issuance)
    ? {
        id: parseHash(value.issuance.id, "effect.issuance.id"),
        previous: parseIssuanceSnapshot(value.issuance.previous),
      }
    : undefined;
  const clearedObservations = Array.isArray(value.clearedObservations)
    ? value.clearedObservations.map((holder, index) =>
        parseAddress(holder, `effect.clearedObservations[${index}]`, false),
      )
    : [];
  return {
    version: 1,
    kind: String(value.kind) as ReconciliationEventKind,
    balanceDeltas,
    frozenDeltas,
    ...(addressFrozen === undefined ? {} : { addressFrozen }),
    ...(authorization === undefined ? {} : { authorization }),
    ...(issuance === undefined ? {} : { issuance }),
    clearedObservations,
  };
}

function parseDeltas(value: unknown, addressField: string): BalanceDelta[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new TypeError(`effect delta ${index} must be an object`);
    }
    return {
      holder: parseAddress(entry[addressField], `effect delta ${index}`, false),
      delta: parseSignedBigInt(entry.delta, `effect delta ${index}`),
    };
  });
}

function parseIssuanceSnapshot(value: unknown): IssuanceSnapshot {
  if (!isRecord(value)) {
    throw new TypeError("effect.issuance.previous must be an object");
  }
  const status = String(value.status);
  if (status !== "pending" && status !== "confirmed" && status !== "failed") {
    throw new TypeError("effect.issuance.previous.status is invalid");
  }
  return {
    status,
    transactionHash:
      value.transactionHash === null
        ? null
        : parseHash(value.transactionHash, "effect.issuance.previous.transactionHash"),
    blockNumber:
      value.blockNumber === null
        ? null
        : parseBlockNumber(value.blockNumber, "effect.issuance.previous.blockNumber"),
    errorCode: value.errorCode === null ? null : String(value.errorCode),
  };
}

function snapshotIssuance(record: IssuanceRecord): IssuanceSnapshot {
  return {
    status: record.status,
    transactionHash: record.transactionHash,
    blockNumber: record.blockNumber,
    errorCode: record.errorCode,
  };
}

function compareEvents(left: ReconciliationEvent, right: ReconciliationEvent): number {
  if (left.blockNumber !== right.blockNumber) {
    return left.blockNumber - right.blockNumber;
  }
  if (left.logIndex !== right.logIndex) {
    return left.logIndex - right.logIndex;
  }
  return left.transactionHash.toLowerCase().localeCompare(right.transactionHash.toLowerCase());
}

function compareSnapshots(left: BalanceSnapshot, right: BalanceSnapshot): number {
  const leftBlock = left.blockNumber ?? 0;
  const rightBlock = right.blockNumber ?? 0;
  if (leftBlock !== rightBlock) {
    return leftBlock - rightBlock;
  }
  return left.holder.toLowerCase().localeCompare(right.holder.toLowerCase());
}

function uniqueHolders(holders: readonly Address[]): Address[] {
  return [...new Set(holders.map((holder) => holder.toLowerCase() as Address))];
}

function addressEquals(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function parseAddress(value: unknown, name: string, allowZero: boolean): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new TypeError(`${name} must be a valid EVM address`);
  }
  if (!allowZero && value.toLowerCase() === ZERO_ADDRESS) {
    throw new TypeError(`${name} must not be the zero address`);
  }
  return value.toLowerCase() as Address;
}

function optionalAddress(
  value: unknown,
  name: string,
  allowZero: boolean,
): Address | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseAddress(value, name, allowZero);
}

function parseHash(value: unknown, name: string): Hash {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw new TypeError(`${name} must be a 32-byte hex string`);
  }
  return value.toLowerCase() as Hash;
}

function optionalHash(value: unknown, name: string): Hash | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseHash(value, name);
}

function optionalAmount(value: unknown, name: string): bigint | undefined {
  if (value === undefined) {
    return undefined;
  }
  assertUint256(value, name);
  return value;
}

function assertUint256(value: unknown, name: string): asserts value is bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${name} must be a bigint`);
  }
  if (value < 0n || value > UINT256_MAX) {
    throw new RangeError(`${name} must fit in uint256`);
  }
}

function assertSafeInteger(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function parseBlockNumber(value: unknown, name: string): number {
  assertSafeInteger(value, name);
  return value;
}

function parseSignedBigInt(value: unknown, name: string): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  throw new TypeError(`${name} must be a bigint or integer string`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `confirmationsFor` is re-exported for callers that want to explain why an event is
 * still pending without duplicating the B1 finality convention.
 */
export { confirmationsFor };
