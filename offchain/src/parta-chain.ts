import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  keccak256,
  http,
  isAddressEqual,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PartBConfig } from "./config.js";
import { ViemIssuanceChain } from "./viem-issuance-chain.js";

const TOKEN_ABI = [
  {
    type: "function",
    name: "identityRegistry",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "compliance",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint8" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "_userAddress", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "isAgent",
    stateMutability: "view",
    inputs: [{ name: "_agent", type: "address" }],
    outputs: [{ type: "bool" }],
  },
] as const;

const COMPLIANCE_ABI = [
  {
    type: "function",
    name: "getTokenBound",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "isModuleBound",
    stateMutability: "view",
    inputs: [{ name: "_module", type: "address" }],
    outputs: [{ type: "bool" }],
  },
] as const;

const MODULE_ABI = [
  {
    type: "function",
    name: "backend",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "controller",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "tokenEpoch",
    stateMutability: "view",
    inputs: [{ name: "", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "isAuthorisationValid",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "getAuthorisation",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      { name: "token", type: "address" },
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "expiry", type: "uint256" },
      { name: "used", type: "bool" },
      { name: "revoked", type: "bool" },
      { name: "epoch", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "issue",
    stateMutability: "nonpayable",
    inputs: [
      { name: "id", type: "bytes32" },
      { name: "token", type: "address" },
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "expiry", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "revoke",
    stateMutability: "nonpayable",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [],
  },
  {
    type: "function",
    name: "revokeAll",
    stateMutability: "nonpayable",
    inputs: [{ name: "token", type: "address" }],
    outputs: [],
  },
] as const;

const MINTER_ABI = [
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "minted",
    stateMutability: "view",
    inputs: [{ name: "", type: "bytes32" }],
    outputs: [{ type: "bool" }],
  },
] as const;

const IDENTITY_REGISTRY_ABI = [
  {
    type: "function",
    name: "isVerified",
    stateMutability: "view",
    inputs: [{ name: "_userAddress", type: "address" }],
    outputs: [{ type: "bool" }],
  },
] as const;

export interface OnChainAuthorization {
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
  expiry: bigint;
  used: boolean;
  revoked: boolean;
  epoch: bigint;
}

export interface PreparedBackendTransaction {
  nonce: number;
  hash: Hash;
  rawTransaction: Hex;
}

export interface PartAChainPort {
  backendAddress: Address;
  readonly tokenAddress: Address;
  isVerified(address: Address): Promise<boolean>;
  balanceOf(address: Address): Promise<bigint>;
  decimals(): Promise<number>;
  readAuthorization(id: Hash): Promise<OnChainAuthorization | null>;
  isAuthorizationValid(id: Hash): Promise<boolean>;
  tokenEpoch(): Promise<bigint>;
  currentTimestamp(): Promise<bigint>;
  isMinted(id: Hash): Promise<boolean>;
  prepareAuthorization(
    id: Hash,
    from: Address,
    to: Address,
    amount: bigint,
    expiry: bigint,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction>;
  prepareRevoke(
    id: Hash,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction>;
  prepareRevokeAll(
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction>;
  broadcastBackendTransaction(rawTransaction: Hex): Promise<Hash>;
  waitForTransaction(
    hash: Hash,
    confirmations: number,
  ): Promise<{ status: "success" | "reverted" }>;
}

export class PartAChain implements PartAChainPort {
  readonly backendAddress: Address;
  readonly minterAddress: Address;
  readonly issuanceChain: ViemIssuanceChain;
  readonly publicClient: PublicClient;

  private readonly chain: Chain;
  private readonly backendWallet: WalletClient;
  private readonly minterWallet: WalletClient;
  private readonly backendAccount: ReturnType<typeof privateKeyToAccount>;
  private readonly minterAccount: ReturnType<typeof privateKeyToAccount>;
  private backendWriteQueue: Promise<void> = Promise.resolve();
  private nextBackendNonce: number | undefined;

  constructor(private readonly config: PartBConfig) {
    this.chain = defineChain({
      id: config.chainId,
      name: `Configured EVM chain ${config.chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [config.rpcUrl] } },
    });
    const transport = http(config.rpcUrl);
    this.publicClient = createPublicClient({ chain: this.chain, transport });
    this.backendAccount = privateKeyToAccount(config.backendPrivateKey);
    this.minterAccount = privateKeyToAccount(config.minterPrivateKey);
    this.backendAddress = this.backendAccount.address;
    this.minterAddress = this.minterAccount.address;
    this.backendWallet = createWalletClient({
      account: this.backendAccount,
      chain: this.chain,
      transport,
    });
    this.minterWallet = createWalletClient({
      account: this.minterAccount,
      chain: this.chain,
      transport,
    });
    this.issuanceChain = new ViemIssuanceChain({
      publicClient: this.publicClient,
      walletClient: this.minterWallet,
      chain: this.chain,
      minter: config.minterAddress,
    });
  }

  async verifyDeployment(): Promise<void> {
    const actualChainId = await this.publicClient.getChainId();
    if (actualChainId !== this.config.chainId) {
      throw new Error(`Configured chain id ${this.config.chainId} does not match RPC chain ${actualChainId}`);
    }
    for (const address of [
      this.config.tokenAddress,
      this.config.authorizationModuleAddress,
      this.config.controllerAddress,
      this.config.minterAddress,
    ]) {
      const code = await this.publicClient.getCode({ address });
      if (!code || code === "0x") {
        throw new Error(`No contract code at configured address ${address}`);
      }
    }

    const [registry, compliance, moduleBackend, moduleController, minterOwner, controllerAgent, minterAgent] =
      await Promise.all([
        this.publicClient.readContract({
          address: this.config.tokenAddress,
          abi: TOKEN_ABI,
          functionName: "identityRegistry",
        }),
        this.publicClient.readContract({
          address: this.config.tokenAddress,
          abi: TOKEN_ABI,
          functionName: "compliance",
        }),
        this.publicClient.readContract({
          address: this.config.authorizationModuleAddress,
          abi: MODULE_ABI,
          functionName: "backend",
        }),
        this.publicClient.readContract({
          address: this.config.authorizationModuleAddress,
          abi: MODULE_ABI,
          functionName: "controller",
        }),
        this.publicClient.readContract({
          address: this.config.minterAddress,
          abi: MINTER_ABI,
          functionName: "owner",
        }),
        this.publicClient.readContract({
          address: this.config.tokenAddress,
          abi: TOKEN_ABI,
          functionName: "isAgent",
          args: [this.config.controllerAddress],
        }),
        this.publicClient.readContract({
          address: this.config.tokenAddress,
          abi: TOKEN_ABI,
          functionName: "isAgent",
          args: [this.config.minterAddress],
        }),
      ]);

    if (!isAddressEqual(moduleBackend, this.backendAddress)) {
      throw new Error("Configured backend signing key does not match TransferAuthorizationModule.backend");
    }
    if (!isAddressEqual(moduleController, this.config.controllerAddress)) {
      throw new Error("Configured controller does not match TransferAuthorizationModule.controller");
    }
    if (!isAddressEqual(minterOwner, this.minterAddress)) {
      throw new Error("Configured minter signing key does not own IssuanceMinter");
    }
    if (!controllerAgent || !minterAgent) {
      throw new Error("Configured controller and minter must both be T-REX token agents");
    }

    const boundToken = await this.publicClient.readContract({
      address: compliance,
      abi: COMPLIANCE_ABI,
      functionName: "getTokenBound",
    });
    const moduleBound = await this.publicClient.readContract({
      address: compliance,
      abi: COMPLIANCE_ABI,
      functionName: "isModuleBound",
      args: [this.config.authorizationModuleAddress],
    });
    if (!isAddressEqual(boundToken, this.config.tokenAddress) || !moduleBound) {
      throw new Error("Configured token, compliance, and authorization module wiring is inconsistent");
    }
    const registryCode = await this.publicClient.getCode({ address: registry });
    if (!registryCode || registryCode === "0x") {
      throw new Error("Token identity registry has no deployed code");
    }
  }

  async getIdentityRegistry(): Promise<Address> {
    return this.publicClient.readContract({
      address: this.config.tokenAddress,
      abi: TOKEN_ABI,
      functionName: "identityRegistry",
    });
  }

  async isVerified(address: Address): Promise<boolean> {
    const registry = await this.getIdentityRegistry();
    return this.publicClient.readContract({
      address: registry,
      abi: IDENTITY_REGISTRY_ABI,
      functionName: "isVerified",
      args: [address],
    });
  }

  async balanceOf(address: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.config.tokenAddress,
      abi: TOKEN_ABI,
      functionName: "balanceOf",
      args: [address],
    });
  }

  async decimals(): Promise<number> {
    return this.publicClient.readContract({
      address: this.config.tokenAddress,
      abi: TOKEN_ABI,
      functionName: "decimals",
    });
  }

  async readAuthorization(id: Hash): Promise<OnChainAuthorization | null> {
    const result = await this.publicClient.readContract({
      address: this.config.authorizationModuleAddress,
      abi: MODULE_ABI,
      functionName: "getAuthorisation",
      args: [id],
    });
    if (isAddressEqual(result[0], "0x0000000000000000000000000000000000000000")) {
      return null;
    }
    return {
      token: result[0],
      from: result[1],
      to: result[2],
      amount: result[3],
      expiry: result[4],
      used: result[5],
      revoked: result[6],
      epoch: result[7],
    };
  }

  async isAuthorizationValid(id: Hash): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.config.authorizationModuleAddress,
      abi: MODULE_ABI,
      functionName: "isAuthorisationValid",
      args: [id],
    });
  }

  async tokenEpoch(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.config.authorizationModuleAddress,
      abi: MODULE_ABI,
      functionName: "tokenEpoch",
      args: [this.config.tokenAddress],
    });
  }

  async currentTimestamp(): Promise<bigint> {
    const block = await this.publicClient.getBlock({ blockTag: "latest" });
    return block.timestamp;
  }

  async isMinted(id: Hash): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.config.minterAddress,
      abi: MINTER_ABI,
      functionName: "minted",
      args: [id],
    });
  }

  async prepareAuthorization(
    id: Hash,
    from: Address,
    to: Address,
    amount: bigint,
    expiry: bigint,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    const data = encodeFunctionData({
      abi: MODULE_ABI,
      functionName: "issue",
      args: [id, this.config.tokenAddress, from, to, amount, expiry],
    });
    return this.prepareBackendTransaction(data, persist);
  }

  async prepareRevoke(
    id: Hash,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    const data = encodeFunctionData({
      abi: MODULE_ABI,
      functionName: "revoke",
      args: [id],
    });
    return this.prepareBackendTransaction(data, persist);
  }

  async prepareRevokeAll(
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    const data = encodeFunctionData({
      abi: MODULE_ABI,
      functionName: "revokeAll",
      args: [this.config.tokenAddress],
    });
    return this.prepareBackendTransaction(data, persist);
  }

  async broadcastBackendTransaction(rawTransaction: Hex): Promise<Hash> {
    return this.publicClient.sendRawTransaction({ serializedTransaction: rawTransaction });
  }

  async waitForTransaction(hash: Hash, confirmations: number) {
    return this.publicClient.waitForTransactionReceipt({
      hash,
      confirmations,
      timeout: 120_000,
    });
  }

  get tokenAddress(): Address {
    return this.config.tokenAddress;
  }

  get authorizationModuleAddress(): Address {
    return this.config.authorizationModuleAddress;
  }

  get minterContractAddress(): Address {
    return this.config.minterAddress;
  }

  private serializeBackendWrite<T>(write: () => Promise<T>): Promise<T> {
    const result = this.backendWriteQueue.then(write);
    this.backendWriteQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private prepareBackendTransaction(
    data: Hex,
    persist: (transaction: PreparedBackendTransaction) => void,
  ): Promise<PreparedBackendTransaction> {
    return this.serializeBackendWrite(async () => {
      const nonce = this.nextBackendNonce ?? await this.publicClient.getTransactionCount({
        address: this.backendAddress,
        blockTag: "pending",
      });
      const estimatedGas = await this.publicClient.estimateGas({
        account: this.backendAddress,
        to: this.config.authorizationModuleAddress,
        data,
      });
      const gas = estimatedGas + estimatedGas / 5n;
      const rawTransaction = this.config.feeMode === "eip1559"
        ? await this.backendWallet.signTransaction({
            account: this.backendAccount,
            chain: this.chain,
            to: this.config.authorizationModuleAddress,
            data,
            nonce,
            gas,
            ...await this.publicClient.estimateFeesPerGas({
              type: "eip1559",
              chain: this.chain,
            }),
          })
        : await this.backendWallet.signTransaction({
            account: this.backendAccount,
            chain: this.chain,
            to: this.config.authorizationModuleAddress,
            data,
            nonce,
            gas,
            gasPrice: (await this.publicClient.estimateFeesPerGas({
              type: "legacy",
              chain: this.chain,
            })).gasPrice,
          });
      const transaction = {
        nonce,
        hash: keccak256(rawTransaction),
        rawTransaction,
      };
      persist(transaction);
      this.nextBackendNonce = nonce + 1;
      return transaction;
    });
  }
}
