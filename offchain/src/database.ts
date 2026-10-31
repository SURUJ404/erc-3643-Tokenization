import { DatabaseSync } from "node:sqlite";
import type { Address, Hash } from "viem";
import {
  IdempotencyConflictError,
  type AuthorizationRecord,
  type AuthorizationStatus,
  type IssuanceRecord,
  type OperationRecord,
} from "./partb-types.js";

export interface OperationReservation {
  record: OperationRecord;
  created: boolean;
}

export type IssuanceReservation =
  | { status: "created"; record: IssuanceRecord }
  | { status: "existing"; record: IssuanceRecord }
  | { status: "conflict"; record: IssuanceRecord };

export interface ReconciliationEventRecord {
  eventKey: string;
  blockNumber: number;
  blockHash: Hash;
  transactionHash: Hash;
  logIndex: number;
  kind: string;
  token: Address | null;
  from: Address | null;
  to: Address | null;
  holder: Address | null;
  amount: bigint | null;
  issuanceId: Hash | null;
  authorizationId: Hash | null;
  agentOperation: boolean;
  finalized: boolean;
  canonical: boolean;
  effect: unknown;
  createdAt: string;
  updatedAt: string;
  revertedAt: string | null;
}

export interface ReconciliationEventInput {
  eventKey: string;
  blockNumber: number;
  blockHash: Hash;
  transactionHash: Hash;
  logIndex: number;
  kind: string;
  token: Address | null;
  from: Address | null;
  to: Address | null;
  holder: Address | null;
  amount: bigint | null;
  issuanceId: Hash | null;
  authorizationId: Hash | null;
  agentOperation: boolean;
  effectJson: string | null;
}

export interface ReconciledBalanceRecord {
  holder: Address;
  balance: bigint;
  frozenAmount: bigint;
  addressFrozen: boolean;
  observedBalance: bigint | null;
  observedFrozenAmount: bigint | null;
  observedAddressFrozen: boolean | null;
  observedBlockNumber: number | null;
  observedBlockHash: Hash | null;
  observedTransactionHash: Hash | null;
  updatedAt: string;
}

export interface ReconciledBalanceInput {
  holder: Address;
  balance: bigint;
  frozenAmount: bigint;
  addressFrozen: boolean;
  observedBalance?: bigint | null;
  observedFrozenAmount?: bigint | null;
  observedAddressFrozen?: boolean | null;
  observedBlockNumber?: number | null;
  observedBlockHash?: Hash | null;
  observedTransactionHash?: Hash | null;
}

export interface ObservedBalanceInput {
  observedBalance: bigint;
  observedFrozenAmount: bigint;
  observedAddressFrozen: boolean;
  observedBlockNumber: number | null;
  observedBlockHash: Hash | null;
  observedTransactionHash: Hash | null;
}

export interface CanonicalBlockRecord {
  blockNumber: number;
  blockHash: Hash;
  updatedAt: string;
}

export interface DiscrepancyRecord {
  id: number;
  runId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

type SqlRow = Record<string, unknown>;

export class PartBDatabase {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS idempotency_operations (
        operation TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'failed')),
        result_json TEXT,
        transaction_nonce INTEGER,
        transaction_hash TEXT,
        raw_transaction TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (operation, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS transfer_authorizations (
        authorization_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        amount TEXT NOT NULL,
        expiry TEXT NOT NULL,
        epoch TEXT NOT NULL DEFAULT '0',
        status TEXT NOT NULL CHECK (
          status IN ('valid', 'expired', 'revoked', 'consumed', 'revoked-all', 'unknown')
        ),
        transaction_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS transfer_authorizations_status_expiry
        ON transfer_authorizations(status, expiry);
      CREATE INDEX IF NOT EXISTS transfer_authorizations_tuple
        ON transfer_authorizations(token, sender, recipient, amount);

      CREATE TABLE IF NOT EXISTS issuance_requests (
        issuance_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        recipient TEXT NOT NULL,
        amount TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed')),
        transaction_hash TEXT,
        block_number INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS issuance_requests_status
        ON issuance_requests(status, updated_at);

      CREATE TABLE IF NOT EXISTS reconciliation_events (
        event_key TEXT PRIMARY KEY,
        block_number INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        transaction_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'unknown',
        token TEXT,
        from_address TEXT,
        to_address TEXT,
        holder TEXT,
        amount TEXT,
        issuance_id TEXT,
        authorization_id TEXT,
        agent_operation INTEGER NOT NULL DEFAULT 0,
        finalized INTEGER NOT NULL DEFAULT 0,
        canonical INTEGER NOT NULL DEFAULT 1,
        effect_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT,
        reverted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS reconciliation_events_block
        ON reconciliation_events(block_number, log_index);
      CREATE INDEX IF NOT EXISTS reconciliation_events_issuance
        ON reconciliation_events(issuance_id);
      CREATE INDEX IF NOT EXISTS reconciliation_events_holder
        ON reconciliation_events(holder);

      CREATE TABLE IF NOT EXISTS reconciled_balances (
        holder TEXT PRIMARY KEY,
        balance TEXT NOT NULL,
        frozen_amount TEXT NOT NULL,
        address_frozen INTEGER NOT NULL DEFAULT 0,
        observed_balance TEXT,
        observed_frozen_amount TEXT,
        observed_address_frozen INTEGER,
        observed_block_number INTEGER,
        observed_block_hash TEXT,
        observed_transaction_hash TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS canonical_blocks (
        block_number INTEGER PRIMARY KEY,
        block_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reconciliation_discrepancies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, type, payload_json)
      );
      CREATE INDEX IF NOT EXISTS reconciliation_discrepancies_run
        ON reconciliation_discrepancies(run_id);
    `);
    this.migrateReconciliationSchema();
  }

  /**
   * Runs a synchronous group of writes atomically. The callback must not return a
   * Promise: the commit happens as soon as it returns.
   */
  runInTransaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = operation();
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
    try {
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
    return result;
  }

  reserveOperation(operation: string, key: string, requestHash: Hash): OperationReservation {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getOperation(operation, key);
      if (current) {
        if (current.requestHash !== requestHash) {
          throw new IdempotencyConflictError();
        }
        this.db.exec("COMMIT");
        return { record: current, created: false };
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO idempotency_operations
            (operation, idempotency_key, request_hash, status, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', ?, ?)`,
        )
        .run(operation, key, requestHash, now, now);
      this.db.exec("COMMIT");
      return {
        created: true,
        record: {
          operation,
          idempotencyKey: key,
          requestHash,
          status: "pending",
          result: null,
          transactionNonce: null,
          transactionHash: null,
          rawTransaction: null,
          createdAt: now,
          updatedAt: now,
        },
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getOperation(operation: string, key: string): OperationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT operation, idempotency_key, request_hash, status, result_json,
                transaction_nonce, transaction_hash, raw_transaction, created_at, updated_at
         FROM idempotency_operations WHERE operation = ? AND idempotency_key = ?`,
      )
      .get(operation, key) as SqlRow | undefined;
    if (!row) {
      return undefined;
    }
    return {
      operation: String(row.operation),
      idempotencyKey: String(row.idempotency_key),
      requestHash: String(row.request_hash) as Hash,
      status: row.status as OperationRecord["status"],
      result: row.result_json === null ? null : JSON.parse(String(row.result_json)),
      transactionNonce: row.transaction_nonce === null ? null : Number(row.transaction_nonce),
      transactionHash: row.transaction_hash === null ? null : String(row.transaction_hash) as Hash,
      rawTransaction: row.raw_transaction === null ? null : String(row.raw_transaction) as `0x${string}`,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  setOperationResult(
    operation: string,
    key: string,
    status: "complete" | "failed",
    result: unknown,
  ): void {
    this.db
      .prepare(
        `UPDATE idempotency_operations
         SET status = ?, result_json = ?, updated_at = ?
         WHERE operation = ? AND idempotency_key = ?`,
      )
      .run(status, JSON.stringify(result), new Date().toISOString(), operation, key);
  }

  setOperationContext(operation: string, key: string, context: unknown): void {
    this.db
      .prepare(
        `UPDATE idempotency_operations
         SET result_json = ?, updated_at = ?
         WHERE operation = ? AND idempotency_key = ? AND status = 'pending'`,
      )
      .run(JSON.stringify(context), new Date().toISOString(), operation, key);
  }

  setOperationTransaction(
    operation: string,
    key: string,
    transaction: { nonce: number; hash: Hash; rawTransaction: `0x${string}` },
  ): void {
    this.db
      .prepare(
        `UPDATE idempotency_operations
         SET transaction_nonce = ?, transaction_hash = ?, raw_transaction = ?, updated_at = ?
         WHERE operation = ? AND idempotency_key = ? AND status = 'pending'`,
      )
      .run(
        transaction.nonce,
        transaction.hash,
        transaction.rawTransaction,
        new Date().toISOString(),
        operation,
        key,
      );
  }

  upsertAuthorization(
    record: Omit<AuthorizationRecord, "createdAt" | "updatedAt" | "epoch"> & {
      epoch?: bigint;
    },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO transfer_authorizations
          (authorization_id, token, sender, recipient, amount, expiry, epoch, status,
           transaction_hash, created_at, updated_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(authorization_id) DO UPDATE SET
           status = excluded.status,
           epoch = excluded.epoch,
           transaction_hash = COALESCE(excluded.transaction_hash, transfer_authorizations.transaction_hash),
           updated_at = excluded.updated_at,
           revoked_at = CASE WHEN excluded.status IN ('revoked', 'revoked-all')
             THEN COALESCE(transfer_authorizations.revoked_at, excluded.updated_at)
             ELSE transfer_authorizations.revoked_at END`,
      )
      .run(
        record.id,
        record.token,
        record.from,
        record.to,
        record.amount.toString(),
        record.expiry.toString(),
        (record.epoch ?? 0n).toString(),
        record.status,
        record.transactionHash,
        now,
        now,
        record.status === "revoked" || record.status === "revoked-all" ? now : null,
      );
  }

  getAuthorization(id: Hash): AuthorizationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT authorization_id, token, sender, recipient, amount, expiry, epoch, status,
                transaction_hash, created_at, updated_at
         FROM transfer_authorizations WHERE authorization_id = ?`,
      )
      .get(id) as SqlRow | undefined;
    return row ? mapAuthorization(row) : undefined;
  }

  listAuthorizations(): AuthorizationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT authorization_id, token, sender, recipient, amount, expiry, epoch, status,
                transaction_hash, created_at, updated_at
         FROM transfer_authorizations
         ORDER BY created_at ASC, authorization_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapAuthorization);
  }

  findAuthorization(
    token: Address,
    from: Address,
    to: Address,
    amount: bigint,
  ): AuthorizationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT authorization_id, token, sender, recipient, amount, expiry, epoch, status,
                transaction_hash, created_at, updated_at
         FROM transfer_authorizations
         WHERE lower(token) = lower(?) AND lower(sender) = lower(?)
           AND lower(recipient) = lower(?) AND amount = ?
         ORDER BY CASE WHEN status = 'valid' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 1`,
      )
      .get(token, from, to, amount.toString()) as SqlRow | undefined;
    return row ? mapAuthorization(row) : undefined;
  }

  setAuthorizationStatus(id: Hash, status: AuthorizationStatus): void {
    this.db
      .prepare(
        `UPDATE transfer_authorizations SET status = ?, updated_at = ?
         WHERE authorization_id = ?`,
      )
      .run(status, new Date().toISOString(), id);
  }

  /**
   * Marks every still-outstanding authorization created before `epoch` as revoked.
   * The token increments its epoch on `revokeAll`, so records whose epoch is lower
   * are invalid on-chain even if no per-authorization event was observed.
   */
  revokeAuthorizationsBeforeEpoch(token: Address, epoch: bigint): number {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE transfer_authorizations
         SET status = 'revoked-all', updated_at = ?,
             revoked_at = COALESCE(revoked_at, ?)
         WHERE lower(token) = lower(?)
           AND CAST(epoch AS INTEGER) < ?
           AND status NOT IN ('consumed', 'revoked', 'revoked-all')`,
      )
      .run(now, now, token, epoch.toString());
    return Number(result.changes);
  }

  getIssuance(id: Hash): IssuanceRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT issuance_id, token, recipient, amount, payload_hash, status,
                transaction_hash, block_number, attempts, error_code, created_at, updated_at
         FROM issuance_requests WHERE issuance_id = ?`,
      )
      .get(id) as SqlRow | undefined;
    return row ? mapIssuance(row) : undefined;
  }

  listIssuances(): IssuanceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT issuance_id, token, recipient, amount, payload_hash, status,
                transaction_hash, block_number, attempts, error_code, created_at, updated_at
         FROM issuance_requests ORDER BY created_at ASC, issuance_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapIssuance);
  }

  listConfirmedIssuances(): IssuanceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT issuance_id, token, recipient, amount, payload_hash, status,
                transaction_hash, block_number, attempts, error_code, created_at, updated_at
         FROM issuance_requests WHERE status = 'confirmed'
         ORDER BY block_number ASC, issuance_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapIssuance);
  }

  reserveIssuance(input: {
    issuanceId: Hash;
    token: Address;
    to: Address;
    amount: bigint;
    payloadHash: Hash;
  }): IssuanceReservation {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getIssuance(input.issuanceId);
      if (existing) {
        const status = existing.payloadHash === input.payloadHash ? "existing" : "conflict";
        this.db.exec("COMMIT");
        return { status, record: existing };
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO issuance_requests
            (issuance_id, token, recipient, amount, payload_hash, status, attempts,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
        )
        .run(
          input.issuanceId,
          input.token,
          input.to,
          input.amount.toString(),
          input.payloadHash,
          now,
          now,
        );
      const record = this.getIssuance(input.issuanceId);
      if (!record) {
        throw new Error("Inserted issuance could not be read back");
      }
      this.db.exec("COMMIT");
      return { status: "created", record };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  updateIssuance(
    id: Hash,
    update: {
      status: IssuanceRecord["status"];
      transactionHash?: Hash | null;
      blockNumber?: number | null;
      errorCode?: string | null;
      incrementAttempts?: boolean;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE issuance_requests SET
          status = ?,
          transaction_hash = COALESCE(?, transaction_hash),
          block_number = COALESCE(?, block_number),
          error_code = ?,
          attempts = attempts + ?,
          updated_at = ?
         WHERE issuance_id = ?`,
      )
      .run(
        update.status,
        update.transactionHash ?? null,
        update.blockNumber ?? null,
        update.errorCode ?? null,
        update.incrementAttempts ? 1 : 0,
        new Date().toISOString(),
        id,
      );
  }

  /**
   * Restores the exact previous issuance linkage. Unlike `updateIssuance`, this
   * writes NULL values instead of using COALESCE, which is required when a reorg
   * reverses a reconciliation-applied confirmation.
   */
  restoreIssuance(
    id: Hash,
    previous: {
      status: IssuanceRecord["status"];
      transactionHash: Hash | null;
      blockNumber: number | null;
      errorCode: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE issuance_requests SET
          status = ?,
          transaction_hash = ?,
          block_number = ?,
          error_code = ?,
          updated_at = ?
         WHERE issuance_id = ?`,
      )
      .run(
        previous.status,
        previous.transactionHash,
        previous.blockNumber,
        previous.errorCode,
        new Date().toISOString(),
        id,
      );
  }

  getReconciliationEvent(eventKey: string): ReconciliationEventRecord | undefined {
    const row = this.db
      .prepare(`${RECONCILIATION_EVENT_SELECT} WHERE event_key = ?`)
      .get(eventKey) as SqlRow | undefined;
    return row ? mapReconciliationEvent(row) : undefined;
  }

  markReconciliationEventProcessed(input: ReconciliationEventInput): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO reconciliation_events
          (event_key, block_number, block_hash, transaction_hash, log_index, kind, token,
           from_address, to_address, holder, amount, issuance_id, authorization_id,
           agent_operation, finalized, canonical, effect_json, created_at, updated_at, reverted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, NULL)
         ON CONFLICT(event_key) DO UPDATE SET
           block_number = excluded.block_number,
           block_hash = excluded.block_hash,
           transaction_hash = excluded.transaction_hash,
           log_index = excluded.log_index,
           kind = excluded.kind,
           token = excluded.token,
           from_address = excluded.from_address,
           to_address = excluded.to_address,
           holder = excluded.holder,
           amount = excluded.amount,
           issuance_id = excluded.issuance_id,
           authorization_id = excluded.authorization_id,
           agent_operation = excluded.agent_operation,
           finalized = 1,
           canonical = 1,
           effect_json = excluded.effect_json,
           updated_at = excluded.updated_at,
           reverted_at = NULL`,
      )
      .run(
        input.eventKey,
        input.blockNumber,
        input.blockHash,
        input.transactionHash,
        input.logIndex,
        input.kind,
        input.token,
        input.from,
        input.to,
        input.holder,
        input.amount === null ? null : input.amount.toString(),
        input.issuanceId,
        input.authorizationId,
        input.agentOperation ? 1 : 0,
        input.effectJson,
        now,
        now,
      );
  }

  markReconciliationEventReverted(eventKey: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE reconciliation_events
         SET finalized = 0, canonical = 0, reverted_at = ?, updated_at = ?
         WHERE event_key = ?`,
      )
      .run(now, now, eventKey);
  }

  listFinalizedReconciliationEvents(blockNumbers?: readonly number[]): ReconciliationEventRecord[] {
    if (blockNumbers !== undefined) {
      if (blockNumbers.length === 0) {
        return [];
      }
      const placeholders = blockNumbers.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `${RECONCILIATION_EVENT_SELECT}
           WHERE finalized = 1 AND block_number IN (${placeholders})
           ORDER BY block_number ASC, log_index ASC, transaction_hash ASC`,
        )
        .all(...blockNumbers) as SqlRow[];
      return rows.map(mapReconciliationEvent);
    }

    const rows = this.db
      .prepare(
        `${RECONCILIATION_EVENT_SELECT}
         WHERE finalized = 1
         ORDER BY block_number ASC, log_index ASC, transaction_hash ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapReconciliationEvent);
  }

  listReconciliationEventsForIssuance(issuanceId: Hash): ReconciliationEventRecord[] {
    const rows = this.db
      .prepare(
        `${RECONCILIATION_EVENT_SELECT}
         WHERE lower(issuance_id) = lower(?)
         ORDER BY block_number ASC, log_index ASC, transaction_hash ASC`,
      )
      .all(issuanceId) as SqlRow[];
    return rows.map(mapReconciliationEvent);
  }

  listFinalizedReconciliationEventsFrom(blockNumber: number): ReconciliationEventRecord[] {
    const rows = this.db
      .prepare(
        `${RECONCILIATION_EVENT_SELECT}
         WHERE finalized = 1 AND block_number >= ?
         ORDER BY block_number ASC, log_index ASC, transaction_hash ASC`,
      )
      .all(blockNumber) as SqlRow[];
    return rows.map(mapReconciliationEvent);
  }

  listFinalizedReconciliationEventsForTransaction(
    transactionHash: Hash,
  ): ReconciliationEventRecord[] {
    const rows = this.db
      .prepare(
        `${RECONCILIATION_EVENT_SELECT}
         WHERE finalized = 1 AND lower(transaction_hash) = lower(?)
         ORDER BY block_number ASC, log_index ASC, transaction_hash ASC`,
      )
      .all(transactionHash) as SqlRow[];
    return rows.map(mapReconciliationEvent);
  }

  upsertCanonicalBlock(blockNumber: number, blockHash: Hash): void {
    this.db
      .prepare(
        `INSERT INTO canonical_blocks (block_number, block_hash, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(block_number) DO UPDATE SET
           block_hash = excluded.block_hash,
           updated_at = excluded.updated_at`,
      )
      .run(blockNumber, blockHash, new Date().toISOString());
  }

  getCanonicalBlock(blockNumber: number): CanonicalBlockRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT block_number, block_hash, updated_at
         FROM canonical_blocks WHERE block_number = ?`,
      )
      .get(blockNumber) as SqlRow | undefined;
    return row ? mapCanonicalBlock(row) : undefined;
  }

  listCanonicalBlocks(): CanonicalBlockRecord[] {
    const rows = this.db
      .prepare(
        `SELECT block_number, block_hash, updated_at
         FROM canonical_blocks ORDER BY block_number ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapCanonicalBlock);
  }

  /**
   * Removes the canonical hash for a block and every descendant. A reorg at block
   * N invalidates all higher blocks even when the replacement batch only mentions N.
   */
  deleteCanonicalBlocksFrom(blockNumber: number): void {
    this.db
      .prepare("DELETE FROM canonical_blocks WHERE block_number >= ?")
      .run(blockNumber);
  }

  insertDiscrepancy(runId: string, type: string, payloadJson: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO reconciliation_discrepancies
          (run_id, type, payload_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(runId, type, payloadJson, new Date().toISOString());
  }

  listDiscrepancies(limit = 100): DiscrepancyRecord[] {
    const bounded = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, run_id, type, payload_json, created_at
         FROM reconciliation_discrepancies
         ORDER BY id DESC LIMIT ?`,
      )
      .all(bounded) as SqlRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      runId: String(row.run_id),
      type: String(row.type),
      payload: JSON.parse(String(row.payload_json)),
      createdAt: String(row.created_at),
    }));
  }

  /**
   * Seeds the expected ledger from the first observation of a holder. Later
   * observations never overwrite the expected side: they are recorded separately
   * and compared by the reconciliation service.
   */
  seedReconciledBalance(input: ReconciledBalanceInput): void {
    const now = new Date().toISOString();
    const observedBalance = input.observedBalance ?? input.balance;
    const observedFrozenAmount = input.observedFrozenAmount ?? input.frozenAmount;
    const observedAddressFrozen = input.observedAddressFrozen ?? input.addressFrozen;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO reconciled_balances
          (holder, balance, frozen_amount, address_frozen,
           observed_balance, observed_frozen_amount, observed_address_frozen,
           observed_block_number, observed_block_hash, observed_transaction_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.holder.toLowerCase(),
        input.balance.toString(),
        input.frozenAmount.toString(),
        input.addressFrozen ? 1 : 0,
        observedBalance.toString(),
        observedFrozenAmount.toString(),
        observedAddressFrozen ? 1 : 0,
        input.observedBlockNumber ?? null,
        input.observedBlockHash ?? null,
        input.observedTransactionHash ?? null,
        now,
      );
  }

  /**
   * Writes the expected ledger side only. Observed snapshot columns are preserved so
   * an outstanding mismatch remains visible until the next observation.
   */
  updateExpectedBalance(
    holder: Address,
    input: { balance: bigint; frozenAmount: bigint; addressFrozen: boolean },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO reconciled_balances
          (holder, balance, frozen_amount, address_frozen, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(holder) DO UPDATE SET
           balance = excluded.balance,
           frozen_amount = excluded.frozen_amount,
           address_frozen = excluded.address_frozen,
           updated_at = excluded.updated_at`,
      )
      .run(
        holder.toLowerCase(),
        input.balance.toString(),
        input.frozenAmount.toString(),
        input.addressFrozen ? 1 : 0,
        now,
      );
  }

  updateObservedBalance(holder: Address, observed: ObservedBalanceInput): void {
    this.db
      .prepare(
        `UPDATE reconciled_balances SET
           observed_balance = ?,
           observed_frozen_amount = ?,
           observed_address_frozen = ?,
           observed_block_number = ?,
           observed_block_hash = ?,
           observed_transaction_hash = ?,
           updated_at = ?
         WHERE lower(holder) = lower(?)`,
      )
      .run(
        observed.observedBalance.toString(),
        observed.observedFrozenAmount.toString(),
        observed.observedAddressFrozen ? 1 : 0,
        observed.observedBlockNumber,
        observed.observedBlockHash,
        observed.observedTransactionHash,
        new Date().toISOString(),
        holder,
      );
  }

  clearObservedBalance(holder: Address): void {
    this.db
      .prepare(
        `UPDATE reconciled_balances SET
           observed_balance = NULL,
           observed_frozen_amount = NULL,
           observed_address_frozen = NULL,
           observed_block_number = NULL,
           observed_block_hash = NULL,
           observed_transaction_hash = NULL,
           updated_at = ?
         WHERE lower(holder) = lower(?)`,
      )
      .run(new Date().toISOString(), holder);
  }

  getReconciledBalanceRecord(holder: Address): ReconciledBalanceRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT holder, balance, frozen_amount, address_frozen,
                observed_balance, observed_frozen_amount, observed_address_frozen,
                observed_block_number, observed_block_hash, observed_transaction_hash,
                updated_at
         FROM reconciled_balances WHERE lower(holder) = lower(?)`,
      )
      .get(holder) as SqlRow | undefined;
    return row ? mapReconciledBalance(row) : undefined;
  }

  getReconciledBalance(holder: Address): bigint | undefined {
    return this.getReconciledBalanceRecord(holder)?.balance;
  }

  listReconciledBalances(): ReconciledBalanceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT holder, balance, frozen_amount, address_frozen,
                observed_balance, observed_frozen_amount, observed_address_frozen,
                observed_block_number, observed_block_hash, observed_transaction_hash,
                updated_at
         FROM reconciled_balances ORDER BY holder ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapReconciledBalance);
  }

  close(): void {
    this.db.close();
  }

  private migrateReconciliationSchema(): void {
    // The reconciliation tables are new in B2, but a database created by an earlier
    // B2 build may already have the original two-column-short versions. ALTER TABLE
    // is additive and never drops existing data.
    this.ensureColumn("reconciliation_events", "kind", "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn("reconciliation_events", "token", "TEXT");
    this.ensureColumn("reconciliation_events", "from_address", "TEXT");
    this.ensureColumn("reconciliation_events", "to_address", "TEXT");
    this.ensureColumn("reconciliation_events", "holder", "TEXT");
    this.ensureColumn("reconciliation_events", "amount", "TEXT");
    this.ensureColumn("reconciliation_events", "issuance_id", "TEXT");
    this.ensureColumn("reconciliation_events", "authorization_id", "TEXT");
    this.ensureColumn("reconciliation_events", "agent_operation", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("reconciliation_events", "canonical", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("reconciliation_events", "effect_json", "TEXT");
    this.ensureColumn("reconciliation_events", "updated_at", "TEXT");
    this.ensureColumn("reconciliation_events", "reverted_at", "TEXT");
    this.ensureColumn("transfer_authorizations", "epoch", "TEXT NOT NULL DEFAULT '0'");

    this.ensureColumn("reconciled_balances", "address_frozen", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("reconciled_balances", "observed_balance", "TEXT");
    this.ensureColumn("reconciled_balances", "observed_frozen_amount", "TEXT");
    this.ensureColumn("reconciled_balances", "observed_address_frozen", "INTEGER");
    this.ensureColumn("reconciled_balances", "observed_block_number", "INTEGER");
    this.ensureColumn("reconciled_balances", "observed_block_hash", "TEXT");
    this.ensureColumn("reconciled_balances", "observed_transaction_hash", "TEXT");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS reconciliation_events_block
        ON reconciliation_events(block_number, log_index);
      CREATE INDEX IF NOT EXISTS reconciliation_events_issuance
        ON reconciliation_events(issuance_id);
      CREATE INDEX IF NOT EXISTS reconciliation_events_holder
        ON reconciliation_events(holder);
    `);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[];
    if (!columns.some((row) => String(row.name) === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // No transaction was active; preserve the original error.
    }
  }
}

const RECONCILIATION_EVENT_SELECT = `SELECT event_key, block_number, block_hash, transaction_hash,
  log_index, kind, token, from_address, to_address, holder, amount, issuance_id,
  authorization_id, agent_operation, finalized, canonical, effect_json, created_at,
  updated_at, reverted_at
  FROM reconciliation_events`;

function mapAuthorization(row: SqlRow): AuthorizationRecord {
  return {
    id: String(row.authorization_id) as Hash,
    token: String(row.token) as Address,
    from: String(row.sender) as Address,
    to: String(row.recipient) as Address,
    amount: BigInt(String(row.amount)),
    expiry: BigInt(String(row.expiry)),
    epoch: row.epoch === undefined || row.epoch === null ? 0n : BigInt(String(row.epoch)),
    status: row.status as AuthorizationStatus,
    transactionHash: row.transaction_hash === null ? null : String(row.transaction_hash) as Hash,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapIssuance(row: SqlRow): IssuanceRecord {
  return {
    issuanceId: String(row.issuance_id) as Hash,
    token: String(row.token) as Address,
    to: String(row.recipient) as Address,
    amount: BigInt(String(row.amount)),
    payloadHash: String(row.payload_hash) as Hash,
    status: row.status as IssuanceRecord["status"],
    transactionHash: row.transaction_hash === null ? null : String(row.transaction_hash) as Hash,
    blockNumber: row.block_number === null ? null : Number(row.block_number),
    attempts: Number(row.attempts),
    errorCode: row.error_code === null ? null : String(row.error_code),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapReconciliationEvent(row: SqlRow): ReconciliationEventRecord {
  return {
    eventKey: String(row.event_key),
    blockNumber: Number(row.block_number),
    blockHash: String(row.block_hash) as Hash,
    transactionHash: String(row.transaction_hash) as Hash,
    logIndex: Number(row.log_index),
    kind: String(row.kind),
    token: row.token === null ? null : String(row.token) as Address,
    from: row.from_address === null ? null : String(row.from_address) as Address,
    to: row.to_address === null ? null : String(row.to_address) as Address,
    holder: row.holder === null ? null : String(row.holder) as Address,
    amount: row.amount === null ? null : BigInt(String(row.amount)),
    issuanceId: row.issuance_id === null ? null : String(row.issuance_id) as Hash,
    authorizationId: row.authorization_id === null ? null : String(row.authorization_id) as Hash,
    agentOperation: Number(row.agent_operation) === 1,
    finalized: Number(row.finalized) === 1,
    canonical: Number(row.canonical) === 1,
    effect: row.effect_json === null ? null : JSON.parse(String(row.effect_json)),
    createdAt: String(row.created_at),
    updatedAt: row.updated_at === null ? String(row.created_at) : String(row.updated_at),
    revertedAt: row.reverted_at === null ? null : String(row.reverted_at),
  };
}

function mapReconciledBalance(row: SqlRow): ReconciledBalanceRecord {
  return {
    holder: String(row.holder) as Address,
    balance: BigInt(String(row.balance)),
    frozenAmount: BigInt(String(row.frozen_amount)),
    addressFrozen: Number(row.address_frozen) === 1,
    observedBalance: row.observed_balance === null ? null : BigInt(String(row.observed_balance)),
    observedFrozenAmount: row.observed_frozen_amount === null
      ? null
      : BigInt(String(row.observed_frozen_amount)),
    observedAddressFrozen: row.observed_address_frozen === null
      ? null
      : Number(row.observed_address_frozen) === 1,
    observedBlockNumber: row.observed_block_number === null ? null : Number(row.observed_block_number),
    observedBlockHash: row.observed_block_hash === null ? null : String(row.observed_block_hash) as Hash,
    observedTransactionHash: row.observed_transaction_hash === null
      ? null
      : String(row.observed_transaction_hash) as Hash,
    updatedAt: String(row.updated_at),
  };
}

function mapCanonicalBlock(row: SqlRow): CanonicalBlockRecord {
  return {
    blockNumber: Number(row.block_number),
    blockHash: String(row.block_hash) as Hash,
    updatedAt: String(row.updated_at),
  };
}
