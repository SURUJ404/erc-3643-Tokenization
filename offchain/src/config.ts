import { isAddress, type Address, type Hex } from "viem";

export interface PartBConfig {
  rpcUrl: string;
  chainId: number;
  tokenAddress: Address;
  authorizationModuleAddress: Address;
  controllerAddress: Address;
  minterAddress: Address;
  backendPrivateKey: Hex;
  minterPrivateKey: Hex;
  apiKey: string;
  databasePath: string;
  journalDirectory: string;
  confirmationDepth: number;
  port: number;
  feeMode: "legacy" | "eip1559";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PartBConfig {
  const config: PartBConfig = {
    rpcUrl: required(env, "RPC_URL"),
    chainId: positiveInteger(env, "CHAIN_ID"),
    tokenAddress: address(env, "TOKEN_ADDRESS"),
    authorizationModuleAddress: address(env, "AUTHORIZATION_MODULE_ADDRESS"),
    controllerAddress: address(env, "CONTROLLER_ADDRESS"),
    minterAddress: address(env, "ISSUANCE_MINTER_ADDRESS"),
    backendPrivateKey: privateKey(env, "BACKEND_PRIVATE_KEY"),
    minterPrivateKey: privateKey(env, "MINTER_PRIVATE_KEY"),
    apiKey: required(env, "API_KEY"),
    databasePath: env.DATABASE_PATH ?? "./data/partb.sqlite",
    journalDirectory: env.ISSUANCE_JOURNAL_DIRECTORY ?? "./data/issuance-journal",
    confirmationDepth: positiveInteger(env, "CONFIRMATION_DEPTH", "12"),
    port: positiveInteger(env, "PORT", "3000"),
    feeMode: feeMode(env),
  };
  if (config.apiKey.length < 32) {
    throw new Error("API_KEY must contain at least 32 characters");
  }
  if (config.backendPrivateKey.toLowerCase() === config.minterPrivateKey.toLowerCase()) {
    throw new Error("Backend and minter signing keys must be distinct");
  }
  return config;
}

function feeMode(env: NodeJS.ProcessEnv): "legacy" | "eip1559" {
  const value = env.FEE_MODE ?? "eip1559";
  if (value !== "legacy" && value !== "eip1559") {
    throw new Error("FEE_MODE must be either eip1559 or legacy");
  }
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, defaultValue?: string): number {
  const value = env[name] ?? defaultValue;
  if (!value || !/^[1-9][0-9]*$/.test(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} exceeds the safe integer range`);
  }
  return parsed;
}

function address(env: NodeJS.ProcessEnv, name: string): Address {
  const value = required(env, name);
  if (!isAddress(value)) {
    throw new Error(`${name} must be a valid EVM address`);
  }
  return value;
}

function privateKey(env: NodeJS.ProcessEnv, name: string): Hex {
  const value = required(env, name);
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${name} must be a 32-byte hex private key`);
  }
  return value as Hex;
}
