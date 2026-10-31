import type { Address, Hash, Hex } from "viem";
import { confirmationsFor, hashEquals } from "./finality.js";
import type { SubmissionJournal, SubmissionRecord } from "./submission-journal.js";

export interface IssuanceRequest {
  issuanceId: Hash;
  to: Address;
  amount: bigint;
}

export interface PreparedTransaction {
  rawTransaction: Hex;
  transactionHash: Hash;
}

export interface IssuanceReceipt {
  transactionHash: Hash;
  blockNumber: number;
  blockHash: Hash;
  status: "success" | "reverted";
}

export interface IssuanceChain {
  getPendingNonce(): Promise<number>;
  prepareTransaction(request: IssuanceRequest, nonce: number): Promise<PreparedTransaction>;
  broadcastRawTransaction(rawTransaction: Hex): Promise<void>;
  getReceipt(transactionHash: Hash): Promise<IssuanceReceipt | null>;
  getBlockHash(blockNumber: number): Promise<Hash | null>;
  getHeadBlock(): Promise<number>;
}

export class BroadcastOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BroadcastOutcomeUnknownError";
  }
}

export class IssuanceIdConflictError extends Error {
  constructor(issuanceId: Hash) {
    super(`Issuance id ${issuanceId} was already submitted with a different payload`);
    this.name = "IssuanceIdConflictError";
  }
}

export class SubmissionInProgressError extends Error {
  constructor(readonly issuanceId: Hash) {
    super(`Issuance ${issuanceId} is still pending; resume it before allocating another nonce`);
    this.name = "SubmissionInProgressError";
  }
}

export class IssuanceTransactionRevertedError extends Error {
  constructor(transactionHash: Hash) {
    super(`Issuance transaction ${transactionHash} reverted after confirmation`);
    this.name = "IssuanceTransactionRevertedError";
  }
}

export type SubmissionResult =
  | {
      status: "pending";
      transactionHash: Hash;
      nonce: number;
      reason: "awaiting-inclusion" | "awaiting-confirmations" | "broadcast-outcome-unknown";
    }
  | {
      status: "confirmed";
      transactionHash: Hash;
      nonce: number;
      blockNumber: number;
    };

export interface SubmitIssuanceOptions {
  confirmationDepth?: number;
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const RAW_TRANSACTION_PATTERN = /^0x(?:[0-9a-fA-F]{2})+$/;
const MAX_UINT256 = (1n << 256n) - 1n;

export class IssuanceSubmitter {
  private readonly confirmationDepth: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly chain: IssuanceChain,
    private readonly journal: SubmissionJournal,
    options: SubmitIssuanceOptions = {},
  ) {
    this.confirmationDepth = options.confirmationDepth ?? 12;
    if (!Number.isSafeInteger(this.confirmationDepth) || this.confirmationDepth < 1) {
      throw new RangeError("confirmationDepth must be a positive safe integer");
    }
  }

  submitIssuance(input: IssuanceRequest): Promise<SubmissionResult> {
    return this.enqueue(input, false);
  }

  retryFailedIssuance(input: IssuanceRequest): Promise<SubmissionResult> {
    return this.enqueue(input, true);
  }

  private enqueue(input: IssuanceRequest, retryFailed: boolean): Promise<SubmissionResult> {
    const request = normalizeRequest(input);
    const result = this.queue.then(() => this.submitLocked(request, retryFailed));
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async submitLocked(
    request: IssuanceRequest,
    retryFailed: boolean,
  ): Promise<SubmissionResult> {
    let record = await this.journal.get(request.issuanceId);
    if (record && !sameRequest(record.request, request)) {
      throw new IssuanceIdConflictError(request.issuanceId);
    }
    if (record?.status === "confirmed") {
      return {
        status: "confirmed",
        transactionHash: record.transactionHash,
        nonce: record.nonce,
        blockNumber: record.blockNumber,
      };
    }
    if (record?.status === "failed") {
      if (!retryFailed) {
        throw new IssuanceTransactionRevertedError(record.transactionHash);
      }
      record = undefined;
    }

    if (!record) {
      const inFlight = (await this.journal.list()).find((entry) => entry.status === "pending");
      if (inFlight) {
        throw new SubmissionInProgressError(inFlight.request.issuanceId);
      }

      const nonce = await this.chain.getPendingNonce();
      if (!Number.isSafeInteger(nonce) || nonce < 0) {
        throw new RangeError("Chain returned an invalid pending nonce");
      }
      const prepared = await this.chain.prepareTransaction(request, nonce);
      if (!RAW_TRANSACTION_PATTERN.test(prepared.rawTransaction)) {
        throw new Error("Chain adapter returned an invalid signed transaction");
      }
      if (!HASH_PATTERN.test(prepared.transactionHash)) {
        throw new Error("Chain adapter returned an invalid transaction hash");
      }
      record = {
        request,
        nonce,
        rawTransaction: prepared.rawTransaction,
        transactionHash: prepared.transactionHash,
        status: "pending",
      };
      await this.journal.put(record);
    }

    const knownReceipt = await this.chain.getReceipt(record.transactionHash);
    if (knownReceipt) {
      const result = await this.evaluateReceipt(record, knownReceipt);
      if (result) {
        return result;
      }
    }

    let outcomeUnknown = false;
    try {
      await this.chain.broadcastRawTransaction(record.rawTransaction);
    } catch (error) {
      if (!(error instanceof BroadcastOutcomeUnknownError)) {
        throw error;
      }
      outcomeUnknown = true;
    }

    const receipt = await this.chain.getReceipt(record.transactionHash);
    if (receipt) {
      const result = await this.evaluateReceipt(record, receipt);
      if (result) {
        return result;
      }
    }

    return {
      status: "pending",
      transactionHash: record.transactionHash,
      nonce: record.nonce,
      reason: outcomeUnknown ? "broadcast-outcome-unknown" : "awaiting-inclusion",
    };
  }

  private async evaluateReceipt(
    record: SubmissionRecord,
    receipt: IssuanceReceipt,
  ): Promise<SubmissionResult | null> {
    if (receipt.transactionHash.toLowerCase() !== record.transactionHash.toLowerCase()) {
      throw new Error("Chain returned a receipt for a different transaction");
    }
    if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0) {
      throw new Error("Chain returned a receipt with an invalid block number");
    }

    const canonicalHash = await this.chain.getBlockHash(receipt.blockNumber);
    if (!canonicalHash || !hashEquals(canonicalHash, receipt.blockHash)) {
      return null;
    }

    const headBlock = await this.chain.getHeadBlock();
    if (!Number.isSafeInteger(headBlock) || headBlock < receipt.blockNumber) {
      throw new Error("Chain returned an invalid head block");
    }
    const confirmations = confirmationsFor(headBlock, receipt.blockNumber);
    if (confirmations < this.confirmationDepth) {
      return {
        status: "pending",
        transactionHash: record.transactionHash,
        nonce: record.nonce,
        reason: "awaiting-confirmations",
      };
    }

    if (receipt.status === "reverted") {
      await this.journal.put({ ...record, status: "failed" });
      throw new IssuanceTransactionRevertedError(record.transactionHash);
    }

    await this.journal.put({
      ...record,
      status: "confirmed",
      blockNumber: receipt.blockNumber,
    });
    return {
      status: "confirmed",
      transactionHash: record.transactionHash,
      nonce: record.nonce,
      blockNumber: receipt.blockNumber,
    };
  }
}

function normalizeRequest(request: IssuanceRequest): IssuanceRequest {
  if (!HASH_PATTERN.test(request.issuanceId) || /^0x0{64}$/i.test(request.issuanceId)) {
    throw new TypeError("issuanceId must be a non-zero bytes32 hash");
  }
  if (!ADDRESS_PATTERN.test(request.to) || /^0x0{40}$/i.test(request.to)) {
    throw new TypeError("to must be a non-zero EVM address");
  }
  if (
    typeof request.amount !== "bigint" ||
    request.amount <= 0n ||
    request.amount > MAX_UINT256
  ) {
    throw new TypeError("amount must be a positive uint256 bigint");
  }
  return {
    issuanceId: request.issuanceId.toLowerCase() as Hash,
    to: request.to.toLowerCase() as Address,
    amount: request.amount,
  };
}

function sameRequest(left: IssuanceRequest, right: IssuanceRequest): boolean {
  return (
    left.issuanceId.toLowerCase() === right.issuanceId.toLowerCase() &&
    left.to.toLowerCase() === right.to.toLowerCase() &&
    left.amount === right.amount
  );
}
