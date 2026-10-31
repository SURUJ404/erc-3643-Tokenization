import {
  encodeFunctionData,
  keccak256,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  BroadcastOutcomeUnknownError,
  type IssuanceChain,
  type IssuanceReceipt,
  type IssuanceRequest,
  type PreparedTransaction,
} from "./submit-issuance.js";

const ISSUANCE_MINTER_ABI = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "issuanceId", type: "bytes32" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "minted", type: "bool" }],
  },
] as const;

export interface ViemIssuanceChainOptions {
  publicClient: PublicClient;
  walletClient: WalletClient;
  chain: Chain;
  minter: Address;
  feeMode?: "legacy" | "eip1559";
}

export class ViemIssuanceChain implements IssuanceChain {
  private readonly feeMode: "legacy" | "eip1559";

  constructor(private readonly options: ViemIssuanceChainOptions) {
    this.feeMode = options.feeMode ?? "eip1559";
    if (!options.walletClient.account) {
      throw new Error("Viem wallet client must have an account configured");
    }
  }

  async getPendingNonce(): Promise<number> {
    const account = this.options.walletClient.account;
    if (!account) {
      throw new Error("Viem wallet client lost its configured account");
    }
    const nonce = await this.options.publicClient.getTransactionCount({
      address: account.address,
      blockTag: "pending",
    });
    return nonce;
  }

  async prepareTransaction(
    request: IssuanceRequest,
    nonce: number,
  ): Promise<PreparedTransaction> {
    const account = this.options.walletClient.account;
    if (!account) {
      throw new Error("Viem wallet client lost its configured account");
    }
    const data = encodeFunctionData({
      abi: ISSUANCE_MINTER_ABI,
      functionName: "mint",
      args: [request.issuanceId, request.to, request.amount],
    });
    const estimatedGas = await this.options.publicClient.estimateGas({
      account: account.address,
      to: this.options.minter,
      data,
    });
    const gas = estimatedGas + estimatedGas / 5n;

    let rawTransaction: Hex;
    if (this.feeMode === "eip1559") {
      const fees = await this.options.publicClient.estimateFeesPerGas({
        type: "eip1559",
        chain: this.options.chain,
      });
      rawTransaction = await this.options.walletClient.signTransaction({
        account,
        chain: this.options.chain,
        to: this.options.minter,
        data,
        nonce,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
    } else {
      const fees = await this.options.publicClient.estimateFeesPerGas({
        type: "legacy",
        chain: this.options.chain,
      });
      rawTransaction = await this.options.walletClient.signTransaction({
        account,
        chain: this.options.chain,
        to: this.options.minter,
        data,
        nonce,
        gas,
        gasPrice: fees.gasPrice,
      });
    }
    return { rawTransaction, transactionHash: keccak256(rawTransaction) };
  }

  async broadcastRawTransaction(rawTransaction: Hex): Promise<void> {
    try {
      await this.options.publicClient.sendRawTransaction({
        serializedTransaction: rawTransaction,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        /timeout|timed out|fetch failed|socket|connection reset|network error|already known|known transaction/i.test(
          message,
        ) ||
        /nonce too low|already imported/i.test(message)
      ) {
        throw new BroadcastOutcomeUnknownError(message);
      }
      throw error;
    }
  }

  async getReceipt(transactionHash: Hash): Promise<IssuanceReceipt | null> {
    try {
      const receipt = await this.options.publicClient.getTransactionReceipt({
        hash: transactionHash,
      });
      const blockNumber = Number(receipt.blockNumber);
      if (!Number.isSafeInteger(blockNumber)) {
        throw new Error("Receipt block number exceeds the safe integer range");
      }
      return {
        transactionHash: receipt.transactionHash,
        blockNumber,
        blockHash: receipt.blockHash,
        status: receipt.status === "success" ? "success" : "reverted",
      };
    } catch (error) {
      if (
        error instanceof Error &&
        (
          error.name === "TransactionReceiptNotFoundError" ||
          /transaction receipt.{0,100}(?:could not be found|not found)|receipt.{0,50}not found/i.test(
            error.message,
          )
        )
      ) {
        return null;
      }
      throw error;
    }
  }

  async getBlockHash(blockNumber: number): Promise<Hash | null> {
    const head = await this.options.publicClient.getBlockNumber();
    if (BigInt(blockNumber) > head) {
      return null;
    }
    const block = await this.options.publicClient.getBlock({
      blockNumber: BigInt(blockNumber),
    });
    return block.hash;
  }

  async getHeadBlock(): Promise<number> {
    const blockNumber = Number(await this.options.publicClient.getBlockNumber());
    if (!Number.isSafeInteger(blockNumber)) {
      throw new Error("Head block exceeds the safe integer range");
    }
    return blockNumber;
  }
}
