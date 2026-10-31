import assert from "node:assert/strict";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  type Hex,
  type Hash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BroadcastOutcomeUnknownError } from "../src/submit-issuance.js";
import { ViemIssuanceChain } from "../src/viem-issuance-chain.js";

function testChain(request: () => Promise<unknown> = async () => null) {
  const chain = defineChain({
    id: 31337,
    name: "Test chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  });
  const transport = custom({ request });
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const adapter = new ViemIssuanceChain({
    publicClient: createPublicClient({ chain, transport }),
    walletClient: createWalletClient({ account, chain, transport }),
    chain,
    minter: "0x0000000000000000000000000000000000000001",
  });
  return adapter;
}

test("a missing transaction receipt is treated as pending instead of an RPC failure", async () => {
  const chain = testChain();
  assert.equal(await chain.getReceipt(`0x${"22".repeat(32)}` as Hash), null);
});

test("nonce-too-low broadcast errors trigger known-hash reconciliation", async () => {
  const chain = testChain(async () => {
    throw new Error("nonce too low");
  });
  await assert.rejects(
    chain.broadcastRawTransaction(`0x02${"00".repeat(32)}` as Hex),
    (error: unknown) => error instanceof BroadcastOutcomeUnknownError,
  );
});
