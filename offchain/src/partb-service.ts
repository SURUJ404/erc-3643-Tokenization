import {
  encodeAbiParameters,
  keccak256,
  stringToHex,
  type Address,
  type Hash,
} from "viem";
import {
  IssuanceSubmitter,
  IssuanceIdConflictError,
  IssuanceTransactionRevertedError,
  SubmissionInProgressError,
  type IssuanceRequest,
} from "./submit-issuance.js";
import { PartBDatabase } from "./database.js";
import {
  type PartAChainPort,
  type OnChainAuthorization,
  type PreparedBackendTransaction,
} from "./parta-chain.js";
import {
  IdempotencyConflictError,
  type AuthorizationStatus,
  type IssuanceRecord,
  type OperationRecord,
} from "./partb-types.js";
import {
  ReconciliationService,
  validateReconciliationBatch,
  type ReconciliationBatch,
} from "./reconciliation.js";
import { planSplit, type SplitHolder, type SplitPlan } from "./split.js";
import { canonicalJson, serializeBigInts } from "./serialization.js";

const UINT256_MAX = (1n << 256n) - 1n;

export class ApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface StoredOperationResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

export interface AuthorizationInput {
  from: Address;
  to: Address;
  amount: bigint;
  expiry: bigint;
}

export interface IssuanceInput {
  issuanceId: Hash;
  to: Address;
  amount: bigint;
}

export class PartBService {
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly chain: PartAChainPort,
    private readonly database: PartBDatabase,
    private readonly submitter: IssuanceSubmitter,
    private readonly confirmationDepth: number,
    private readonly reconciliation: ReconciliationService = new ReconciliationService(
      database,
      confirmationDepth,
    ),
  ) {}

  async authorize(
    input: AuthorizationInput,
    idempotencyKey: string,
  ): Promise<StoredOperationResult> {
    return this.serializeMutation(() => this.authorizeLocked(input, idempotencyKey));
  }

  private async authorizeLocked(
    input: AuthorizationInput,
    idempotencyKey: string,
  ): Promise<StoredOperationResult> {
    const operation = "authorize";
    const requestHash = hashRequest([
      this.chain.tokenAddress,
      input.from,
      input.to,
      input.amount.toString(),
      input.expiry.toString(),
    ]);
    const authorizationId = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "string" }],
        [this.chain.backendAddress, idempotencyKey],
      ),
    );
    const reservation = this.reserve(operation, idempotencyKey, requestHash);
    const replay = this.replay(reservation.record);
    if (replay) {
      return replay;
    }

    const operationRecord = this.database.getOperation(operation, idempotencyKey);
    if (!operationRecord?.rawTransaction) {
      if (!(await this.chain.isVerified(input.from))) {
        return this.fail(
          operation,
          idempotencyKey,
          422,
          "sender_not_verified",
          "Sender is not verified in the T-REX Identity Registry",
        );
      }
      if (!(await this.chain.isVerified(input.to))) {
        return this.fail(
          operation,
          idempotencyKey,
          422,
          "recipient_not_verified",
          "Recipient is not verified in the T-REX Identity Registry",
        );
      }
      if (input.expiry <= (await this.chain.currentTimestamp())) {
        return this.fail(
          operation,
          idempotencyKey,
          422,
          "invalid_expiry",
          "Expiry must be later than the current chain timestamp",
        );
      }
    }

    const authorizationEpoch = await this.chain.tokenEpoch();
    this.database.upsertAuthorization({
      id: authorizationId,
      token: this.chain.tokenAddress,
      from: input.from,
      to: input.to,
      amount: input.amount,
      expiry: input.expiry,
      epoch: authorizationEpoch,
      status: "unknown",
      transactionHash: null,
    });

    let current = await this.chain.readAuthorization(authorizationId);
    if (current && !sameAuthorization(current, input, this.chain.tokenAddress)) {
      return this.fail(
        operation,
        idempotencyKey,
        409,
        "authorization_id_conflict",
        "Authorization id is already bound to different parameters",
      );
    }

    if (!current) {
      let transaction: PreparedBackendTransaction | undefined;
      try {
        transaction = await this.prepareOperation(
          operation,
          idempotencyKey,
          (persist) =>
            this.chain.prepareAuthorization(
              authorizationId,
              input.from,
              input.to,
              input.amount,
              input.expiry,
              persist,
            ),
        );
      } catch (error) {
        current = await this.chain.readAuthorization(authorizationId);
        if (current && !sameAuthorization(current, input, this.chain.tokenAddress)) {
          return this.fail(
            operation,
            idempotencyKey,
            409,
            "authorization_id_conflict",
            "Authorization id is already bound to different parameters",
          );
        }
        if (!current) {
          if (isContractExecutionRevert(error)) {
            return this.fail(
              operation,
              idempotencyKey,
              422,
              "blockchain_revert",
              "Authorization transaction could not be prepared because the contract rejected it",
            );
          }
          throw error;
        }
      }

      if (transaction) {
        this.database.upsertAuthorization({
          id: authorizationId,
          token: this.chain.tokenAddress,
          from: input.from,
          to: input.to,
          amount: input.amount,
          expiry: input.expiry,
          epoch: authorizationEpoch,
          status: "unknown",
          transactionHash: transaction.hash,
        });
        try {
          const receipt = await this.broadcastAndWait(transaction);
          if (receipt.status === "reverted") {
            current = await this.chain.readAuthorization(authorizationId);
            if (!current) {
              return this.fail(
                operation,
                idempotencyKey,
                422,
                "blockchain_revert",
                "Authorization transaction reverted",
              );
            }
          }
        } catch {
          current = await this.chain.readAuthorization(authorizationId);
          if (!current) {
            return this.pending(
              operation,
              idempotencyKey,
              "authorization_confirmation_pending",
              "Authorization transaction was submitted but is not yet confirmed",
              { authorizationId },
            );
          }
        }
      }
    }

    current = await this.chain.readAuthorization(authorizationId);
    if (!current || !sameAuthorization(current, input, this.chain.tokenAddress)) {
      return this.pending(
        operation,
        idempotencyKey,
        "authorization_confirmation_pending",
        "Authorization is not yet visible on-chain",
        { authorizationId },
      );
    }

    const operationTransaction = this.database.getOperation(operation, idempotencyKey);
    if (operationTransaction?.transactionHash) {
      try {
        await this.chain.waitForTransaction(
          operationTransaction.transactionHash,
          this.confirmationDepth,
        );
      } catch {
        return this.pending(
          operation,
          idempotencyKey,
          "authorization_confirmation_pending",
          "Authorization is visible but has not reached the configured confirmation depth",
          { authorizationId },
        );
      }
    }

    const status = await this.authorizationStatus(current, authorizationId);
    const saved = this.database.getAuthorization(authorizationId);
    this.database.upsertAuthorization({
      id: authorizationId,
      token: current.token,
      from: current.from,
      to: current.to,
      amount: current.amount,
      expiry: current.expiry,
      epoch: current.epoch,
      status,
      transactionHash: saved?.transactionHash ?? null,
    });
    return this.complete(operation, idempotencyKey, 201, {
      authorizationId,
      token: current.token,
      from: current.from,
      to: current.to,
      amount: current.amount.toString(),
      expiry: current.expiry.toString(),
      status,
      transactionHash: saved?.transactionHash ?? null,
    });
  }

  async revoke(id: Hash, idempotencyKey: string): Promise<StoredOperationResult> {
    return this.serializeMutation(() => this.revokeLocked(id, idempotencyKey));
  }

  private async revokeLocked(id: Hash, idempotencyKey: string): Promise<StoredOperationResult> {
    const operation = "revoke";
    const requestHash = hashRequest([id]);
    const reservation = this.reserve(operation, idempotencyKey, requestHash);
    const replay = this.replay(reservation.record);
    if (replay) {
      return replay;
    }

    let authorization = await this.chain.readAuthorization(id);
    if (!authorization) {
      return this.fail(operation, idempotencyKey, 404, "authorization_not_found", "Authorization was not found on-chain");
    }
    let status = await this.authorizationStatus(authorization, id);
    if (status === "consumed") {
      return this.fail(operation, idempotencyKey, 409, "authorization_consumed", "Consumed authorization cannot be revoked");
    }
    if (status === "revoked" || status === "revoked-all") {
      const saved = this.database.getOperation(operation, idempotencyKey);
      if (saved?.transactionHash) {
        try {
          await this.chain.waitForTransaction(saved.transactionHash, this.confirmationDepth);
        } catch {
          return this.pending(
            operation,
            idempotencyKey,
            "revocation_pending",
            "Revocation state is visible but the operation has not reached the configured confirmation depth",
          );
        }
      }
      return this.complete(operation, idempotencyKey, 200, { authorizationId: id, status });
    }

    let transaction: PreparedBackendTransaction;
    try {
      transaction = await this.prepareOperation(
        operation,
        idempotencyKey,
        (persist) => this.chain.prepareRevoke(id, persist),
      );
    } catch (error) {
      authorization = await this.chain.readAuthorization(id);
      if (authorization) {
        status = await this.authorizationStatus(authorization, id);
        if (status === "consumed") {
          return this.fail(operation, idempotencyKey, 409, "authorization_consumed", "Transfer consumed the authorization before revocation");
        }
        if (status === "revoked" || status === "revoked-all") {
          const saved = this.database.getOperation(operation, idempotencyKey);
          if (saved?.transactionHash) {
            try {
              await this.chain.waitForTransaction(saved.transactionHash, this.confirmationDepth);
            } catch {
              return this.pending(
                operation,
                idempotencyKey,
                "revocation_pending",
                "Revocation state is visible but the operation has not reached the configured confirmation depth",
              );
            }
          }
          return this.complete(operation, idempotencyKey, 200, { authorizationId: id, status });
        }
      }
      if (isContractExecutionRevert(error)) {
        return this.fail(
          operation,
          idempotencyKey,
          422,
          "blockchain_revert",
          "Authorization revocation transaction was rejected by the contract",
        );
      }
      throw error;
    }

    this.persistAuthorizationSnapshot(id, authorization, status, transaction.hash);
    try {
      const receipt = await this.broadcastAndWait(transaction);
      authorization = await this.chain.readAuthorization(id);
      if (receipt.status === "reverted") {
        status = authorization ? await this.authorizationStatus(authorization, id) : "unknown";
        if (status === "consumed") {
          return this.fail(operation, idempotencyKey, 409, "authorization_consumed", "Transfer consumed the authorization before revocation");
        }
        if (status !== "revoked" && status !== "revoked-all") {
          return this.fail(operation, idempotencyKey, 422, "blockchain_revert", "Authorization revocation transaction reverted");
        }
      }
    } catch {
      authorization = await this.chain.readAuthorization(id);
      if (authorization) {
        status = await this.authorizationStatus(authorization, id);
        if (status === "consumed") {
          return this.fail(operation, idempotencyKey, 409, "authorization_consumed", "Transfer consumed the authorization before revocation");
        }
        if (status === "revoked" || status === "revoked-all") {
          const saved = this.database.getOperation(operation, idempotencyKey);
          if (saved?.transactionHash) {
            try {
              await this.chain.waitForTransaction(saved.transactionHash, this.confirmationDepth);
            } catch {
              return this.pending(
                operation,
                idempotencyKey,
                "revocation_pending",
                "Revocation state is visible but the operation has not reached the configured confirmation depth",
              );
            }
          }
          return this.complete(operation, idempotencyKey, 200, { authorizationId: id, status });
        }
      }
      return this.pending(
        operation,
        idempotencyKey,
        "revocation_pending",
        "Revocation transaction is awaiting inclusion or confirmations",
      );
    }

    authorization = await this.chain.readAuthorization(id);
    if (!authorization) {
      return this.pending(operation, idempotencyKey, "revocation_pending", "Authorization state is not yet available");
    }
    status = await this.authorizationStatus(authorization, id);
    if (status !== "revoked" && status !== "revoked-all") {
      return this.pending(operation, idempotencyKey, "revocation_pending", "Revocation is not yet reflected on-chain");
    }
    this.persistAuthorizationSnapshot(id, authorization, status, null);
    return this.complete(operation, idempotencyKey, 200, { authorizationId: id, status });
  }

  async revokeAll(idempotencyKey: string): Promise<StoredOperationResult> {
    return this.serializeMutation(() => this.revokeAllLocked(idempotencyKey));
  }

  private async revokeAllLocked(idempotencyKey: string): Promise<StoredOperationResult> {
    const operation = "revoke-all";
    const requestHash = hashRequest([this.chain.tokenAddress]);
    const reservation = this.reserve(operation, idempotencyKey, requestHash);
    const replay = this.replay(reservation.record);
    if (replay) {
      return replay;
    }

    const storedContext = isRecord(reservation.record.result)
      ? reservation.record.result
      : undefined;
    const context = isRecord(storedContext?.operationContext)
      ? storedContext.operationContext
      : storedContext;
    let expectedEpoch = typeof context?.expectedEpoch === "string"
      ? BigInt(context.expectedEpoch)
      : undefined;
    const currentEpoch = await this.chain.tokenEpoch();
    if (expectedEpoch === undefined) {
      expectedEpoch = currentEpoch + 1n;
      this.database.setOperationContext(operation, idempotencyKey, {
        expectedEpoch: expectedEpoch.toString(),
      });
    }
    if (currentEpoch >= expectedEpoch) {
      const saved = this.database.getOperation(operation, idempotencyKey);
      if (saved?.transactionHash) {
        try {
          await this.chain.waitForTransaction(saved.transactionHash, this.confirmationDepth);
        } catch {
          return this.pending(
            operation,
            idempotencyKey,
            "revoke_all_pending",
            "Revocation state is visible but the operation has not reached the configured confirmation depth",
            { expectedEpoch: expectedEpoch.toString() },
          );
        }
      }
      this.database.revokeAuthorizationsBeforeEpoch(this.chain.tokenAddress, currentEpoch);
      return this.complete(operation, idempotencyKey, 200, {
        token: this.chain.tokenAddress,
        epoch: currentEpoch.toString(),
        status: "revoked-all",
      });
    }

    let transaction: PreparedBackendTransaction;
    try {
      transaction = await this.prepareOperation(
        operation,
        idempotencyKey,
        (persist) => this.chain.prepareRevokeAll(persist),
      );
    } catch (error) {
      if (isContractExecutionRevert(error)) {
        return this.fail(operation, idempotencyKey, 422, "blockchain_revert", "Revoke-all transaction was rejected by the contract");
      }
      throw error;
    }

    try {
      const receipt = await this.broadcastAndWait(transaction);
      const after = await this.chain.tokenEpoch();
      if (receipt.status === "reverted" && after < expectedEpoch) {
        return this.fail(operation, idempotencyKey, 422, "blockchain_revert", "Revoke-all transaction reverted");
      }
      if (after >= expectedEpoch) {
        this.database.revokeAuthorizationsBeforeEpoch(this.chain.tokenAddress, after);
        return this.complete(operation, idempotencyKey, 200, {
          token: this.chain.tokenAddress,
          epoch: after.toString(),
          transactionHash: transaction.hash,
          status: "revoked-all",
        });
      }
    } catch {
      const after = await this.chain.tokenEpoch();
      if (after >= expectedEpoch) {
        const saved = this.database.getOperation(operation, idempotencyKey);
        if (saved?.transactionHash) {
          try {
            await this.chain.waitForTransaction(saved.transactionHash, this.confirmationDepth);
          } catch {
            return this.pending(
              operation,
              idempotencyKey,
              "revoke_all_pending",
              "Revocation state is visible but the operation has not reached the configured confirmation depth",
              { expectedEpoch: expectedEpoch.toString() },
            );
          }
        }
        this.database.revokeAuthorizationsBeforeEpoch(this.chain.tokenAddress, after);
        return this.complete(operation, idempotencyKey, 200, {
          token: this.chain.tokenAddress,
          epoch: after.toString(),
          status: "revoked-all",
        });
      }
      return this.pending(
        operation,
        idempotencyKey,
        "revoke_all_pending",
        "Revoke-all outcome is not yet known; retry this idempotent request",
        { expectedEpoch: expectedEpoch.toString() },
      );
    }
    return this.pending(
      operation,
      idempotencyKey,
      "revoke_all_pending",
      "Revoke-all is not yet reflected on-chain",
      { expectedEpoch: expectedEpoch.toString() },
    );
  }

  async authorizationStatusById(id: Hash): Promise<StoredOperationResult> {
    const authorization = await this.chain.readAuthorization(id);
    if (!authorization) {
      throw new ApiError(404, "authorization_not_found", "Authorization was not found on-chain");
    }
    const status = await this.authorizationStatus(authorization, id);
    const existing = this.database.getAuthorization(id);
    this.database.upsertAuthorization({
      id,
      token: authorization.token,
      from: authorization.from,
      to: authorization.to,
      amount: authorization.amount,
      expiry: authorization.expiry,
      status,
      transactionHash: existing?.transactionHash ?? null,
    });
    return {
      httpStatus: 200,
      body: {
        authorizationId: id,
        token: authorization.token,
        from: authorization.from,
        to: authorization.to,
        amount: authorization.amount.toString(),
        expiry: authorization.expiry.toString(),
        status,
        valid: await this.chain.isAuthorizationValid(id),
        transactionHash: existing?.transactionHash ?? null,
      },
    };
  }

  async issue(
    input: IssuanceInput,
    idempotencyKey: string,
    retryFailed: boolean,
  ): Promise<StoredOperationResult> {
    return this.serializeMutation(() => this.issueLocked(input, idempotencyKey, retryFailed));
  }

  private async issueLocked(
    input: IssuanceInput,
    idempotencyKey: string,
    retryFailed: boolean,
  ): Promise<StoredOperationResult> {
    const operation = "issuance";
    const requestHash = hashRequest([input.issuanceId, this.chain.tokenAddress, input.to, input.amount.toString()]);
    const reservation = this.reserve(operation, idempotencyKey, requestHash);
    const replay = this.replay(reservation.record);
    if (replay) {
      if (replay.body.status === "confirmed" && !(await this.chain.isMinted(input.issuanceId))) {
        throw new ApiError(
          503,
          "issuance_not_confirmed_on_chain",
          "Previously confirmed issuance is not currently present in on-chain state",
        );
      }
      return replay;
    }

    const existingIssuance = this.database.getIssuance(input.issuanceId);
    const alreadyMinted = await this.chain.isMinted(input.issuanceId);
    if (!existingIssuance && alreadyMinted) {
      throw new ApiError(
        503,
        "issuance_record_missing",
        "Issuance is marked minted on-chain but its payload record is missing; refusing to infer payload",
      );
    }
    if (
      existingIssuance &&
      existingIssuance.status !== "confirmed" &&
      alreadyMinted &&
      addressEquals(existingIssuance.token, this.chain.tokenAddress) &&
      addressEquals(existingIssuance.to, input.to) &&
      existingIssuance.amount === input.amount &&
      !(
        existingIssuance.status === "pending" &&
        existingIssuance.transactionHash !== null
      )
    ) {
      // The mint landed but the local record was left pending/failed with no
      // resumable submission (for example the process died before recording the
      // transaction). Resubmitting would produce a conflict or a false failure;
      // repair the record instead. A pending record with a known transaction is
      // left to the submitter so confirmation depth is still enforced.
      this.database.updateIssuance(input.issuanceId, {
        status: "confirmed",
        errorCode: null,
      });
      const repaired = this.database.getIssuance(input.issuanceId);
      if (!repaired) {
        throw new Error("Issuance disappeared from the database after reconciliation");
      }
      return this.complete(
        operation,
        idempotencyKey,
        200,
        this.issuanceResponse(repaired),
      );
    }
    if (
      !alreadyMinted &&
      (!existingIssuance || existingIssuance.status === "failed") &&
      !(await this.chain.isVerified(input.to))
    ) {
      return this.fail(
        operation,
        idempotencyKey,
        422,
        "recipient_not_verified",
        "Issuance recipient is not verified in the T-REX Identity Registry",
      );
    }

    const payloadHash = hashRequest([this.chain.tokenAddress, input.to, input.amount.toString()]);
    const issuanceReservation = this.database.reserveIssuance({
      issuanceId: input.issuanceId,
      token: this.chain.tokenAddress,
      to: input.to,
      amount: input.amount,
      payloadHash,
    });
    if (issuanceReservation.status === "conflict") {
      return this.fail(
        operation,
        idempotencyKey,
        409,
        "issuance_id_conflict",
        "Issuance id is already bound to a different token, recipient, or amount",
      );
    }

    const previous = issuanceReservation.record;
    if (previous.status === "confirmed" && (await this.chain.isMinted(input.issuanceId))) {
      const body = this.issuanceResponse(previous);
      return this.complete(operation, idempotencyKey, 200, body);
    }
    if (previous.status === "confirmed") {
      throw new ApiError(
        503,
        "issuance_not_confirmed_on_chain",
        "Backend record says confirmed but the on-chain minted flag is false",
      );
    }
    const isRetry = previous.status === "failed" && retryFailed;
    if (previous.status === "failed" && !retryFailed) {
      return this.fail(
        operation,
        idempotencyKey,
        409,
        "issuance_retry_requires_new_key",
        "A reverted issuance can be retried with the same payload and a new Idempotency-Key",
      );
    }
    if (isRetry) {
      this.database.updateIssuance(input.issuanceId, {
        status: "pending",
        errorCode: null,
        incrementAttempts: true,
      });
    }

    const request: IssuanceRequest = {
      issuanceId: input.issuanceId,
      to: input.to,
      amount: input.amount,
    };
    let result;
    try {
      result = isRetry
        ? await this.submitter.retryFailedIssuance(request)
        : await this.submitter.submitIssuance(request);
    } catch (error) {
      if (error instanceof IssuanceTransactionRevertedError) {
        this.database.updateIssuance(input.issuanceId, {
          status: "failed",
          errorCode: "blockchain_revert",
        });
        return this.fail(
          operation,
          idempotencyKey,
          422,
          "blockchain_revert",
          "Issuance transaction reverted; the on-chain issuance id remains retryable",
        );
      }
      if (error instanceof IssuanceIdConflictError) {
        return this.fail(
          operation,
          idempotencyKey,
          409,
          "issuance_id_conflict",
          "Issuance id was already submitted with a different payload",
        );
      }
      if (error instanceof SubmissionInProgressError) {
        return this.pending(
          operation,
          idempotencyKey,
          "issuance_submission_pending",
          "Another issuance is still pending; resume it before allocating another minter nonce",
          { blockingIssuanceId: error.issuanceId },
        );
      }
      if (isContractExecutionRevert(error)) {
        this.database.updateIssuance(input.issuanceId, {
          status: "failed",
          errorCode: "contract_revert_before_broadcast",
        });
        return this.fail(
          operation,
          idempotencyKey,
          422,
          "mint_rejected",
          "The configured token rejected this mint before broadcast; correct eligibility and retry with a new Idempotency-Key",
        );
      }
      throw error;
    }
    this.database.updateIssuance(input.issuanceId, {
      status: result.status === "confirmed" ? "confirmed" : "pending",
      transactionHash: result.transactionHash,
      blockNumber: result.status === "confirmed" ? result.blockNumber : null,
      errorCode: null,
    });
    const record = this.database.getIssuance(input.issuanceId);
    if (!record) {
      throw new Error("Issuance disappeared from the database");
    }
    const body = this.issuanceResponse(record);
    if (result.status === "confirmed") {
      return this.complete(operation, idempotencyKey, 200, body);
    }
    return this.pending(
      operation,
      idempotencyKey,
      "issuance_pending",
      "Issuance transaction is awaiting inclusion or confirmations",
      body,
    );
  }

  async issuanceStatus(id: Hash): Promise<StoredOperationResult> {
    const record = this.database.getIssuance(id);
    if (!record) {
      throw new ApiError(404, "issuance_not_found", "Issuance was not found in backend records");
    }
    const minted = await this.chain.isMinted(id);
    if (record.status === "failed" && minted) {
      throw new ApiError(
        503,
        "issuance_state_inconsistent",
        "Issuance is marked failed in backend state but minted on-chain",
      );
    }
    return {
      httpStatus: 200,
      body: {
        ...this.issuanceResponse(record),
        status: record.status === "confirmed" && !minted
          ? "not_minted_on_chain"
          : record.status,
        onChainMinted: minted,
      },
    };
  }

  async holder(address: Address): Promise<StoredOperationResult> {
    const [balance, verified, decimals] = await Promise.all([
      this.chain.balanceOf(address),
      this.chain.isVerified(address),
      this.chain.decimals(),
    ]);
    return {
      httpStatus: 200,
      body: {
        address,
        token: this.chain.tokenAddress,
        balance: balance.toString(),
        decimals,
        verified,
        sourceOfTruth: "on-chain",
      },
    };
  }

  async reconcile(
    batch: ReconciliationBatch,
    idempotencyKey: string,
  ): Promise<StoredOperationResult> {
    return this.serializeMutation(() => this.reconcileLocked(batch, idempotencyKey));
  }

  private async reconcileLocked(
    batch: ReconciliationBatch,
    idempotencyKey: string,
  ): Promise<StoredOperationResult> {
    let normalized: ReconciliationBatch;
    try {
      normalized = validateReconciliationBatch(batch);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new ApiError(400, "invalid_reconciliation_batch", error.message);
      }
      throw error;
    }
    for (const event of normalized.events) {
      if (!addressEquals(event.token, this.chain.tokenAddress)) {
        throw new ApiError(
          400,
          "invalid_token",
          "Reconciliation events must belong to the configured token",
        );
      }
    }

    const operation = "reconciliation";
    const requestHash = hashCanonical([this.chain.tokenAddress, normalized]);
    const reservation = this.reserve(operation, idempotencyKey, requestHash);
    const replay = this.replay(reservation.record);
    if (replay) {
      return replay;
    }

    const result = this.reconciliation.reconcile(normalized);
    const body = serializeBigInts(result) as Record<string, unknown>;
    return this.complete(operation, idempotencyKey, 200, body);
  }

  async planSplit(
    holders: readonly SplitHolder[],
    numerator: bigint,
    denominator: bigint,
    idempotencyKey: string,
  ): Promise<StoredOperationResult> {
    return this.serializeMutation(() =>
      this.planSplitLocked(holders, numerator, denominator, idempotencyKey),
    );
  }

  private async planSplitLocked(
    holders: readonly SplitHolder[],
    numerator: bigint,
    denominator: bigint,
    idempotencyKey: string,
  ): Promise<StoredOperationResult> {
    let plan: SplitPlan;
    try {
      plan = planSplit(holders, numerator, denominator);
    } catch (error) {
      if (error instanceof Error) {
        throw new ApiError(400, "invalid_split", error.message);
      }
      throw error;
    }

    const operation = "split-plan";
    const normalizedHolders = plan.entitlements
      .map((entitlement) => ({
        holder: entitlement.holder,
        balance: entitlement.oldBalance.toString(),
      }))
      .sort((left, right) => left.holder.localeCompare(right.holder));
    const requestHash = hashCanonical([
      this.chain.tokenAddress,
      normalizedHolders,
      numerator.toString(),
      denominator.toString(),
    ]);
    const reservation = this.reserve(operation, idempotencyKey, requestHash);
    const replay = this.replay(reservation.record);
    if (replay) {
      return replay;
    }

    const body = serializeBigInts(plan) as Record<string, unknown>;
    return this.complete(operation, idempotencyKey, 200, body);
  }

  private async authorizationStatus(
    authorization: OnChainAuthorization,
    id: Hash,
  ): Promise<AuthorizationStatus> {
    if (authorization.used) return "consumed";
    if (authorization.revoked) return "revoked";
    if (authorization.epoch !== (await this.chain.tokenEpoch())) return "revoked-all";
    if (authorization.expiry <= (await this.chain.currentTimestamp())) return "expired";
    if (!(await this.chain.isAuthorizationValid(id))) {
      throw new ApiError(
        503,
        "blockchain_state_inconsistent",
        "Authorization fields and validity view disagree; retry after checking the chain",
      );
    }
    return "valid";
  }

  private async prepareOperation(
    operation: string,
    idempotencyKey: string,
    prepare: (
      persist: (transaction: PreparedBackendTransaction) => void,
    ) => Promise<PreparedBackendTransaction>,
  ): Promise<PreparedBackendTransaction> {
    const saved = this.database.getOperation(operation, idempotencyKey);
    if (
      saved?.transactionNonce !== null &&
      saved?.transactionHash &&
      saved.rawTransaction
    ) {
      return {
        nonce: saved.transactionNonce,
        hash: saved.transactionHash,
        rawTransaction: saved.rawTransaction,
      };
    }
    return prepare((transaction) => {
      this.database.setOperationTransaction(operation, idempotencyKey, transaction);
    });
  }

  private async broadcastAndWait(transaction: PreparedBackendTransaction) {
    try {
      await this.chain.broadcastBackendTransaction(transaction.rawTransaction);
    } catch (broadcastError) {
      try {
        return await this.chain.waitForTransaction(transaction.hash, this.confirmationDepth);
      } catch {
        throw broadcastError;
      }
    }
    return this.chain.waitForTransaction(transaction.hash, this.confirmationDepth);
  }

  private persistAuthorizationSnapshot(
    id: Hash,
    authorization: OnChainAuthorization,
    status: AuthorizationStatus,
    transactionHash: Hash | null,
  ): void {
    this.database.upsertAuthorization({
      id,
      token: authorization.token,
      from: authorization.from,
      to: authorization.to,
      amount: authorization.amount,
      expiry: authorization.expiry,
      epoch: authorization.epoch,
      status,
      transactionHash,
    });
  }

  private issuanceResponse(record: IssuanceRecord): Record<string, unknown> {
    return {
      issuanceId: record.issuanceId,
      token: record.token,
      to: record.to,
      amount: record.amount.toString(),
      status: record.status,
      transactionHash: record.transactionHash,
      blockNumber: record.blockNumber,
      attempts: record.attempts,
    };
  }

  private reserve(operation: string, key: string, requestHash: Hash) {
    try {
      return this.database.reserveOperation(operation, key, requestHash);
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        throw new ApiError(409, "idempotency_conflict", error.message);
      }
      throw error;
    }
  }

  private replay(record: OperationRecord): StoredOperationResult | undefined {
    if (record.status === "pending") {
      return undefined;
    }
    if (!isRecord(record.result) || typeof record.result.httpStatus !== "number" || !isRecord(record.result.body)) {
      throw new Error("Persisted idempotency result is malformed");
    }
    return { httpStatus: record.result.httpStatus, body: record.result.body };
  }

  private complete(
    operation: string,
    key: string,
    httpStatus: number,
    body: Record<string, unknown>,
  ): StoredOperationResult {
    const result = { httpStatus, body };
    this.database.setOperationResult(operation, key, "complete", result);
    return result;
  }

  private fail(
    operation: string,
    key: string,
    httpStatus: number,
    code: string,
    message: string,
  ): StoredOperationResult {
    const result = { httpStatus, body: { error: { code, message } } };
    this.database.setOperationResult(operation, key, "failed", result);
    return result;
  }

  private pending(
    operation: string,
    key: string,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ): StoredOperationResult {
    const result: StoredOperationResult = {
      httpStatus: 202,
      body: { status: "pending", error: { code, message }, ...details },
    };
    this.database.setOperationContext(operation, key, {
      ...result,
      operationContext: details,
    });
    return result;
  }

  private serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export function parseAmount(value: unknown): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) {
    throw new ApiError(400, "invalid_amount", "amount must be a positive integer string in token base units");
  }
  const amount = BigInt(value);
  if (amount > UINT256_MAX) {
    throw new ApiError(400, "invalid_amount", "amount exceeds uint256");
  }
  return amount;
}

export function parseBytes32(value: unknown, fieldName: string): Hash {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/i.test(value)) {
    throw new ApiError(400, `invalid_${fieldName}`, `${fieldName} must be a non-zero bytes32 value`);
  }
  return value.toLowerCase() as Hash;
}

function hashRequest(values: string[]): Hash {
  return keccak256(stringToHex(JSON.stringify(values)));
}

function hashCanonical(value: unknown): Hash {
  return keccak256(stringToHex(canonicalJson(value)));
}

function addressEquals(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function isContractExecutionRevert(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (/ContractFunction(Reverted|Execution)Error|ExecutionRevertedError/i.test(error.name)) {
    return true;
  }
  return error.cause instanceof Error && isContractExecutionRevert(error.cause);
}

function sameAuthorization(
  actual: OnChainAuthorization,
  expected: AuthorizationInput,
  token: Address,
): boolean {
  return (
    actual.token.toLowerCase() === token.toLowerCase() &&
    actual.from.toLowerCase() === expected.from.toLowerCase() &&
    actual.to.toLowerCase() === expected.to.toLowerCase() &&
    actual.amount === expected.amount &&
    actual.expiry === expected.expiry
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
