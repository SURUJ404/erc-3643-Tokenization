import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Address, Hash, Hex } from "viem";
import type { IssuanceRequest } from "./submit-issuance.js";

export type SubmissionRecord =
  | {
      request: IssuanceRequest;
      nonce: number;
      rawTransaction: Hex;
      transactionHash: Hash;
      status: "pending";
    }
  | {
      request: IssuanceRequest;
      nonce: number;
      rawTransaction: Hex;
      transactionHash: Hash;
      status: "confirmed";
      blockNumber: number;
    }
  | {
      request: IssuanceRequest;
      nonce: number;
      rawTransaction: Hex;
      transactionHash: Hash;
      status: "failed";
    };

export interface SubmissionJournal {
  get(issuanceId: Hash): Promise<SubmissionRecord | undefined>;
  list(): Promise<SubmissionRecord[]>;
  put(record: SubmissionRecord): Promise<void>;
}

export class FileSubmissionJournal implements SubmissionJournal {
  constructor(private readonly directory: string) {}

  async get(issuanceId: Hash): Promise<SubmissionRecord | undefined> {
    try {
      const contents = await readFile(this.pathFor(issuanceId), "utf8");
      return parseRecord(contents);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async list(): Promise<SubmissionRecord[]> {
    let filenames: string[];
    try {
      filenames = await readdir(this.directory);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const records: SubmissionRecord[] = [];
    for (const filename of filenames.filter((name) => /^[0-9a-f]{64}\.json$/i.test(name))) {
      records.push(parseRecord(await readFile(join(this.directory, filename), "utf8")));
    }
    return records;
  }

  async put(record: SubmissionRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const destination = this.pathFor(record.request.issuanceId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx");
      try {
        await handle.writeFile(JSON.stringify(record, serializeBigInts), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, destination);
    } catch (error) {
      try {
        await unlink(temporary);
      } catch (cleanupError) {
        if (!isNodeError(cleanupError) || cleanupError.code !== "ENOENT") {
          throw cleanupError;
        }
      }
      throw error;
    }
  }

  private pathFor(issuanceId: Hash): string {
    if (!/^0x[0-9a-fA-F]{64}$/.test(issuanceId)) {
      throw new TypeError("Invalid issuance id for journal path");
    }
    return join(this.directory, `${issuanceId.slice(2).toLowerCase()}.json`);
  }
}

function serializeBigInts(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

function parseRecord(contents: string): SubmissionRecord {
  const parsed: unknown = JSON.parse(contents);
  if (!isRecord(parsed)) {
    throw new Error("Submission journal contains a non-object record");
  }

  const request = parsed.request;
  if (
    !isRecord(request) ||
    typeof request.issuanceId !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(request.issuanceId) ||
    typeof request.to !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(request.to) ||
    typeof request.amount !== "string" ||
    !/^[1-9][0-9]*$/.test(request.amount)
  ) {
    throw new Error("Submission journal contains an invalid issuance request");
  }

  if (
    !Number.isSafeInteger(parsed.nonce) ||
    (parsed.nonce as number) < 0 ||
    typeof parsed.rawTransaction !== "string" ||
    !/^0x(?:[0-9a-fA-F]{2})+$/.test(parsed.rawTransaction) ||
    typeof parsed.transactionHash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(parsed.transactionHash)
  ) {
    throw new Error("Submission journal contains invalid transaction data");
  }

  const normalizedRequest: IssuanceRequest = {
    issuanceId: request.issuanceId.toLowerCase() as Hash,
    to: request.to.toLowerCase() as Address,
    amount: BigInt(request.amount),
  };
  const common = {
    request: normalizedRequest,
    nonce: parsed.nonce as number,
    rawTransaction: parsed.rawTransaction as Hex,
    transactionHash: parsed.transactionHash.toLowerCase() as Hash,
  };
  if (parsed.status === "pending" || parsed.status === "failed") {
    return { ...common, status: parsed.status };
  }
  if (
    parsed.status === "confirmed" &&
    Number.isSafeInteger(parsed.blockNumber) &&
    (parsed.blockNumber as number) >= 0
  ) {
    return { ...common, status: "confirmed", blockNumber: parsed.blockNumber as number };
  }
  throw new Error("Submission journal contains an invalid status");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
