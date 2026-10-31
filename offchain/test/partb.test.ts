import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address, Hash, Hex } from "viem";
import type { PartBConfig } from "../src/config.js";
import { PartBDatabase } from "../src/database.js";
import { createApiServer } from "../src/http-server.js";
import type { ReconciliationBatch } from "../src/reconciliation.js";
import {
  ApiError,
  parseAmount,
  PartBService,
  type StoredOperationResult,
} from "../src/partb-service.js";
import {
  PartAChainPort,
  OnChainAuthorization,
  PreparedBackendTransaction,
} from "../src/parta-chain.js";
import type {
  IssuanceChain,
  IssuanceReceipt,
  IssuanceRequest,
  PreparedTransaction,
} from "../src/submit-issuance.js";
import { IssuanceSubmitter } from "../src/submit-issuance.js";
import type { SubmissionJournal, SubmissionRecord } from "../src/submission-journal.js";

const TOKEN = "0x0000000000000000000000000000000000000001" as Address;
const BACKEND = "0x0000000000000000000000000000000000000002" as Address;
const MINTER = "0x0000000000000000000000000000000000000003" as Address;
const CONTROLLER = "0x0000000000000000000000000000000000000004" as Address;
const ALICE = "0x0000000000000000000000000000000000000011" as Address;
const BOB = "0x0000000000000000000000000000000000000012" as Address;
const API_KEY = "api-key-for-tests-that-is-at-least-32-chars";

class MemoryJournal implements SubmissionJournal {
  readonly records = new Map<string, SubmissionRecord>();

  async get(id: Hash): Promise<SubmissionRecord | undefined> {
    return this.records.get(id.toLowerCase());
  }

  async list(): Promise<SubmissionRecord[]> {
    return [...this.records.values()];
  }

  async put(record: SubmissionRecord): Promise<void> {
    this.records.set(record.request.issuanceId.toLowerCase(), record);
  }
}

class MockIssuanceChain implements IssuanceChain {
  readonly canonicalHash = `0x${"a".repeat(64)}` as Hash;
  readonly receipts = new Map<string, IssuanceReceipt>();
  preparedCount = 0;
  broadcastCount = 0;
  failNext = false;
  prepareError: Error | undefined;
  headBlock = 20;
  readonly requests = new Map<string, IssuanceRequest>();
  onSuccess: (request: IssuanceRequest) => void = () => {};

  async getPendingNonce(): Promise<number> {
    return this.broadcastCount;
  }

  async prepareTransaction(
    request: IssuanceRequest,
    nonce: number,
  ): Promise<PreparedTransaction> {
    if (this.prepareError) {
      throw this.prepareError;
    }
    this.preparedCount++;
    const number = this.preparedCount.toString(16).padStart(64, "0");
    const transactionHash = `0x${number}` as Hash;
    this.requests.set(transactionHash, request);
    return {
      rawTransaction: `0x02${number}` as Hex,
      transactionHash,
    };
  }

  async broadcastRawTransaction(rawTransaction: Hex): Promise<void> {
    const number = BigInt(`0x${rawTransaction.slice(4)}`);
    const transactionHash = `0x${number.toString(16).padStart(64, "0")}` as Hash;
    this.broadcastCount++;
    const status = this.failNext ? "reverted" : "success";
    this.failNext = false;
    this.receipts.set(transactionHash, {
      transactionHash,
      blockNumber: 10,
      blockHash: this.canonicalHash,
      status,
    });
    if (status === "success") {
      const request = this.requests.get(transactionHash);
      if (request) this.onSuccess(request);
    }
  }

  async getReceipt(hash: Hash): Promise<IssuanceReceipt | null> {
    return this.receipts.get(hash.toLowerCase()) ?? null;
  }

  async getBlockHash(blockNumber: number): Promise<Hash | null> {
    return blockNumber === 10 ? this.canonicalHash : null;
  }

  async getHeadBlock(): Promise<number> {
    return this.headBlock;
  }
}

class MockPartAChain implements PartAChainPort {
  readonly backendAddress = BACKEND;
  readonly tokenAddress = TOKEN;
  readonly authorizations = new Map<string, OnChainAuthorization>();
  readonly balances = new Map<string, bigint>([[ALICE, 1000n], [BOB, 0n]]);
  readonly verified = new Set([ALICE, BOB]);
  readonly minted = new Set<string>();
  readonly pendingBackendTx = new Map<string, () => void>();
  readonly broadcastHashes = new Set<string>();
  epoch = 0n;
  timestamp = 1000n;
  decimalsValue = 0;
  transactionNonce = 0;
  waitFailures = 0;
  waitCount = 0;
  issuanceChain = new MockIssuanceChain();

  constructor() {
    this.issuanceChain.onSuccess = (request) => {
      this.minted.add(request.issuanceId.toLowerCase());
      this.balances.set(request.to, (this.balances.get(request.to) ?? 0n) + request.amount);
    };
  }

  async isVerified(address: Address): Promise<boolean> {
    return this.verified.has(address);
  }

  async balanceOf(address: Address): Promise<bigint> {
    return this.balances.get(address) ?? 0n;
  }

  async decimals(): Promise<number> {
    return this.decimalsValue;
  }

  async readAuthorization(id: Hash): Promise<OnChainAuthorization | null> {
    return this.authorizations.get(id.toLowerCase()) ?? null;
  }

  async isAuthorizationValid(id: Hash): Promise<boolean> {
    const authorization = await this.readAuthorization(id);
    return Boolean(
      authorization &&
        !authorization.used &&
        !authorization.revoked &&
        authorization.epoch === this.epoch &&
        authorization.expiry > this.timestamp,
    );
  }

  async tokenEpoch(): Promise<bigint> {
    return this.epoch;
  }

  async currentTimestamp(): Promise<bigint> {
    return this.timestamp;
  }

  async isMinted(id: Hash): Promise<boolean> {
    return this.minted.has(id.toLowerCase());
  }

  async prepareAuthorization(
    id: Hash,
    from: Address,
    to: Address,
    amount: bigint,
    expiry: bigint,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    const tx = this.preparedTransaction(() => {
      this.authorizations.set(id.toLowerCase(), {
        token: TOKEN,
        from,
        to,
        amount,
        expiry,
        used: false,
        revoked: false,
        epoch: this.epoch,
      });
    });
    persist(tx);
    return tx;
  }

  async prepareRevoke(
    id: Hash,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    const tx = this.preparedTransaction(() => {
      const current = this.authorizations.get(id.toLowerCase());
      if (current) current.revoked = true;
    });
    persist(tx);
    return tx;
  }

  async prepareRevokeAll(
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    const tx = this.preparedTransaction(() => {
      this.epoch++;
    });
    persist(tx);
    return tx;
  }

  async broadcastBackendTransaction(rawTransaction: Hex): Promise<Hash> {
    const number = BigInt(`0x${rawTransaction.slice(2, 66)}`);
    const hash = `0x${number.toString(16).padStart(64, "0")}` as Hash;
    if (!this.broadcastHashes.has(hash)) {
      this.pendingBackendTx.get(hash)?.();
      this.broadcastHashes.add(hash);
    }
    return hash;
  }

  async waitForTransaction(
    hash: Hash,
    confirmations: number,
  ): Promise<{ status: "success" | "reverted" }> {
    void hash;
    void confirmations;
    this.waitCount++;
    if (this.waitFailures > 0) {
      this.waitFailures--;
      throw new Error("confirmation not yet reached");
    }
    return { status: "success" };
  }

  private preparedTransaction(apply: () => void): PreparedBackendTransaction {
    const value = (++this.transactionNonce).toString(16).padStart(64, "0");
    const hash = `0x${value}` as Hash;
    const rawTransaction = `0x${value}` as Hex;
    this.pendingBackendTx.set(hash, apply);
    return { nonce: this.transactionNonce - 1, hash, rawTransaction };
  }
}

function createServiceFixture(confirmationDepth = 1) {
  const database = new PartBDatabase(":memory:");
  const chain = new MockPartAChain();
  const journal = new MemoryJournal();
  const service = new PartBService(
    chain,
    database,
    new IssuanceSubmitter(chain.issuanceChain, journal, { confirmationDepth }),
    confirmationDepth,
  );
  return { database, chain, journal, service };
}

test("amount parsing accepts exact base units and rejects floats, zero, and overflow", () => {
  assert.equal(parseAmount("9007199254740993"), 9007199254740993n);
  for (const invalid of ["0", "1.5", "-1", "01", String(1n << 256n)]) {
    assert.throws(() => parseAmount(invalid));
  }
});

test("authorization binds its inputs and same-key concurrent retries submit once", async () => {
  const { database, service, chain } = createServiceFixture();
  const input = { from: ALICE, to: BOB, amount: 25n, expiry: 2000n };
  const [first, repeated] = await Promise.all([
    service.authorize(input, "auth-1"),
    service.authorize(input, "auth-1"),
  ]);
  assert.deepEqual(repeated, first);
  assert.equal(first.httpStatus, 201);
  const id = first.body.authorizationId as Hash;
  assert.equal(await chain.isAuthorizationValid(id), true);

  await assert.rejects(
    service.authorize({ ...input, amount: 26n }, "auth-1"),
    /different request/,
  );
  database.close();
});

test("revoke and revoke-all invalidate authorization state and are idempotent", async () => {
  const { database, service, chain } = createServiceFixture();
  const created = await service.authorize(
    { from: ALICE, to: BOB, amount: 5n, expiry: 2000n },
    "auth-to-revoke",
  );
  const authorizationId = created.body.authorizationId as Hash;
  assert.equal((await service.revoke(authorizationId, "revoke-one")).httpStatus, 200);
  assert.equal((await service.authorizationStatusById(authorizationId)).body.status, "revoked");
  assert.deepEqual(
    await service.revoke(authorizationId, "revoke-one"),
    await service.revoke(authorizationId, "revoke-one"),
  );

  const second = await service.authorize(
    { from: ALICE, to: BOB, amount: 6n, expiry: 2000n },
    "auth-to-revoke-all",
  );
  assert.equal((await service.revokeAll("revoke-everything")).httpStatus, 200);
  const secondId = second.body.authorizationId as Hash;
  // The database must invalidate the old record even before its on-chain status is
  // queried again; otherwise reconciliation would treat a revoked auth as valid.
  assert.equal(database.getAuthorization(secondId)?.status, "revoked-all");
  assert.equal((await service.authorizationStatusById(secondId)).body.status, "revoked-all");
  assert.equal(chain.epoch, 1n);

  const afterRevokeAll = await service.authorize(
    { from: ALICE, to: BOB, amount: 7n, expiry: 2000n },
    "auth-after-revoke-all",
  );
  const fresh = database.getAuthorization(afterRevokeAll.body.authorizationId as Hash);
  assert.equal(fresh?.epoch, 1n);
  assert.equal(fresh?.status, "valid");
  database.close();
});

test("pending authorization and revocation results complete only after retry confirms the saved transaction", async () => {
  const { database, service, chain } = createServiceFixture();
  chain.waitFailures = 2;
  const input = { from: ALICE, to: BOB, amount: 25n, expiry: 2000n };
  const pendingAuthorization = await service.authorize(input, "auth-confirmation");
  assert.equal(pendingAuthorization.httpStatus, 202);
  assert.equal(chain.broadcastHashes.size, 1);
  const authorizationId = pendingAuthorization.body.authorizationId as Hash;

  chain.timestamp = 2001n;
  const authorized = await service.authorize(input, "auth-confirmation");
  assert.equal(authorized.httpStatus, 201);
  assert.equal(authorized.body.status, "expired");
  assert.equal(chain.broadcastHashes.size, 1);

  chain.waitFailures = 2;
  const pendingRevocation = await service.revoke(authorizationId, "revoke-confirmation");
  assert.equal(pendingRevocation.httpStatus, 202);
  assert.equal(chain.broadcastHashes.size, 2);

  const revoked = await service.revoke(authorizationId, "revoke-confirmation");
  assert.equal(revoked.httpStatus, 200);
  assert.equal(chain.broadcastHashes.size, 2);
  database.close();
});

test("revoke-all remains pending until its saved transaction reaches confirmation depth", async () => {
  const { database, service, chain } = createServiceFixture();
  chain.waitFailures = 2;
  const pending = await service.revokeAll("revoke-all-confirmation");
  assert.equal(pending.httpStatus, 202);
  assert.equal(chain.epoch, 1n);

  const confirmed = await service.revokeAll("revoke-all-confirmation");
  assert.equal(confirmed.httpStatus, 200);
  assert.equal(confirmed.body.epoch, "1");
  assert.equal(chain.broadcastHashes.size, 1);
  database.close();
});

test("operation idempotency records survive a SQLite database reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "erc3643-partb-"));
  const path = join(directory, "state.sqlite");
  try {
    const first = new PartBDatabase(path);
    first.reserveOperation("authorize", "persisted-key", `0x${"a".repeat(64)}` as Hash);
    first.setOperationResult("authorize", "persisted-key", "complete", {
      httpStatus: 201,
      body: { authorizationId: `0x${"b".repeat(64)}` },
    });
    first.close();

    const reopened = new PartBDatabase(path);
    const record = reopened.getOperation("authorize", "persisted-key");
    assert.equal(record?.status, "complete");
    assert.deepEqual(record?.result, {
      httpStatus: 201,
      body: { authorizationId: `0x${"b".repeat(64)}` },
    });
    reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an existing B1 database keeps its records while B2 schema is added", async () => {
  const directory = await mkdtemp(join(tmpdir(), "erc3643-migration-"));
  const path = join(directory, "state.sqlite");
  const now = new Date().toISOString();
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE transfer_authorizations (
        authorization_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        amount TEXT NOT NULL,
        expiry TEXT NOT NULL,
        status TEXT NOT NULL,
        transaction_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE issuance_requests (
        issuance_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        recipient TEXT NOT NULL,
        amount TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        transaction_hash TEXT,
        block_number INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE reconciliation_events (
        event_key TEXT PRIMARY KEY,
        block_number INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        transaction_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        issuance_id TEXT,
        holder TEXT,
        finalized INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE reconciled_balances (
        holder TEXT PRIMARY KEY,
        balance TEXT NOT NULL,
        frozen_amount TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO transfer_authorizations
          (authorization_id, token, sender, recipient, amount, expiry, status,
           transaction_hash, created_at, updated_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `0x${"1".repeat(64)}`,
        TOKEN,
        ALICE,
        BOB,
        "100",
        "9999999999",
        "valid",
        null,
        now,
        now,
        null,
      );
    legacy
      .prepare(
        `INSERT INTO issuance_requests
          (issuance_id, token, recipient, amount, payload_hash, status,
           transaction_hash, block_number, attempts, error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `0x${"2".repeat(64)}`,
        TOKEN,
        BOB,
        "50",
        `0x${"3".repeat(64)}`,
        "confirmed",
        `0x${"4".repeat(64)}`,
        7,
        1,
        null,
        now,
        now,
      );
    legacy.close();

    const database = new PartBDatabase(path);
    const authorization = database.getAuthorization(`0x${"1".repeat(64)}` as Hash);
    assert.equal(authorization?.status, "valid");
    assert.equal(authorization?.amount, 100n);
    const issuance = database.getIssuance(`0x${"2".repeat(64)}` as Hash);
    assert.equal(issuance?.status, "confirmed");
    assert.equal(issuance?.blockNumber, 7);

    database.seedReconciledBalance({
      holder: ALICE,
      balance: 1_000n,
      frozenAmount: 25n,
      addressFrozen: true,
    });
    const balance = database.getReconciledBalanceRecord(ALICE);
    assert.equal(balance?.balance, 1_000n);
    assert.equal(balance?.frozenAmount, 25n);
    assert.equal(balance?.addressFrozen, true);
    assert.deepEqual(database.listCanonicalBlocks(), []);
    assert.deepEqual(database.listFinalizedReconciliationEvents(), []);
    database.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("issuance duplicate payload is idempotent and conflicting payload is rejected", async () => {
  const { database, service, chain } = createServiceFixture();
  const id = `0x${"1".repeat(64)}` as Hash;
  const request = { issuanceId: id, to: BOB, amount: 17n };
  const created = await service.issue(request, "issue-once", true);
  assert.equal(created.httpStatus, 200);
  assert.equal(created.body.status, "confirmed");
  assert.deepEqual(await service.issue(request, "issue-once", true), created);
  assert.equal(chain.issuanceChain.broadcastCount, 1);
  assert.equal(await chain.isMinted(id), true);

  const conflict = await service.issue({ ...request, amount: 18n }, "issue-conflict", true);
  assert.equal(conflict.httpStatus, 409);
  assert.equal((conflict.body.error as { code: string }).code, "issuance_id_conflict");
  database.close();
});

test("on-chain mint visibility does not bypass issuance confirmation depth", async () => {
  const { database, service, chain } = createServiceFixture(2);
  chain.issuanceChain.headBlock = 10;
  const id = `0x${"5".repeat(64)}` as Hash;
  const request = { issuanceId: id, to: BOB, amount: 17n };

  const pending = await service.issue(request, "issue-finality", true);
  assert.equal(pending.httpStatus, 202);
  assert.equal(await chain.isMinted(id), true);
  const pendingStatus = await service.issuanceStatus(id);
  assert.equal(pendingStatus.body.status, "pending");
  assert.equal(pendingStatus.body.onChainMinted, true);

  chain.issuanceChain.headBlock = 11;
  const confirmed = await service.issue(request, "issue-finality", true);
  assert.equal(confirmed.httpStatus, 200);
  assert.equal(confirmed.body.status, "confirmed");
  assert.equal(typeof confirmed.body.blockNumber, "number");
  database.close();
});

test("a different issuance remains pending while the minter nonce is occupied", async () => {
  const { database, service, chain, journal } = createServiceFixture();
  const inFlightId = `0x${"6".repeat(64)}` as Hash;
  await journal.put({
    request: { issuanceId: inFlightId, to: ALICE, amount: 1n },
    nonce: 0,
    rawTransaction: "0x02",
    transactionHash: `0x${"7".repeat(64)}` as Hash,
    status: "pending",
  });
  const id = `0x${"8".repeat(64)}` as Hash;
  const request = { issuanceId: id, to: BOB, amount: 17n };

  const pending = await service.issue(request, "issue-behind-pending", true);
  assert.equal(pending.httpStatus, 202);
  assert.equal(pending.body.status, "pending");
  assert.equal(pending.body.blockingIssuanceId, inFlightId);
  assert.equal(chain.issuanceChain.broadcastCount, 0);

  journal.records.delete(inFlightId.toLowerCase());
  const submitted = await service.issue(request, "issue-behind-pending", true);
  assert.equal(submitted.httpStatus, 200);
  assert.equal(chain.issuanceChain.broadcastCount, 1);
  database.close();
});

test("unverified issuance recipient is rejected before reservation and can retry after verification", async () => {
  const { database, service, chain } = createServiceFixture();
  chain.verified.delete(BOB);
  const id = `0x${"3".repeat(64)}` as Hash;
  const request = { issuanceId: id, to: BOB, amount: 17n };
  const rejected = await service.issue(request, "issue-unverified-attempt", true);
  assert.equal(rejected.httpStatus, 422);
  assert.equal((rejected.body.error as { code: string }).code, "recipient_not_verified");
  assert.equal(database.getIssuance(id), undefined);
  assert.equal(chain.issuanceChain.broadcastCount, 0);

  chain.verified.add(BOB);
  const retried = await service.issue(request, "issue-verified-retry", true);
  assert.equal(retried.httpStatus, 200);
  assert.equal(retried.body.status, "confirmed");
  database.close();
});

test("estimate-gas contract reverts are reported as retryable mint rejections", async () => {
  const { database, service, chain } = createServiceFixture();
  const id = `0x${"4".repeat(64)}` as Hash;
  const request = { issuanceId: id, to: BOB, amount: 17n };
  const executionRevert = new Error("Identity is not verified");
  executionRevert.name = "ExecutionRevertedError";
  const estimateError = new Error("Estimate gas reverted", { cause: executionRevert });
  estimateError.name = "EstimateGasExecutionError";
  chain.issuanceChain.prepareError = estimateError;

  const failed = await service.issue(request, "issue-estimate-revert", true);
  assert.equal(failed.httpStatus, 422);
  assert.equal((failed.body.error as { code: string }).code, "mint_rejected");
  assert.equal(database.getIssuance(id)?.status, "failed");
  assert.equal(chain.issuanceChain.broadcastCount, 0);

  chain.issuanceChain.prepareError = undefined;
  const retried = await service.issue(request, "issue-estimate-retry", true);
  assert.equal(retried.httpStatus, 200);
  assert.equal(chain.issuanceChain.broadcastCount, 1);
  database.close();
});

test("a reverted issuance is retried only with a new idempotency key", async () => {
  const { database, service, chain } = createServiceFixture();
  const id = `0x${"2".repeat(64)}` as Hash;
  chain.issuanceChain.failNext = true;
  const request = { issuanceId: id, to: BOB, amount: 17n };
  const failed = await service.issue(request, "issue-attempt-1", true);
  assert.equal(failed.httpStatus, 422);
  assert.equal(await chain.isMinted(id), false);

  const retried = await service.issue(request, "issue-attempt-2", true);
  assert.equal(retried.httpStatus, 200);
  assert.equal(retried.body.status, "confirmed");
  assert.equal(chain.issuanceChain.broadcastCount, 2);
  assert.equal(await chain.isMinted(id), true);
  database.close();
});

test("a minted issuance recorded as pending or failed is repaired, not resubmitted", async () => {
  const { database, service, chain } = createServiceFixture();
  for (const status of ["pending", "failed"] as const) {
    const id = `0x${(status === "pending" ? "5" : "6").repeat(64)}` as Hash;
    database.reserveIssuance({
      issuanceId: id,
      token: TOKEN,
      to: BOB,
      amount: 17n,
      payloadHash: `0x${"7".repeat(64)}` as Hash,
    });
    database.updateIssuance(id, {
      status,
      errorCode: status === "failed" ? "blockchain_revert" : null,
    });
    chain.minted.add(id.toLowerCase());

    const repaired = await service.issue(
      { issuanceId: id, to: BOB, amount: 17n },
      `repair-${status}`,
      false,
    );

    assert.equal(repaired.httpStatus, 200);
    assert.equal(repaired.body.status, "confirmed");
    assert.equal(chain.issuanceChain.broadcastCount, 0);
    const record = database.getIssuance(id);
    assert.equal(record?.status, "confirmed");
    assert.equal(record?.errorCode, null);
  }
  database.close();
});

test("holder balance comes from the configured chain token", async () => {
  const { database, service } = createServiceFixture();
  const result = await service.holder(ALICE);
  assert.equal(result.body.balance, "1000");
  assert.equal(result.body.sourceOfTruth, "on-chain");
  database.close();
});

test("HTTP API requires a bearer key and rejects arbitrary token addresses", async (t) => {
  const config: PartBConfig = {
    rpcUrl: "http://127.0.0.1:8545",
    chainId: 31337,
    tokenAddress: TOKEN,
    authorizationModuleAddress: CONTROLLER,
    controllerAddress: CONTROLLER,
    minterAddress: MINTER,
    backendPrivateKey: `0x${"1".repeat(64)}`,
    minterPrivateKey: `0x${"2".repeat(64)}`,
    apiKey: API_KEY,
    databasePath: ":memory:",
    journalDirectory: ".",
    confirmationDepth: 1,
    port: 0,
    feeMode: "eip1559",
  };
  let authorizeCalls = 0;
  const api = createApiServer({
    config,
    checkRpc: async () => 31337,
    service: {
      authorize: async (): Promise<StoredOperationResult> => {
        authorizeCalls++;
        return { httpStatus: 201, body: { status: "valid" } };
      },
      revoke: async () => ({ httpStatus: 200, body: {} }),
      revokeAll: async () => ({ httpStatus: 200, body: {} }),
      authorizationStatusById: async () => ({ httpStatus: 200, body: {} }),
      issue: async () => ({ httpStatus: 200, body: {} }),
      issuanceStatus: async () => ({ httpStatus: 200, body: {} }),
      holder: async () => ({ httpStatus: 200, body: {} }),
      reconcile: async () => ({ httpStatus: 200, body: {} }),
      planSplit: async () => ({ httpStatus: 200, body: {} }),
    },
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    api.close((error) => error ? reject(error) : resolve());
  }));
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const unauthorized = await fetch(`${baseUrl}/transfers/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ from: ALICE, to: BOB, amount: "1", expiry: "2000" }),
  });
  assert.equal(unauthorized.status, 401);

  const invalidToken = await fetch(`${baseUrl}/transfers/authorize`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "request-1",
    },
    body: JSON.stringify({
      token: CONTROLLER,
      from: ALICE,
      to: BOB,
      amount: "1",
      expiry: "2000",
    }),
  });
  assert.equal(invalidToken.status, 400);
  assert.equal(authorizeCalls, 0);

  const valid = await fetch(`${baseUrl}/transfers/authorize`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "request-2",
    },
    body: JSON.stringify({ from: ALICE, to: BOB, amount: "1", expiry: "2000" }),
  });
  assert.equal(valid.status, 201);
  assert.equal(authorizeCalls, 1);
});

test("service-level reconciliation and split planning are idempotent", async () => {
  const { database, service } = createServiceFixture();
  const blockHash = `0x${"a".repeat(64)}` as Hash;
  const transactionHash = `0x${"b".repeat(64)}` as Hash;
  const authorizationId = `0x${"d".repeat(64)}` as Hash;
  database.seedReconciledBalance({ holder: ALICE, balance: 1_000n, frozenAmount: 0n, addressFrozen: false });
  database.seedReconciledBalance({ holder: BOB, balance: 0n, frozenAmount: 0n, addressFrozen: false });
  database.upsertAuthorization({
    id: authorizationId,
    token: TOKEN,
    from: ALICE,
    to: BOB,
    amount: 100n,
    expiry: 5_000n,
    status: "valid",
    transactionHash: null,
  });

  const batch: ReconciliationBatch = {
    currentHeadBlock: 20,
    currentTimestamp: 1_000n,
    canonicalBlockHashes: { "10": blockHash },
    events: [
      {
        kind: "transfer",
        blockNumber: 10,
        blockHash,
        transactionHash,
        logIndex: 0,
        token: TOKEN,
        from: ALICE,
        to: BOB,
        amount: 100n,
      },
    ],
  };

  const first = await service.reconcile(batch, "reconcile-service-1");
  assert.equal(first.httpStatus, 200);
  assert.equal((first.body.appliedEvents as string[]).length, 1);
  assert.deepEqual(first.body.discrepancies, []);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getAuthorization(authorizationId)?.status, "consumed");

  const replay = await service.reconcile(batch, "reconcile-service-1");
  assert.deepEqual(replay, first);

  await assert.rejects(
    () => service.reconcile({ ...batch, currentHeadBlock: 21 }, "reconcile-service-1"),
    (error: unknown) =>
      error instanceof ApiError &&
      error.httpStatus === 409 &&
      error.code === "idempotency_conflict",
  );

  const newKeyReplay = await service.reconcile(batch, "reconcile-service-2");
  assert.equal(newKeyReplay.httpStatus, 200);
  assert.deepEqual(newKeyReplay.body.appliedEvents, []);
  assert.equal(database.getReconciledBalance(ALICE), 900n);

  const holders = [
    { holder: ALICE, balance: 2n },
    { holder: BOB, balance: 1n },
  ];
  const plan = await service.planSplit(holders, 3n, 2n, "split-service-1");
  assert.equal(plan.httpStatus, 200);
  assert.equal(plan.body.oldSupply, "3");
  assert.equal(plan.body.totalMintedTokens, "4");
  const entitlements = plan.body.entitlements as Array<{
    holder: string;
    mintedTokens: string;
    fractionalEntitlement: string;
  }>;
  assert.equal(entitlements[0]?.mintedTokens, "3");
  assert.equal(entitlements[1]?.fractionalEntitlement, "1/2");

  const planReplay = await service.planSplit(holders, 3n, 2n, "split-service-1");
  assert.deepEqual(planReplay, plan);

  await assert.rejects(
    () => service.planSplit(holders, 1n, 1n, "split-service-1"),
    (error: unknown) =>
      error instanceof ApiError &&
      error.httpStatus === 409 &&
      error.code === "idempotency_conflict",
  );

  await assert.rejects(
    () =>
      service.planSplit(
        [
          { holder: ALICE, balance: 1n },
          { holder: ALICE, balance: 2n },
        ],
        3n,
        2n,
        "split-service-duplicate",
      ),
    (error: unknown) =>
      error instanceof ApiError &&
      error.httpStatus === 400 &&
      error.code === "invalid_split",
  );
  database.close();
});

test("HTTP API exposes reconciliation and split planning with auth and idempotency", async (t) => {
  const { database, service } = createServiceFixture();
  const blockHash = `0x${"a".repeat(64)}` as Hash;
  const transactionHash = `0x${"b".repeat(64)}` as Hash;
  const authorizationId = `0x${"d".repeat(64)}` as Hash;
  database.seedReconciledBalance({ holder: ALICE, balance: 1_000n, frozenAmount: 0n, addressFrozen: false });
  database.seedReconciledBalance({ holder: BOB, balance: 0n, frozenAmount: 0n, addressFrozen: false });
  database.upsertAuthorization({
    id: authorizationId,
    token: TOKEN,
    from: ALICE,
    to: BOB,
    amount: 100n,
    expiry: 5_000n,
    status: "valid",
    transactionHash: null,
  });

  const config: PartBConfig = {
    rpcUrl: "http://127.0.0.1:8545",
    chainId: 31337,
    tokenAddress: TOKEN,
    authorizationModuleAddress: CONTROLLER,
    controllerAddress: CONTROLLER,
    minterAddress: MINTER,
    backendPrivateKey: `0x${"1".repeat(64)}`,
    minterPrivateKey: `0x${"2".repeat(64)}`,
    apiKey: API_KEY,
    databasePath: ":memory:",
    journalDirectory: ".",
    confirmationDepth: 1,
    port: 0,
    feeMode: "eip1559",
  };
  const api = createApiServer({
    config,
    service,
    checkRpc: async () => 31337,
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      api.close((error) => (error ? reject(error) : resolve()));
    });
    database.close();
  });
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { chainId: number }).chainId, 31337);

  const splitBody = {
    token: TOKEN,
    numerator: "3",
    denominator: "2",
    holders: [
      { holder: ALICE, balance: "2" },
      { holder: BOB, balance: "1" },
    ],
  };

  const missingKey = await fetch(`${baseUrl}/splits/plan`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(splitBody),
  });
  assert.equal(missingKey.status, 400);

  const missingAuth = await fetch(`${baseUrl}/splits/plan`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "http-split-no-auth",
    },
    body: JSON.stringify(splitBody),
  });
  assert.equal(missingAuth.status, 401);

  const split = await fetch(`${baseUrl}/splits/plan`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-split-1",
    },
    body: JSON.stringify(splitBody),
  });
  assert.equal(split.status, 200);
  const splitJson = (await split.json()) as {
    oldSupply: string;
    totalMintedTokens: string;
    entitlements: Array<{ mintedTokens: string; fractionalEntitlement: string }>;
  };
  assert.equal(splitJson.oldSupply, "3");
  assert.equal(splitJson.totalMintedTokens, "4");
  assert.equal(splitJson.entitlements[1]?.fractionalEntitlement, "1/2");

  const splitReplay = await fetch(`${baseUrl}/splits/plan`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-split-1",
    },
    body: JSON.stringify(splitBody),
  });
  assert.deepEqual(await splitReplay.json(), splitJson);

  const splitConflict = await fetch(`${baseUrl}/splits/plan`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-split-1",
    },
    body: JSON.stringify({ ...splitBody, numerator: "1" }),
  });
  assert.equal(splitConflict.status, 409);
  assert.equal(
    ((await splitConflict.json()) as { error: { code: string } }).error.code,
    "idempotency_conflict",
  );

  const duplicateHolders = await fetch(`${baseUrl}/splits/plan`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-split-duplicate",
    },
    body: JSON.stringify({
      ...splitBody,
      holders: [
        { holder: ALICE, balance: "1" },
        { holder: ALICE, balance: "2" },
      ],
    }),
  });
  assert.equal(duplicateHolders.status, 400);
  assert.equal(
    ((await duplicateHolders.json()) as { error: { code: string } }).error.code,
    "invalid_split",
  );

  const reconciliationBody = {
    token: TOKEN,
    currentHeadBlock: 20,
    currentTimestamp: "1000",
    canonicalBlockHashes: { "10": blockHash },
    events: [
      {
        kind: "transfer",
        blockNumber: 10,
        blockHash,
        transactionHash,
        logIndex: 0,
        token: TOKEN,
        from: ALICE,
        to: BOB,
        amount: "100",
      },
    ],
  };

  const reconciliationMissingKey = await fetch(`${baseUrl}/reconciliation/run`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(reconciliationBody),
  });
  assert.equal(reconciliationMissingKey.status, 400);

  const reconciliation = await fetch(`${baseUrl}/reconciliation/run`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-reconcile-1",
    },
    body: JSON.stringify(reconciliationBody),
  });
  assert.equal(reconciliation.status, 200);
  const reconciliationJson = (await reconciliation.json()) as {
    runId: string;
    appliedEvents: string[];
    discrepancies: unknown[];
  };
  assert.equal(typeof reconciliationJson.runId, "string");
  assert.equal(reconciliationJson.appliedEvents.length, 1);
  assert.deepEqual(reconciliationJson.discrepancies, []);
  assert.equal(database.getReconciledBalance(ALICE), 900n);
  assert.equal(database.getReconciledBalance(BOB), 100n);
  assert.equal(database.getAuthorization(authorizationId)?.status, "consumed");

  const reconciliationReplay = await fetch(`${baseUrl}/reconciliation/run`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-reconcile-1",
    },
    body: JSON.stringify(reconciliationBody),
  });
  assert.deepEqual(await reconciliationReplay.json(), reconciliationJson);

  const wrongToken = await fetch(`${baseUrl}/reconciliation/run`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "http-reconcile-wrong-token",
    },
    body: JSON.stringify({ ...reconciliationBody, token: CONTROLLER }),
  });
  assert.equal(wrongToken.status, 400);
  assert.equal(
    ((await wrongToken.json()) as { error: { code: string } }).error.code,
    "invalid_token",
  );
});
