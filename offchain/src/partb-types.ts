import type { Address, Hash } from "viem";

export type AuthorizationStatus =
  | "valid"
  | "expired"
  | "revoked"
  | "consumed"
  | "revoked-all"
  | "unknown";

export interface AuthorizationRecord {
  id: Hash;
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
  expiry: bigint;
  /** Token-wide revocation epoch captured when the authorization was created. */
  epoch: bigint;
  status: AuthorizationStatus;
  transactionHash: Hash | null;
  createdAt: string;
  updatedAt: string;
}

export interface IssuanceRecord {
  issuanceId: Hash;
  token: Address;
  to: Address;
  amount: bigint;
  payloadHash: Hash;
  status: "pending" | "confirmed" | "failed";
  transactionHash: Hash | null;
  blockNumber: number | null;
  attempts: number;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OperationRecord {
  operation: string;
  idempotencyKey: string;
  requestHash: Hash;
  status: "pending" | "complete" | "failed";
  result: unknown;
  transactionNonce: number | null;
  transactionHash: Hash | null;
  rawTransaction: `0x${string}` | null;
  createdAt: string;
  updatedAt: string;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key was already used with a different request");
    this.name = "IdempotencyConflictError";
  }

}
