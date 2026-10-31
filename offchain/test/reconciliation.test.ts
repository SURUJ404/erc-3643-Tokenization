import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address, Hash } from "viem";
import { PartBDatabase } from "../src/database.js";
import {
  eventKey,
  ReconciliationService,
  type ReconciliationBatch,
  type ReconciliationEvent,
} from "../src/reconciliation.js";

const TOKEN = "0x0000000000000000000000000000000000000010" as Address;
const ALICE = "0x0000000000000000000000000000000000000011" as Address;
const BOB = "0x0000000000000000000000000000000000000012" as Address;
const CAROL = "0x0000000000000000000000000000000000000013" as Address;

const AUTH_ID = `0x${"a1".repeat(32)}` as Hash;
const AUTH_ID_2 = `0x${"a2".repeat(32)}` as Hash;
const ISSUANCE_ID = `0x${"b2".repeat(32)}` as Hash;

const BLOCK_HASH = `0x${"c3".repeat(32)}` as Hash;
const BLOCK_HASH_2 = `0x${"d4".repeat(32)}` as Hash;
const BLOCK_HASH_3 = `0x${"a7".repeat(32)}` as Hash;
const BLOCK_HASH_4 = `0x${"b8".repeat(32)}` as Hash;
const TX_HASH = `0x${"e5".repeat(32)}` as Hash;
const TX_HASH_2 = `0x${"f6".repeat(32)}` as Hash;
const TX_HASH_3 = `0x${"17".repeat(32)}` as Hash;

type EventOverrides = Partial<ReconciliationEvent> &
  Pick<ReconciliationEvent, "kind" | "blockNumber" | "logIndex">;

function makeEvent(overrides: EventOverrides): ReconciliationEvent {
  return {
    blockHash: BLOCK_HASH,
    transactionHash: TX_HASH,
    token: TOKEN,
    ...overrides,
  };
}

function makeBatch(overrides: Partial<ReconciliationBatch> = {}): ReconciliationBatch {
  return {
    currentHeadBlock: 100,
    currentTimestamp: 1_000n,
    canonicalBlockHashes: { "10": BLOCK_HASH },
    events: [],
    ...overrides,
  };
}

function makeService(confirmationDepth = 2) {
  const database = new PartBDatabase(":memory:");
  const service = new ReconciliationService(database, confirmationDepth);
  return { database, service };
}

function seedBalance(
  database: PartBDatabase,
  holder: Address,
  balance: bigint,
  frozenAmount = 0n,
  addressFrozen = false,
): void {
  database.seedReconciledBalance({
    holder,
    balance,
    frozenAmount,
    addressFrozen,
    observedBalance: balance,
    observedFrozenAmount: frozenAmount,
    observedAddressFrozen: addressFrozen,
  });
}

function seedAuthorization(
  database: PartBDatabase,
  overrides: Partial<Parameters<PartBDatabase["upsertAuthorization"]>[0]> = {},
): void {
  database.upsertAuthorization({
    id: AUTH_ID,
    token: TOKEN,
    from: ALICE,
    to: BOB,
    amount: 100n,
    expiry: 5_000n,
    status: "valid",
    transactionHash: null,
    ...overrides,
  });
}

function seedIssuance(
  database: PartBDatabase,
  overrides: {
    status?: "pending" | "confirmed" | "failed";
    to?: Address;
    amount?: bigint;
    transactionHash?: Hash | null;
    blockNumber?: number | null;
  } = {},
): void {
  database.reserveIssuance({
    issuanceId: ISSUANCE_ID,
    token: TOKEN,
    to: overrides.to ?? BOB,
    amount: overrides.amount ?? 100n,
    payloadHash: TX_HASH,
  });
  database.updateIssuance(ISSUANCE_ID, {
    status: overrides.status ?? "pending",
    transactionHash: overrides.transactionHash ?? null,
    blockNumber: overrides.blockNumber ?? null,
  });
}

function transferEvent(
  overrides: Partial<EventOverrides> = {},
): ReconciliationEvent {
  return makeEvent({
    kind: "transfer",
    blockNumber: 10,
    logIndex: 1,
    from: ALICE,
    to: BOB,
    amount: 100n,
    ...overrides,
  });
}

test("a finalized transfer is applied once and consumes the matching authorization", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const event = transferEvent();

  const result = service.reconcile(makeBatch({ events: [event] }));

  assert.deepEqual(result.appliedEvents, [eventKey(event)]);
  assert.deepEqual(result.pendingEvents, []);
  assert.deepEqual(result.discrepancies, []);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");
  assert.equal(database.listFinalizedReconciliationEvents().length, 1);
  database.close();
});

test("an event is not applied until the configured confirmation depth is reached", () => {
  const { database, service } = makeService(3);
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const event = transferEvent();

  const pending = service.reconcile(
    makeBatch({ currentHeadBlock: 11, events: [event] }),
  );
  assert.deepEqual(pending.pendingEvents, [eventKey(event)]);
  assert.deepEqual(pending.appliedEvents, []);
  assert.equal(database.getReconciledBalance(ALICE), 1_000n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "valid");

  const applied = service.reconcile(
    makeBatch({ currentHeadBlock: 12, events: [event] }),
  );
  assert.deepEqual(applied.appliedEvents, [eventKey(event)]);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");
  database.close();
});

test("reprocessing the same batch changes no persisted state", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const batch = makeBatch({ events: [transferEvent()] });

  service.reconcile(batch);
  const before = {
    alice: database.getReconciledBalanceRecord(ALICE),
    bob: database.getReconciledBalanceRecord(BOB),
    auth: database.getAuthorization(AUTH_ID),
    events: database.listFinalizedReconciliationEvents().length,
    canonical: database.listCanonicalBlocks(),
    discrepancies: database.listDiscrepancies().length,
  };

  const replay = service.reconcile(batch);

  assert.deepEqual(replay.appliedEvents, []);
  assert.deepEqual(replay.skippedEvents, [eventKey(transferEvent())]);
  assert.deepEqual(database.getReconciledBalanceRecord(ALICE), before.alice);
  assert.deepEqual(database.getReconciledBalanceRecord(BOB), before.bob);
  assert.deepEqual(database.getAuthorization(AUTH_ID), before.auth);
  assert.equal(database.listFinalizedReconciliationEvents().length, before.events);
  assert.deepEqual(database.listCanonicalBlocks(), before.canonical);
  assert.equal(database.listDiscrepancies().length, before.discrepancies);
  database.close();
});

test("the same event repeated inside one batch is applied only once", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const event = transferEvent();

  const result = service.reconcile(makeBatch({ events: [event, { ...event }] }));

  assert.deepEqual(result.appliedEvents, [eventKey(event)]);
  assert.deepEqual(result.skippedEvents, [eventKey(event)]);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");
  database.close();
});

test("event identity includes the transaction hash, so same-block/log events are distinct", () => {
  assert.notEqual(
    eventKey({ blockNumber: 10, transactionHash: TX_HASH, logIndex: 1 }),
    eventKey({ blockNumber: 10, transactionHash: TX_HASH_2, logIndex: 1 }),
  );

  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { id: AUTH_ID, amount: 100n });
  seedAuthorization(database, { id: AUTH_ID_2, amount: 50n });

  const result = service.reconcile(
    makeBatch({
      events: [
        transferEvent({ transactionHash: TX_HASH, amount: 100n }),
        transferEvent({ transactionHash: TX_HASH_2, amount: 50n }),
      ],
    }),
  );

  assert.equal(result.appliedEvents.length, 2);
  assert.equal(database.getReconciledBalance(ALICE), 850n);
  assert.equal(database.getReconciledBalance(BOB), 150n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");
  assert.equal(database.getAuthorization(AUTH_ID_2)?.status, "consumed");
  database.close();
});

test("an event whose block hash is not canonical is reported and not applied", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const event = transferEvent({ blockHash: BLOCK_HASH_2 });

  const result = service.reconcile(makeBatch({ events: [event] }));

  assert.deepEqual(result.nonCanonicalEvents, [eventKey(event)]);
  assert.equal(result.discrepancies[0]?.type, "non-canonical-event");
  assert.equal(database.getReconciledBalance(ALICE), 1_000n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "valid");
  database.close();
});

test("a reorged-out event is reported as non-canonical before the reorg summary", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const event = transferEvent();
  service.reconcile(makeBatch({ events: [event] }));

  const result = service.reconcile(
    makeBatch({
      canonicalBlockHashes: { "10": BLOCK_HASH_2 },
      events: [event],
    }),
  );

  assert.equal(result.discrepancies[0]?.type, "non-canonical-event");
  assert.ok(result.discrepancies.some((entry) => entry.type === "reorg-detected"));
  assert.deepEqual(result.revertedEvents, [eventKey(event)]);
  assert.equal(database.getReconciledBalance(ALICE), 1_000n);
  database.close();
});

test("a reorg reverses the old event and applies its canonical replacement", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { id: AUTH_ID, amount: 100n });
  seedAuthorization(database, { id: AUTH_ID_2, amount: 60n });
  const oldEvent = transferEvent({ transactionHash: TX_HASH, amount: 100n });
  service.reconcile(makeBatch({ events: [oldEvent] }));
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");

  const replacement = transferEvent({
    blockHash: BLOCK_HASH_2,
    transactionHash: TX_HASH_2,
    amount: 60n,
  });
  const result = service.reconcile(
    makeBatch({
      canonicalBlockHashes: { "10": BLOCK_HASH_2 },
      events: [replacement],
    }),
  );

  assert.deepEqual(result.revertedEvents, [eventKey(oldEvent)]);
  assert.deepEqual(result.appliedEvents, [eventKey(replacement)]);
  assert.ok(result.discrepancies.some((entry) => entry.type === "reorg-detected"));
  assert.equal(database.getReconciledBalance(ALICE), 940n);
  assert.equal(database.getReconciledBalance(BOB), 60n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "valid");
  assert.equal(database.getAuthorization(AUTH_ID_2)?.status, "consumed");
  assert.equal(database.getCanonicalBlock(10)?.blockHash, BLOCK_HASH_2);
  database.close();
});

test("a reorg at an earlier block also reverts finalized events in later blocks", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { id: AUTH_ID, amount: 100n });
  seedAuthorization(database, { id: AUTH_ID_2, amount: 50n });

  const blockTen = transferEvent({
    blockNumber: 10,
    blockHash: BLOCK_HASH,
    transactionHash: TX_HASH,
    amount: 100n,
  });
  const blockEleven = transferEvent({
    blockNumber: 11,
    blockHash: BLOCK_HASH_2,
    transactionHash: TX_HASH_2,
    amount: 50n,
  });
  service.reconcile(
    makeBatch({
      canonicalBlockHashes: { "10": BLOCK_HASH, "11": BLOCK_HASH_2 },
      events: [blockTen, blockEleven],
    }),
  );
  assert.equal(database.getReconciledBalance(ALICE), 850n);
  assert.equal(database.getReconciledBalance(BOB), 150n);

  const replacement = transferEvent({
    blockNumber: 10,
    blockHash: BLOCK_HASH_3,
    transactionHash: TX_HASH_3,
    amount: 100n,
  });
  const result = service.reconcile(
    makeBatch({
      canonicalBlockHashes: { "10": BLOCK_HASH_3 },
      events: [replacement],
    }),
  );

  assert.deepEqual(
    new Set(result.revertedEvents),
    new Set([eventKey(blockTen), eventKey(blockEleven)]),
  );
  assert.equal(database.getCanonicalBlock(11), undefined);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");
  assert.equal(database.getAuthorization(AUTH_ID_2)?.status, "valid");
  database.close();
});

test("a re-included transaction with the same identity is re-applied after reversal", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  const event = transferEvent();
  service.reconcile(makeBatch({ events: [event] }));
  assert.equal(database.getReconciledBalance(ALICE), 900n);

  const reIncluded = { ...event, blockHash: BLOCK_HASH_2 };
  const result = service.reconcile(
    makeBatch({
      canonicalBlockHashes: { "10": BLOCK_HASH_2 },
      events: [reIncluded],
    }),
  );

  assert.deepEqual(result.revertedEvents, [eventKey(event)]);
  assert.deepEqual(result.appliedEvents, [eventKey(reIncluded)]);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "consumed");
  database.close();
});

test("a transfer with no matching authorization is reported but still tracked", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);

  const result = service.reconcile(makeBatch({ events: [transferEvent()] }));

  const discrepancy = result.discrepancies.find(
    (entry) => entry.type === "unauthorized-transfer",
  );
  assert.ok(discrepancy && discrepancy.type === "unauthorized-transfer");
  assert.match(discrepancy.reason, /no matching authorization/);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  database.close();
});

test("an expired authorization is reported and marked expired", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { expiry: 5_000n });
  const event = transferEvent({ blockTimestamp: 5_000n });

  const result = service.reconcile(makeBatch({ events: [event] }));

  const discrepancy = result.discrepancies.find(
    (entry) => entry.type === "unauthorized-transfer",
  );
  assert.ok(discrepancy && discrepancy.type === "unauthorized-transfer");
  assert.match(discrepancy.reason, /expired/);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "expired");
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  database.close();
});

test("a batch with no clock cannot silently accept an authorization whose expiry is unknown", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { expiry: 5_000n });
  const event = transferEvent();

  const result = service.reconcile(
    makeBatch({ currentTimestamp: undefined, events: [event] }),
  );

  const discrepancy = result.discrepancies.find(
    (entry) => entry.type === "unauthorized-transfer",
  );
  assert.ok(discrepancy && discrepancy.type === "unauthorized-transfer");
  assert.match(discrepancy.reason, /cannot be evaluated without/);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "valid");
  // Chain state is still the observed truth even when authorization is unresolved.
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  database.close();
});

test("the reconciliation result returns the updated backend state", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database);
  seedIssuance(database, { status: "pending" });

  const result = service.reconcile(
    makeBatch({
      events: [
        transferEvent(),
        makeEvent({
          kind: "issuance",
          blockNumber: 10,
          logIndex: 1,
          transactionHash: TX_HASH_2,
          from: "0x0000000000000000000000000000000000000000" as Address,
          to: BOB,
          amount: 100n,
          issuanceId: ISSUANCE_ID,
        }),
      ],
    }),
  );

  assert.equal(result.state.currentHeadBlock, 100);
  assert.equal(result.state.canonicalBlockHashes["10"], BLOCK_HASH);
  assert.equal(
    result.state.balances.find((entry) => entry.holder === ALICE)?.balance,
    900n,
  );
  assert.equal(
    result.state.balances.find((entry) => entry.holder === BOB)?.balance,
    100n,
  );
  assert.equal(
    result.state.authorizations.find((entry) => entry.id === AUTH_ID)?.status,
    "consumed",
  );
  assert.equal(
    result.state.issuances.find((entry) => entry.issuanceId === ISSUANCE_ID)?.status,
    "confirmed",
  );
  database.close();
});

test("a revoked authorization is reported", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { status: "revoked" });

  const result = service.reconcile(makeBatch({ events: [transferEvent()] }));

  const discrepancy = result.discrepancies.find(
    (entry) => entry.type === "unauthorized-transfer",
  );
  assert.ok(discrepancy && discrepancy.type === "unauthorized-transfer");
  assert.match(discrepancy.reason, /revoked/);
  assert.equal(database.getAuthorization(AUTH_ID)?.status, "revoked");
  database.close();
});

test("a consumed authorization cannot authorize a second transfer", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  seedAuthorization(database, { status: "consumed" });

  const result = service.reconcile(makeBatch({ events: [transferEvent()] }));

  const discrepancy = result.discrepancies.find(
    (entry) => entry.type === "unauthorized-transfer",
  );
  assert.ok(discrepancy && discrepancy.type === "unauthorized-transfer");
  assert.match(discrepancy.reason, /already consumed/);
  database.close();
});

test("an explicitly flagged agent-operation transfer needs no authorization", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  const event = transferEvent({ agentOperation: true });

  const result = service.reconcile(makeBatch({ events: [event] }));

  assert.deepEqual(result.discrepancies, []);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  assert.equal(database.listFinalizedReconciliationEvents()[0]?.agentOperation, true);
  database.close();
});

test("agent-operation bracket events exempt a transfer in the same transaction", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);

  const started = makeEvent({
    kind: "agent-operation-started",
    blockNumber: 10,
    logIndex: 1,
  });
  const transfer = transferEvent({ logIndex: 2 });
  const ended = makeEvent({
    kind: "agent-operation-ended",
    blockNumber: 10,
    logIndex: 3,
  });

  const result = service.reconcile(
    makeBatch({ events: [started, transfer, ended] }),
  );

  assert.equal(result.appliedEvents.length, 3);
  assert.deepEqual(result.discrepancies, []);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  database.close();
});

test("an issuance event confirms a pending backend record", () => {
  const { database, service } = makeService();
  seedIssuance(database, { status: "pending" });
  const event = makeEvent({
    kind: "issuance",
    blockNumber: 10,
    logIndex: 1,
    issuanceId: ISSUANCE_ID,
    to: BOB,
    amount: 100n,
  });

  const result = service.reconcile(makeBatch({ events: [event] }));

  assert.deepEqual(result.discrepancies, []);
  const record = database.getIssuance(ISSUANCE_ID);
  assert.equal(record?.status, "confirmed");
  assert.equal(record?.transactionHash, TX_HASH);
  assert.equal(record?.blockNumber, 10);
  database.close();
});

test("a second issuance event for the same id is a duplicate and does not rewrite linkage", () => {
  const { database, service } = makeService();
  seedIssuance(database, { status: "pending" });
  const first = makeEvent({
    kind: "issuance",
    blockNumber: 10,
    logIndex: 1,
    issuanceId: ISSUANCE_ID,
    to: BOB,
    amount: 100n,
  });
  service.reconcile(makeBatch({ events: [first] }));
  assert.equal(database.getIssuance(ISSUANCE_ID)?.transactionHash, TX_HASH);

  const second = makeEvent({
    kind: "issuance",
    blockNumber: 10,
    logIndex: 2,
    transactionHash: TX_HASH_2,
    issuanceId: ISSUANCE_ID,
    to: BOB,
    amount: 100n,
  });
  const result = service.reconcile(makeBatch({ events: [second] }));

  const duplicate = result.discrepancies.find(
    (entry) => entry.type === "duplicate-issuance",
  );
  assert.ok(duplicate && duplicate.type === "duplicate-issuance");
  assert.equal(database.getIssuance(ISSUANCE_ID)?.transactionHash, TX_HASH);
  assert.equal(database.getIssuance(ISSUANCE_ID)?.blockNumber, 10);
  database.close();
});

test("an issuance event whose payload differs from the backend record conflicts", () => {
  const { database, service } = makeService();
  seedIssuance(database, { status: "pending", amount: 100n });
  const event = makeEvent({
    kind: "issuance",
    blockNumber: 10,
    logIndex: 1,
    issuanceId: ISSUANCE_ID,
    to: BOB,
    amount: 101n,
  });

  const result = service.reconcile(makeBatch({ events: [event] }));

  const conflict = result.discrepancies.find(
    (entry) => entry.type === "conflicting-issuance",
  );
  assert.ok(conflict && conflict.type === "conflicting-issuance");
  assert.equal(database.getIssuance(ISSUANCE_ID)?.status, "pending");
  assert.equal(database.getIssuance(ISSUANCE_ID)?.amount, 100n);
  database.close();
});

test("an issuance event with no backend request is unexpected", () => {
  const { database, service } = makeService();
  const event = makeEvent({
    kind: "issuance",
    blockNumber: 10,
    logIndex: 1,
    issuanceId: ISSUANCE_ID,
    to: BOB,
    amount: 100n,
  });

  const result = service.reconcile(makeBatch({ events: [event] }));

  const unexpected = result.discrepancies.find(
    (entry) => entry.type === "unexpected-issuance",
  );
  assert.ok(unexpected && unexpected.type === "unexpected-issuance");
  assert.equal(database.getIssuance(ISSUANCE_ID), undefined);
  database.close();
});

test("a confirmed issuance with no observed mint event is reported missing", () => {
  const { database, service } = makeService();
  seedIssuance(database, {
    status: "confirmed",
    transactionHash: TX_HASH,
    blockNumber: 10,
  });

  const result = service.reconcile(makeBatch({ events: [] }));

  const missing = result.discrepancies.find(
    (entry) => entry.type === "missing-expected-issuance",
  );
  assert.ok(missing && missing.type === "missing-expected-issuance");
  assert.equal(missing.issuanceId, ISSUANCE_ID);
  database.close();
});

test("a non-canonical issuance event is reported before issuance matching", () => {
  const { database, service } = makeService();
  seedIssuance(database, { status: "pending" });
  const event = makeEvent({
    kind: "issuance",
    blockNumber: 10,
    logIndex: 1,
    blockHash: BLOCK_HASH_2,
    issuanceId: ISSUANCE_ID,
    to: BOB,
    amount: 100n,
  });

  const result = service.reconcile(makeBatch({ events: [event] }));

  assert.equal(result.discrepancies[0]?.type, "non-canonical-event");
  assert.equal(database.getIssuance(ISSUANCE_ID)?.status, "pending");
  database.close();
});

test("a balance snapshot mismatch is reported without overwriting the expected ledger", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);

  const result = service.reconcile(
    makeBatch({
      balances: [
        {
          holder: ALICE,
          balance: 900n,
          frozenAmount: 0n,
          blockNumber: 10,
          blockHash: BLOCK_HASH,
          transactionHash: TX_HASH,
        },
      ],
    }),
  );

  const mismatch = result.discrepancies.find(
    (entry) => entry.type === "balance-mismatch",
  );
  assert.ok(mismatch && mismatch.type === "balance-mismatch");
  assert.equal(mismatch.expected, 1_000n);
  assert.equal(mismatch.observed, 900n);
  const record = database.getReconciledBalanceRecord(ALICE);
  assert.equal(record?.balance, 1_000n);
  assert.equal(record?.observedBalance, 900n);
  assert.equal(record?.observedBlockNumber, 10);
  database.close();
});

test("the first balance snapshot seeds the expected baseline", () => {
  const { database, service } = makeService();

  const result = service.reconcile(
    makeBatch({
      balances: [
        {
          holder: ALICE,
          balance: 1_000n,
          frozenAmount: 100n,
          addressFrozen: true,
          blockNumber: 10,
          blockHash: BLOCK_HASH,
        },
      ],
    }),
  );

  assert.deepEqual(result.discrepancies, []);
  const record = database.getReconciledBalanceRecord(ALICE);
  assert.equal(record?.balance, 1_000n);
  assert.equal(record?.frozenAmount, 100n);
  assert.equal(record?.addressFrozen, true);
  assert.equal(record?.observedBalance, 1_000n);
  database.close();
});

test("a frozen amount mismatch is reported without overwriting the expected frozen amount", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n, 100n);

  const result = service.reconcile(
    makeBatch({
      balances: [
        {
          holder: ALICE,
          balance: 1_000n,
          frozenAmount: 50n,
          blockNumber: 10,
          blockHash: BLOCK_HASH,
        },
      ],
    }),
  );

  const mismatch = result.discrepancies.find(
    (entry) => entry.type === "frozen-balance-mismatch",
  );
  assert.ok(mismatch && mismatch.type === "frozen-balance-mismatch");
  assert.equal(mismatch.expected, 100n);
  assert.equal(mismatch.observed, 50n);
  assert.equal(database.getReconciledBalanceRecord(ALICE)?.frozenAmount, 100n);
  assert.equal(database.getReconciledBalanceRecord(ALICE)?.observedFrozenAmount, 50n);
  database.close();
});

test("freeze and unfreeze events update expected frozen amounts and reject over-unfreezing", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n, 0n);
  const events = [
    makeEvent({
      kind: "tokens-frozen",
      blockNumber: 10,
      logIndex: 1,
      holder: ALICE,
      amount: 100n,
    }),
    makeEvent({
      kind: "tokens-unfrozen",
      blockNumber: 10,
      logIndex: 2,
      holder: ALICE,
      amount: 40n,
    }),
    makeEvent({
      kind: "tokens-unfrozen",
      blockNumber: 10,
      logIndex: 3,
      holder: ALICE,
      amount: 100n,
    }),
  ];

  const result = service.reconcile(makeBatch({ events }));

  assert.equal(
    result.discrepancies.filter((entry) => entry.type === "frozen-balance-invalid")
      .length,
    1,
  );
  assert.equal(database.getReconciledBalanceRecord(ALICE)?.frozenAmount, 0n);
  database.close();
});

test("an address-frozen event updates the expected flag and exposes a snapshot mismatch", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n, 0n, false);
  const event = makeEvent({
    kind: "address-frozen",
    blockNumber: 10,
    logIndex: 1,
    holder: ALICE,
    isFrozen: true,
    owner: CAROL,
  });

  const result = service.reconcile(
    makeBatch({
      events: [event],
      balances: [
        {
          holder: ALICE,
          balance: 1_000n,
          frozenAmount: 0n,
          addressFrozen: false,
          blockNumber: 10,
          blockHash: BLOCK_HASH,
        },
      ],
    }),
  );

  assert.equal(database.getReconciledBalanceRecord(ALICE)?.addressFrozen, true);
  assert.ok(
    result.discrepancies.some((entry) => entry.type === "address-frozen-mismatch"),
  );
  database.close();
});

test("a non-canonical balance snapshot is reported and ignored", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);

  const result = service.reconcile(
    makeBatch({
      balances: [
        {
          holder: ALICE,
          balance: 900n,
          frozenAmount: 0n,
          blockNumber: 10,
          blockHash: BLOCK_HASH_2,
        },
      ],
    }),
  );

  assert.equal(result.discrepancies[0]?.type, "non-canonical-balance-snapshot");
  assert.equal(database.getReconciledBalanceRecord(ALICE)?.observedBalance, 1_000n);
  database.close();
});

test("an observed frozen amount above the observed balance is invalid", () => {
  const { database, service } = makeService();

  const result = service.reconcile(
    makeBatch({
      balances: [
        {
          holder: ALICE,
          balance: 10n,
          frozenAmount: 20n,
          blockNumber: 10,
          blockHash: BLOCK_HASH,
        },
      ],
    }),
  );

  assert.ok(
    result.discrepancies.some((entry) => entry.type === "frozen-balance-invalid"),
  );
  assert.equal(database.getReconciledBalanceRecord(ALICE)?.balance, 10n);
  assert.equal(database.getReconciledBalanceRecord(ALICE)?.frozenAmount, 20n);
  database.close();
});

test("unauthorized-transfer discrepancies are persisted once across replays", () => {
  const { database, service } = makeService();
  seedBalance(database, ALICE, 1_000n);
  seedBalance(database, BOB, 0n);
  const batch = makeBatch({ events: [transferEvent()] });

  const first = service.reconcile(batch);
  assert.ok(first.discrepancies.some((entry) => entry.type === "unauthorized-transfer"));
  const stored = database.listDiscrepancies();
  assert.equal(stored.length, 1);

  const second = service.reconcile(batch);
  assert.deepEqual(second.discrepancies, []);
  assert.equal(database.listDiscrepancies().length, stored.length);
  database.close();
});

test("reconciled state and idempotency survive a SQLite reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "erc3643-reconciliation-"));
  const path = join(directory, "state.sqlite");
  try {
    const firstDatabase = new PartBDatabase(path);
    seedBalance(firstDatabase, ALICE, 1_000n);
    seedBalance(firstDatabase, BOB, 0n);
    seedAuthorization(firstDatabase);
    const firstService = new ReconciliationService(firstDatabase, 2);
    const event = transferEvent();
    const batch = makeBatch({ events: [event] });
    firstService.reconcile(batch);
    firstDatabase.close();

    const reopened = new PartBDatabase(path);
    const reopenedService = new ReconciliationService(reopened, 2);
    const replay = reopenedService.reconcile(batch);

    assert.deepEqual(replay.appliedEvents, []);
    assert.deepEqual(replay.skippedEvents, [eventKey(event)]);
    assert.equal(reopened.getReconciledBalance(ALICE), 900n);
    assert.equal(reopened.getReconciledBalance(BOB), 100n);
    assert.equal(reopened.getAuthorization(AUTH_ID)?.status, "consumed");
    assert.equal(reopened.getCanonicalBlock(10)?.blockHash, BLOCK_HASH);
    reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invalid reconciliation batches are rejected before any state is written", () => {
  const { database, service } = makeService();

  assert.throws(
    () => service.reconcile(makeBatch({ currentHeadBlock: -1 })),
    /currentHeadBlock/,
  );
  assert.throws(
    () =>
      service.reconcile(
        makeBatch({
          events: [
            makeEvent({
              kind: "transfer",
              blockNumber: 10,
              logIndex: 1,
            }),
          ],
        }),
      ),
    /transfer requires from, to and amount/,
  );
  assert.throws(
    () =>
      service.reconcile(
        makeBatch({
          events: [transferEvent({ blockHash: "0x123" as Hash })],
        }),
      ),
    /blockHash/,
  );
  assert.throws(
    () =>
      service.reconcile(
        makeBatch({ canonicalBlockHashes: { "01": BLOCK_HASH } }),
      ),
    /not a block number/,
  );
  assert.equal(database.listFinalizedReconciliationEvents().length, 0);
  assert.equal(database.listCanonicalBlocks().length, 0);
  database.close();
});
