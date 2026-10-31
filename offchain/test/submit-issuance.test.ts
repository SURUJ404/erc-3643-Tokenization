import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address, Hash, Hex } from "viem";
import {
  BroadcastOutcomeUnknownError,
  IssuanceIdConflictError,
  IssuanceSubmitter,
  type IssuanceChain,
  type IssuanceReceipt,
  type IssuanceRequest,
  type PreparedTransaction,
} from "../src/submit-issuance.js";
import { FileSubmissionJournal } from "../src/submission-journal.js";

const request: IssuanceRequest = {
  issuanceId: `0x${"1".repeat(64)}` as Hash,
  to: `0x${"2".repeat(40)}` as Address,
  amount: 25n,
};
const txHash = `0x${"a".repeat(64)}` as Hash;
const canonicalHash = `0x${"b".repeat(64)}` as Hash;
const orphanedHash = `0x${"c".repeat(64)}` as Hash;
const rawTransaction = "0xdeadbeef" as Hex;

class MockChain implements IssuanceChain {
  nonce = 7;
  head = 20;
  prepared: Array<{ request: IssuanceRequest; nonce: number }> = [];
  broadcasts: Hex[] = [];
  receipt: IssuanceReceipt | null = null;
  canonicalBlocks = new Map<number, Hash>([[10, canonicalHash]]);
  onBroadcast: (raw: Hex, attempt: number) => Promise<void> = async () => {};

  async getPendingNonce(): Promise<number> {
    return this.nonce;
  }

  async prepareTransaction(
    issuance: IssuanceRequest,
    nonce: number,
  ): Promise<PreparedTransaction> {
    this.prepared.push({ request: issuance, nonce });
    return { rawTransaction, transactionHash: txHash };
  }

  async broadcastRawTransaction(raw: Hex): Promise<void> {
    this.broadcasts.push(raw);
    await this.onBroadcast(raw, this.broadcasts.length);
  }

  async getReceipt(): Promise<IssuanceReceipt | null> {
    return this.receipt;
  }

  async getBlockHash(blockNumber: number): Promise<Hash | null> {
    return this.canonicalBlocks.get(blockNumber) ?? null;
  }

  async getHeadBlock(): Promise<number> {
    return this.head;
  }

  include(blockHash = canonicalHash): void {
    this.receipt = {
      transactionHash: txHash,
      blockNumber: 10,
      blockHash,
      status: "success",
    };
  }
}

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "erc3643-issuance-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const chain = new MockChain();
  const journal = new FileSubmissionJournal(directory);
  return { chain, directory, journal };
}

test("resolves an RPC timeout by checking the precomputed transaction hash", async (t) => {
  const { chain, journal } = await fixture(t);
  chain.onBroadcast = async () => {
    chain.include();
    throw new BroadcastOutcomeUnknownError("RPC timed out after broadcast");
  };
  const submitter = new IssuanceSubmitter(chain, journal, { confirmationDepth: 3 });

  const result = await submitter.submitIssuance(request);

  assert.equal(result.status, "confirmed");
  assert.equal(chain.broadcasts.length, 1);
  assert.equal(chain.prepared.length, 1);
  assert.equal((await submitter.submitIssuance(request)).status, "confirmed");
  assert.equal(chain.broadcasts.length, 1);
});

test("resumes a persisted signed transaction after process restart", async (t) => {
  const { chain, directory, journal } = await fixture(t);
  const first = new IssuanceSubmitter(chain, journal, { confirmationDepth: 3 });
  assert.equal((await first.submitIssuance(request)).status, "pending");

  chain.onBroadcast = async () => chain.include();
  const restarted = new IssuanceSubmitter(
    chain,
    new FileSubmissionJournal(directory),
    { confirmationDepth: 3 },
  );
  const result = await restarted.submitIssuance(request);

  assert.equal(result.status, "confirmed");
  assert.equal(chain.prepared.length, 1);
  assert.equal(chain.broadcasts.length, 2);
  assert.deepEqual(chain.broadcasts, [rawTransaction, rawTransaction]);
  assert.equal(chain.prepared[0].nonce, 7);
});

test("rebroadcasts the same nonce and signed bytes when a transaction is dropped", async (t) => {
  const { chain, journal } = await fixture(t);
  const submitter = new IssuanceSubmitter(chain, journal, { confirmationDepth: 3 });
  assert.equal((await submitter.submitIssuance(request)).status, "pending");

  chain.onBroadcast = async () => chain.include();
  const result = await submitter.submitIssuance(request);

  assert.equal(result.status, "confirmed");
  assert.deepEqual(chain.broadcasts, [rawTransaction, rawTransaction]);
  assert.equal(chain.prepared.length, 1);
});

test("rebroadcasts after inclusion in a non-canonical block", async (t) => {
  const { chain, journal } = await fixture(t);
  chain.onBroadcast = async () => chain.include(orphanedHash);
  const submitter = new IssuanceSubmitter(chain, journal, { confirmationDepth: 3 });

  assert.equal((await submitter.submitIssuance(request)).status, "pending");
  chain.onBroadcast = async () => chain.include(canonicalHash);
  const result = await submitter.submitIssuance(request);

  assert.equal(result.status, "confirmed");
  assert.equal(chain.broadcasts.length, 2);
  assert.equal(chain.prepared.length, 1);
});

test("waits for the configured confirmation depth before marking a mint final", async (t) => {
  const { chain, journal } = await fixture(t);
  chain.head = 11;
  chain.onBroadcast = async () => chain.include();
  const submitter = new IssuanceSubmitter(chain, journal, { confirmationDepth: 3 });

  assert.deepEqual(await submitter.submitIssuance(request), {
    status: "pending",
    transactionHash: txHash,
    nonce: 7,
    reason: "awaiting-confirmations",
  });
  chain.head = 12;

  assert.equal((await submitter.submitIssuance(request)).status, "confirmed");
  assert.equal(chain.broadcasts.length, 1);
});

test("does not submit a second issuance with a different payload for the same id", async (t) => {
  const { chain, journal } = await fixture(t);
  chain.onBroadcast = async () => chain.include();
  const submitter = new IssuanceSubmitter(chain, journal, { confirmationDepth: 3 });
  await submitter.submitIssuance(request);

  await assert.rejects(
    submitter.submitIssuance({ ...request, amount: 26n }),
    IssuanceIdConflictError,
  );
  assert.equal(chain.prepared.length, 1);
});
