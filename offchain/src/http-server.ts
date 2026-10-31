import { timingSafeEqual, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAddress, type Address, type Hash } from "viem";
import { ApiError, parseAmount, parseBytes32, type AuthorizationInput, type IssuanceInput, type PartBService } from "./partb-service.js";
import type { PartBConfig } from "./config.js";
import type {
  BalanceSnapshot,
  ReconciliationBatch,
  ReconciliationEvent,
  ReconciliationEventKind,
} from "./reconciliation.js";
import type { SplitHolder } from "./split.js";

const MAX_BODY_BYTES = 16_384;
const MAX_RECONCILIATION_EVENTS = 1000;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const UINT256_MAX = (1n << 256n) - 1n;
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

export interface ApiDependencies {
  service: Pick<
    PartBService,
    | "authorize"
    | "revoke"
    | "revokeAll"
    | "authorizationStatusById"
    | "issue"
    | "issuanceStatus"
    | "holder"
    | "reconcile"
    | "planSplit"
  >;
  config: PartBConfig;
  checkRpc: () => Promise<number>;
}

export function createApiServer(dependencies: ApiDependencies): Server {
  return createServer((request, response) => {
    void handleRequest(request, response, dependencies);
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ApiDependencies,
): Promise<void> {
  const requestId = randomUUID();
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/health") {
      const chainId = await dependencies.checkRpc();
      sendJson(response, 200, { status: "ok", chainId });
      return;
    }

    requireApiKey(request, dependencies.config.apiKey);
    const route = await routeRequest(request, url, dependencies);
    sendJson(response, route.httpStatus, route.body);
  } catch (error) {
    const apiError = normalizeError(error);
    if (apiError.httpStatus >= 500) {
      const errorName = error instanceof Error ? error.name : "UnknownError";
      process.stderr.write(
        `${JSON.stringify({ event: "api_error", requestId, code: apiError.code, errorName })}\n`,
      );
    }
    sendJson(response, apiError.httpStatus, {
      error: { code: apiError.code, message: apiError.message, requestId },
    });
  }
}

async function routeRequest(
  request: IncomingMessage,
  url: URL,
  dependencies: ApiDependencies,
) {
  const method = request.method ?? "GET";
  const path = url.pathname;
  if (method === "POST" && path === "/transfers/authorize") {
    const key = requireIdempotencyKey(request);
    const body = await readJsonBody(request);
    assertConfiguredToken(body.token, dependencies.config.tokenAddress);
    const from = parseAddress(body.from, "from");
    const to = parseAddress(body.to, "to");
    const amount = parseAmount(body.amount);
    const expiry = parseUnixTime(body.expiry, "expiry");
    const input: AuthorizationInput = { from, to, amount, expiry };
    return dependencies.service.authorize(input, key);
  }

  if (method === "POST" && path === "/transfers/revoke") {
    const key = requireIdempotencyKey(request);
    const body = await readJsonBody(request);
    const id = parseBytes32(body.authorizationId, "authorization_id");
    return dependencies.service.revoke(id, key);
  }

  if (method === "POST" && path === "/transfers/revoke-all") {
    const key = requireIdempotencyKey(request);
    const body = await readJsonBody(request);
    assertConfiguredToken(body.token, dependencies.config.tokenAddress);
    return dependencies.service.revokeAll(key);
  }

  const authorizationMatch = /^\/transfers\/(0x[0-9a-fA-F]{64})$/.exec(path);
  if (method === "GET" && authorizationMatch) {
    const id = parseBytes32(authorizationMatch[1], "authorization_id");
    return dependencies.service.authorizationStatusById(id);
  }

  if (method === "POST" && path === "/issuances") {
    const key = requireIdempotencyKey(request);
    const body = await readJsonBody(request);
    assertConfiguredToken(body.token, dependencies.config.tokenAddress);
    const input: IssuanceInput = {
      issuanceId: parseBytes32(body.issuanceId, "issuance_id"),
      to: parseAddress(body.to, "to"),
      amount: parseAmount(body.amount),
    };
    return dependencies.service.issue(input, key, true);
  }

  const issuanceMatch = /^\/issuances\/(0x[0-9a-fA-F]{64})$/.exec(path);
  if (method === "GET" && issuanceMatch) {
    const id = parseBytes32(issuanceMatch[1], "issuance_id");
    return dependencies.service.issuanceStatus(id);
  }

  const holderMatch = /^\/holders\/(0x[0-9a-fA-F]{40})$/.exec(path);
  if (method === "GET" && holderMatch) {
    return dependencies.service.holder(parseAddress(holderMatch[1], "address"));
  }

  if (method === "POST" && path === "/reconciliation/run") {
    const key = requireIdempotencyKey(request);
    const body = await readJsonBody(request);
    assertConfiguredToken(body.token, dependencies.config.tokenAddress);
    const batch = parseReconciliationBatch(body, dependencies.config.tokenAddress);
    return dependencies.service.reconcile(batch, key);
  }

  if (method === "POST" && path === "/splits/plan") {
    const key = requireIdempotencyKey(request);
    const body = await readJsonBody(request);
    assertConfiguredToken(body.token, dependencies.config.tokenAddress);
    const holders = parseSplitHolders(body.holders);
    const numerator = parsePositiveUint256(body.numerator, "numerator");
    const denominator = parsePositiveUint256(body.denominator, "denominator");
    return dependencies.service.planSplit(holders, numerator, denominator, key);
  }

  throw new ApiError(404, "route_not_found", "API route was not found");
}

function requireApiKey(request: IncomingMessage, configuredApiKey: string): void {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) {
    throw new ApiError(401, "unauthorized", "A bearer API key is required");
  }
  const supplied = Buffer.from(authorization.slice(7));
  const configured = Buffer.from(configuredApiKey);
  if (supplied.length !== configured.length || !timingSafeEqual(supplied, configured)) {
    throw new ApiError(401, "unauthorized", "Invalid API key");
  }
}

function requireIdempotencyKey(request: IncomingMessage): string {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || key.length < 1 || key.length > 128 || /[\u0000-\u001f]/.test(key)) {
    throw new ApiError(400, "invalid_idempotency_key", "Idempotency-Key must be 1–128 printable characters");
  }
  return key;
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new ApiError(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_BODY_BYTES) {
      throw new ApiError(413, "request_too_large", "Request body exceeds 16 KiB");
    }
    chunks.push(bytes);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must contain valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parseAddress(value: unknown, name: string): Address {
  if (typeof value !== "string" || !isAddress(value) || value.toLowerCase() === ZERO_ADDRESS) {
    throw new ApiError(400, `invalid_${name}`, `${name} must be a non-zero EVM address`);
  }
  return value.toLowerCase() as Address;
}

function assertConfiguredToken(value: unknown, configuredToken: Address): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "string" || !isAddress(value) || value.toLowerCase() !== configuredToken.toLowerCase()) {
    throw new ApiError(400, "invalid_token", "Requested token is not the configured token");
  }
}

function parseUnixTime(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) {
    throw new ApiError(400, `invalid_${name}`, `${name} must be a positive Unix timestamp in seconds`);
  }
  const result = BigInt(value);
  if (result > (1n << 256n) - 1n) {
    throw new ApiError(400, `invalid_${name}`, `${name} exceeds uint256`);
  }
  return result;
}

function parseReconciliationBatch(
  body: Record<string, unknown>,
  configuredToken: Address,
): ReconciliationBatch {
  const currentHeadBlock = parseBlockNumber(body.currentHeadBlock, "current_head_block");
  const currentTimestamp =
    body.currentTimestamp === undefined
      ? undefined
      : parseUint256(body.currentTimestamp, "current_timestamp", true);
  const canonicalBlockHashes = parseCanonicalBlockHashes(body.canonicalBlockHashes);
  if (!Array.isArray(body.events)) {
    throw new ApiError(400, "invalid_events", "events must be an array");
  }
  if (body.events.length > MAX_RECONCILIATION_EVENTS) {
    throw new ApiError(400, "invalid_events", `events cannot contain more than ${MAX_RECONCILIATION_EVENTS} entries`);
  }
  const events = body.events.map((value, index) =>
    parseReconciliationEvent(value, index, configuredToken),
  );
  const balances =
    body.balances === undefined ? undefined : parseBalanceSnapshots(body.balances);
  const fromBlock =
    body.fromBlock === undefined
      ? undefined
      : parseBlockNumber(body.fromBlock, "from_block");
  const toBlock =
    body.toBlock === undefined
      ? undefined
      : parseBlockNumber(body.toBlock, "to_block");
  if (fromBlock !== undefined && toBlock !== undefined && fromBlock > toBlock) {
    throw new ApiError(400, "invalid_block_range", "fromBlock cannot be greater than toBlock");
  }
  return {
    currentHeadBlock,
    ...(currentTimestamp === undefined ? {} : { currentTimestamp }),
    canonicalBlockHashes,
    events,
    ...(balances === undefined ? {} : { balances }),
    ...(fromBlock === undefined ? {} : { fromBlock }),
    ...(toBlock === undefined ? {} : { toBlock }),
  };
}

function parseCanonicalBlockHashes(value: unknown): Record<string, Hash> {
  if (!isRecord(value)) {
    throw new ApiError(400, "invalid_canonical_block_hashes", "canonicalBlockHashes must be an object");
  }
  const result: Record<string, Hash> = {};
  for (const [key, hash] of Object.entries(value)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key)) {
      throw new ApiError(400, "invalid_canonical_block_hashes", `canonical block key is not a block number: ${key}`);
    }
    const blockNumber = Number(key);
    if (!Number.isSafeInteger(blockNumber)) {
      throw new ApiError(400, "invalid_canonical_block_hashes", `canonical block number exceeds the safe integer range: ${key}`);
    }
    result[String(blockNumber)] = parseHash32(
      hash,
      `canonical_block_hash_${key}`,
    );
  }
  return result;
}

function parseReconciliationEvent(
  value: unknown,
  index: number,
  configuredToken: Address,
): ReconciliationEvent {
  if (!isRecord(value)) {
    throw new ApiError(400, "invalid_event", `events[${index}] must be an object`);
  }
  if (
    typeof value.kind !== "string" ||
    !EVENT_KINDS.includes(value.kind as ReconciliationEventKind)
  ) {
    throw new ApiError(400, "invalid_event_kind", `events[${index}].kind is not supported`);
  }
  const event: ReconciliationEvent = {
    kind: value.kind as ReconciliationEventKind,
    blockNumber: parseBlockNumber(value.blockNumber, `events_${index}_block_number`),
    blockHash: parseHash32(value.blockHash, `events_${index}_block_hash`),
    transactionHash: parseHash32(value.transactionHash, `events_${index}_transaction_hash`),
    logIndex: parseBlockNumber(value.logIndex, `events_${index}_log_index`),
    token:
      value.token === undefined
        ? configuredToken
        : parseAddress(value.token, `events_${index}_token`),
  };
  if (value.from !== undefined) {
    event.from = parseAddressAllowZero(value.from, `events_${index}_from`);
  }
  if (value.to !== undefined) {
    event.to = parseAddressAllowZero(value.to, `events_${index}_to`);
  }
  if (value.holder !== undefined) {
    event.holder = parseAddress(value.holder, `events_${index}_holder`);
  }
  if (value.amount !== undefined) {
    event.amount = parseUint256(value.amount, `events_${index}_amount`, true);
  }
  if (value.issuanceId !== undefined) {
    event.issuanceId = parseBytes32(value.issuanceId, `events_${index}_issuance_id`);
  }
  if (value.authorizationId !== undefined) {
    event.authorizationId = parseBytes32(
      value.authorizationId,
      `events_${index}_authorization_id`,
    );
  }
  if (value.agentOperation !== undefined) {
    if (typeof value.agentOperation !== "boolean") {
      throw new ApiError(400, "invalid_event", `events[${index}].agentOperation must be a boolean`);
    }
    event.agentOperation = value.agentOperation;
  }
  if (value.isFrozen !== undefined) {
    if (typeof value.isFrozen !== "boolean") {
      throw new ApiError(400, "invalid_event", `events[${index}].isFrozen must be a boolean`);
    }
    event.isFrozen = value.isFrozen;
  }
  if (value.owner !== undefined) {
    event.owner = parseAddress(value.owner, `events_${index}_owner`);
  }
  if (value.blockTimestamp !== undefined) {
    event.blockTimestamp = parseUint256(
      value.blockTimestamp,
      `events_${index}_block_timestamp`,
      true,
    );
  }
  return event;
}

function parseBalanceSnapshots(value: unknown): BalanceSnapshot[] {
  if (!Array.isArray(value)) {
    throw new ApiError(400, "invalid_balances", "balances must be an array");
  }
  return value.map((snapshot, index) => {
    if (!isRecord(snapshot)) {
      throw new ApiError(400, "invalid_balance", `balances[${index}] must be an object`);
    }
    const blockNumber =
      snapshot.blockNumber === undefined
        ? undefined
        : parseBlockNumber(snapshot.blockNumber, `balances_${index}_block_number`);
    const blockHash =
      snapshot.blockHash === undefined
        ? undefined
        : parseHash32(snapshot.blockHash, `balances_${index}_block_hash`);
    if ((blockNumber === undefined) !== (blockHash === undefined)) {
      throw new ApiError(
        400,
        "invalid_balance",
        `balances[${index}] must provide blockNumber and blockHash together`,
      );
    }
    const addressFrozen = snapshot.addressFrozen;
    if (addressFrozen !== undefined && typeof addressFrozen !== "boolean") {
      throw new ApiError(400, "invalid_balance", `balances[${index}].addressFrozen must be a boolean`);
    }
    return {
      holder: parseAddress(snapshot.holder, `balances_${index}_holder`),
      balance: parseUint256(snapshot.balance, `balances_${index}_balance`, true),
      frozenAmount: parseUint256(
        snapshot.frozenAmount,
        `balances_${index}_frozen_amount`,
        true,
      ),
      ...(addressFrozen === undefined ? {} : { addressFrozen }),
      ...(blockNumber === undefined ? {} : { blockNumber }),
      ...(blockHash === undefined ? {} : { blockHash }),
      ...(snapshot.transactionHash === undefined
        ? {}
        : {
            transactionHash: parseHash32(
              snapshot.transactionHash,
              `balances_${index}_transaction_hash`,
            ),
          }),
    };
  });
}

function parseSplitHolders(value: unknown): SplitHolder[] {
  if (!Array.isArray(value)) {
    throw new ApiError(400, "invalid_holders", "holders must be an array");
  }
  return value.map((holder, index) => {
    if (!isRecord(holder)) {
      throw new ApiError(400, "invalid_holder", `holders[${index}] must be an object`);
    }
    return {
      holder: parseAddress(holder.holder, `holders_${index}_holder`),
      balance: parseUint256(holder.balance, `holders_${index}_balance`, true),
    };
  });
}

function parseAddressAllowZero(value: unknown, name: string): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new ApiError(400, `invalid_${name}`, `${name} must be a valid EVM address`);
  }
  return value.toLowerCase() as Address;
}

function parseHash32(value: unknown, name: string): Hash {
  if (
    typeof value !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(value) ||
    /^0x0{64}$/i.test(value)
  ) {
    throw new ApiError(400, `invalid_${name}`, `${name} must be a non-zero 32-byte hex string`);
  }
  return value.toLowerCase() as Hash;
}

function parseBlockNumber(value: unknown, name: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw new ApiError(400, `invalid_${name}`, `${name} must be a non-negative safe integer`);
}

function parseUint256(value: unknown, name: string, allowZero: boolean): bigint {
  let parsed: bigint;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    parsed = BigInt(value);
  } else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    parsed = BigInt(value);
  } else {
    throw new ApiError(
      400,
      `invalid_${name}`,
      `${name} must be a non-negative integer string in base units`,
    );
  }
  if (parsed > UINT256_MAX) {
    throw new ApiError(400, `invalid_${name}`, `${name} exceeds uint256`);
  }
  if (!allowZero && parsed === 0n) {
    throw new ApiError(400, `invalid_${name}`, `${name} must be positive`);
  }
  return parsed;
}

function parsePositiveUint256(value: unknown, name: string): bigint {
  return parseUint256(value, name, false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (hasErrorName(error, /(rpc|http|timeout|network|transport)/i)) {
    return new ApiError(503, "rpc_failure", "Blockchain RPC request failed; retry the operation with the same idempotency key");
  }
  return new ApiError(500, "internal_error", "Request could not be completed");
}

function hasErrorName(error: unknown, pattern: RegExp): boolean {
  return error instanceof Error && (
    pattern.test(error.name) ||
    (error.cause instanceof Error && hasErrorName(error.cause, pattern))
  );
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  if (response.headersSent || response.destroyed) {
    return;
  }
  const serialized = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(serialized),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(serialized);
}
