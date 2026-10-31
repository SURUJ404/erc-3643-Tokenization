# ERC-3643 Take-Home — Final Submission Report

**Repository:** `erc-3643`
**Prepared:** 2026-10-31
**Scope:** Part A (contracts and Foundry tests), Part B1/B2/B3 (off-chain TypeScript services), Part C design note, and Part D AI/sources log.
**Status:** Final review completed on 2026-10-31; verification results below are from the
working tree described in section 10.

---

## 1. Executive summary

This submission implements a real T-REX v4 permissioned-token system rather than a mock:

- **Part A** deploys the stock T-REX `Token`, real identity registry stack, real `ModularCompliance`, a custom `TransferAuthorizationModule`, a dedicated `IssuanceMinter`, and an `IssuanceController` for agent operations. Holder transfers require a backend-issued, one-time, expiring, revocable authorization. Agent operations and exactly-once issuance work without one.
- **Part B1** implements a durable issuance submitter that survives RPC timeouts, process restarts, dropped transactions, and reorgs.
- **Part B2** implements event reconciliation with confirmation depth, canonical-chain checks, reorg reversal/replacement, authorization checks, issuance reconciliation, balance/frozen/address-frozen checks, durable idempotency, and an explicit post-batch state snapshot. It refuses to evaluate an authorization's expiry without a block or batch timestamp.
- **Part B3** implements a bigint-only stock-split planner with floor rounding, exact conservation, no over-allocation, and explicit per-holder `tokensToMint`/`newBalance` deltas alongside the post-split totals.
- **Part C** is in [`DESIGN.md`](./DESIGN.md); **Part D** is in [`AI_LOG.md`](./AI_LOG.md), which records the recovered OpenCode sessions, the verification failures, and the primary sources that changed the implementation.

**Verified results:**

| Gate | Result |
|---|---|
| Foundry tests | **45 passed, 0 failed, 0 skipped** (42 integration + 1 property fuzz + 2 invariant/reachability tests) |
| Off-chain tests | **78 passed, 0 failed** |
| TypeScript typecheck | Passed |
| TypeScript build | Passed |
| `npm audit` | Could not run to completion; npm registry DNS lookup failed |
| Formatting | Not a clean gate on this Windows checkout: `forge fmt --check` reports CRLF diffs; the committed blobs are LF. See section 10.2. |
| Stateful invariant run | **256 runs × 500 depth = 128,000 calls, 0 reverts** |
| Authorization property fuzz | **10,000 runs passed** with `forge test --fuzz-runs 10000` |
| Main transfer gas | **202,290** (`transfer`), **224,966** (`transferFrom`) |
| Local Anvil deployment / API smoke | Deployment, `/health`, split planning, and empty reconciliation request passed in the earlier smoke run described in section 10.3 |
| Clean detached-checkout verification | Passed: root and `PartA/` Foundry runs (45 tests each) plus 78 off-chain tests in a fresh detached worktree built from the same source and tests |

No Part A Solidity changes were required for the B2/B3 integration. The only remaining items are documented limitations and non-blocking tool warnings in section 11.

---

## 2. Submission checklist

| Assignment deliverable | Location | Status |
|---|---|---|
| `contracts/` and `test/` runnable with `forge test` | `PartA/contracts/`, `PartA/test/` | Complete |
| `offchain/` with tests and one run command | `offchain/`, `npm test` | Complete |
| `README.md` with setup, pinned release, assumptions, unfinished items | `README.md`, `offchain/README.md` | Complete |
| `DESIGN.md` (Part C, max 2 pages) | `DESIGN.md` | Complete |
| AI/sources log (Part D) | `AI_LOG.md` | Included; recovered session/model metadata and five verification failures documented |
| Final report with requirement traceability and results | `REPORT.md` (this file) | Complete |

---

## 3. Architecture

### 3.1 On-chain (Part A)

```
T-REX v4.1.3
│
├── IdentityRegistry
│     ├── IdentityRegistryStorage
│     ├── TrustedIssuersRegistry
│     └── ClaimTopicsRegistry
│
├── ModularCompliance
│     └── TransferAuthorizationModule
│           ├── issue / revoke / revokeAll
│           ├── moduleCheck (view)
│           └── moduleTransferAction (consume once)
│
├── Token (stock T-REX Token)
│     ├── holder transfer / transferFrom → authorization required
│     ├── mint / burn / freeze / forcedTransfer / recovery → no holder authorization
│     └── recovery copies identity, balance, and freeze state
│
├── IssuanceController (agent operations)
│     └── burn / freeze / forcedTransfer / recovery / pause
│
└── IssuanceMinter (dedicated mint agent)
      └── mint(issuanceId, to, amount) → exactly-once issuance ID guard
```

The authorization and issuance logic are deliberately split:

- **Authorization** lives in a T-REX compliance module because holder transfers already pass through `ModularCompliance.canTransfer` and `transferred`. This preserves the standard `transfer(address,uint256)` and `transferFrom(address,address,uint256)` ABI.
- **Issuance** lives in a dedicated `IssuanceMinter` because exactly-once protection must be enforced where mint authority is held. The controller keeps the other agent operations.
- **Consumption** happens in `moduleTransferAction`, not `moduleCheck`, because `canTransfer` is a `view` call (`STATICCALL`). T-REX calls the action after the balance update; a revert rolls the whole transfer back atomically.

### 3.2 Off-chain (Part B)

```
HTTP (node:http)
  → PartBService (authorization, revocation, issuance, holder reads,
                  reconciliation, split planning)
      → ReconciliationService (B2 domain logic)
      → split.ts (B3 domain logic)
      → PartBDatabase (node:sqlite)
      → PartAChain (viem) / IssuanceSubmitter (durable signed-tx journal)
```

The separation is intentional:

- **Blockchain adapter:** `parta-chain.ts`, `viem-issuance-chain.ts`
- **Domain logic:** `partb-service.ts`, `reconciliation.ts`, `split.ts`, `submit-issuance.ts`
- **Persistence:** `database.ts`, `submission-journal.ts`
- **HTTP:** `http-server.ts`, `index.ts`

### 3.3 API surface

All routes except `/health` require a bearer `Authorization` header. Mutating routes
require an `Idempotency-Key`.

| Method and path | Purpose |
|---|---|
| `GET /health` | RPC connectivity and configured chain ID; unauthenticated. |
| `POST /transfers/authorize` | Issue a one-time transfer authorization for `{from,to,amount,expiry}`. |
| `GET /transfers/{authorizationId}` | Read authorization and on-chain validity. |
| `POST /transfers/revoke` | Revoke one authorization. |
| `POST /transfers/revoke-all` | Increment the token's authorization epoch in O(1). |
| `POST /issuances` | Submit `{issuanceId,to,amount}` to the issuance minter. |
| `GET /issuances/{issuanceId}` | Read backend issuance state and on-chain minted flag. |
| `GET /holders/{address}` | Read on-chain balance, decimals, and identity verification. |
| `POST /reconciliation/run` | Apply a canonical event batch and report discrepancies. |
| `POST /splits/plan` | Compute a whole-share split plan without submitting transactions. |

### 3.4 Persistence

SQLite stores:

- `idempotency_operations` — service-level idempotency records and stored HTTP results.
- `transfer_authorizations` — authorization snapshots, revocation epoch, and status.
- `issuance_requests` — issuance state, transaction linkage, and block number.
- `reconciliation_events` — event identity, canonical/finalized flags, and effect journal.
- `reconciled_balances` — expected and observed balance/frozen/address-frozen state.
- `canonical_blocks` — canonical block hash history.
- `reconciliation_discrepancies` — deduplicated findings by run/type/payload.

B1 tables are unchanged. B2 schema creation is additive; `ensureColumn` migrations add new columns to an existing B1 database without dropping or rewriting B1 data, including the authorization epoch column. Issuance signed transactions are persisted in an atomically written JSON journal before broadcast. All reconciliation writes for a batch run inside one `BEGIN IMMEDIATE` transaction.

### 3.5 Key implementation files

| File | Role |
|---|---|
| `PartA/contracts/TransferAuthorizationModule.sol` | One-time, expiring, revocable authorization module. |
| `PartA/contracts/IssuanceMinter.sol` | Exactly-once issuance-ID-protected mint agent. |
| `PartA/contracts/IssuanceController.sol` | Agent operations: burn, freeze, forced transfer, recovery, pause. |
| `PartA/test/PartA.t.sol` | R1–R6 integration tests, security tests, gas tests. |
| `PartA/test/Invariant.t.sol` | Handler-based supply/freeze invariants. |
| `offchain/src/database.ts` | B1 + B2 SQLite persistence and additive migrations. |
| `offchain/src/finality.ts` | Shared confirmation-depth and canonical-hash helpers. |
| `offchain/src/reconciliation.ts` | B2 validation, finality, reorg reversal/replacement, discrepancies. |
| `offchain/src/serialization.ts` | Bigint-safe JSON and canonical hashing. |
| `offchain/src/split.ts` | B3 bigint-only split math and conservation checks. |
| `offchain/src/partb-service.ts` | B1 workflows plus idempotent `reconcile`/`planSplit`. |
| `offchain/src/http-server.ts` | All HTTP routes and request validation. |
| `offchain/src/submit-issuance.ts` | Durable issuance submission and recovery. |
| `offchain/test/reconciliation.test.ts` | 34 B2 tests. |
| `offchain/test/split.test.ts` | 18 B3 tests. |
| `offchain/test/partb.test.ts` | 18 B1 tests plus migration and new endpoint integration tests. |

---

## 4. Part A — contracts and tests

### 4.1 Pinned release

The build is pinned to **T-REX 4.1.3**, not 4.1.5. T-REX 4.1.5 does not exist; the available v4 tags are `4.1.3` and `4.2.0-beta1`. The full pin table is in `VERSIONS.md`.

| Component | Version |
|---|---|
| T-REX | 4.1.3 (`b6c5fabf86e733ede017fef754d59eeb8f80e3f4`) |
| ONCHAINID | 2.2.1 |
| OpenZeppelin contracts / upgradeable | 4.9.6 |
| Solidity | 0.8.17 |

### 4.2 Requirement traceability

| Requirement | Implementation | Tests | Status |
|---|---|---|---|
| **R1** holder transfer requires backend authorization bound to token, sender, recipient, amount | `TransferAuthorizationModule.issue` stores the tuple; `moduleCheck` validates `_activeId[keccak256(token, from, to, amount)]` | `test_R1_*` (8 tests: happy path, wrong sender/recipient/amount/token, `transferFrom`, unverified recipient) | Pass |
| **R2** authorization is single-use | `moduleTransferAction` sets `used = true` and deletes the active tuple index; rogue self-bound compliance is rejected by checking `Token(token).compliance() == msg.sender` | `test_R2_*` (5 tests: reuse, duplicate id, unbound caller, view check, rogue compliance) | Pass |
| **R3** authorization expires | `_isValid` checks `block.timestamp < expiry`; `issue` rejects past expiry | `test_R3_*` (3 tests: expired, just-before-expiry, past expiry on issue) | Pass |
| **R4** revoke one / revoke all for a token | `revoke(id)` marks one authorization revoked; `revokeAll(token)` increments `tokenEpoch[token]` in O(1) | `test_R4_*` (5 tests: single revoke, revoke-all, token scoping, duplicate live tuple, revoke-after-use) | Pass |
| **R5** agent operations work without authorization and keep state consistent | `IssuanceController` wraps forced transfer/recovery with `beginAgentOp`/`endAgentOp`; `IssuanceMinter` handles mint; freeze/burn/pause are agent-only | `test_R5_*` (12 tests: mint, burn, forced transfer, full/partial freeze, auto-unfreeze, recovery, failed recovery, pause, unverified recipients, agent roles) | Pass |
| **R6** exactly-once issuance by ID | `IssuanceMinter.mint` records `minted[issuanceId]` and payload hash; duplicate IDs revert; failed token mint rolls back the record | `test_R6_*` (6 tests: first mint, same ID, different IDs, payload conflict, retry after failure, direct token mint bypass) | Pass |
| **Tests** at least one per requirement including failures | R1–R6 groups include negative cases | 42 integration tests | Pass |
| **Stateful fuzz / invariant** | Handler-based `TokenHandler` with real controller/module/token; separate exact-tuple authorization property | 2 invariants + reachability test + 10,000 property-fuzz runs | Pass |
| **Gas for main transfer path** | Measured end-to-end with real identity/compliance checks | 202,290 `transfer`; 224,966 `transferFrom` | Pass |
| **`forge test` from clean checkout** | Clean Foundry compilation and full test suite | Passed in a fresh detached worktree (`git worktree add --detach HEAD`) with the final working-tree patch applied | Pass |

### 4.3 Invariants

`PartA/test/Invariant.t.sol` uses a handler with eight real actions: mint, transfer, burn, forced transfer, partial freeze, partial unfreeze, address freeze, and revoke-all authorizations.

1. `invariant_supplyFullyBackedByActorBalances` — `totalSupply == Σ balanceOf(actor)`.
2. `invariant_frozenTokensNeverExceedBalance` — T-REX's partial-freeze invariant for every actor, including after burns and forced transfers.

Result: **256 runs × 500 depth = 128,000 calls, 0 reverts**, with all eight handler actions exercised. A separate reachability test proves the handler paths are not vacuous.

### 4.4 Security fix worth calling out

An earlier module version allowed any contract to self-bind as a compliance and call `moduleTransferAction`, which could consume a live authorization without moving tokens. The fix checks that the caller is the token's actual compliance:

```solidity
require(address(IToken(token).compliance()) == msg.sender, "not token compliance");
```

Regression tests: `test_R2_rogueComplianceCannotConsumeAuthorisation` and `test_R2_unboundCallerCannotConsumeAuthorisation`. The independent PoC used during development was removed from the final tree; the regression tests remain and fail if the guard is removed.

---

## 5. Part B1 — issuance submitter

`submitIssuance({ issuanceId, to, amount })` gets a mint on-chain exactly once despite the four failure modes in the assignment.

### 5.1 Persistence and recovery

Before broadcast, the submitter atomically writes a per-issuance JSON journal containing:

- the request (`issuanceId`, recipient, amount),
- the allocated nonce,
- the signed raw transaction,
- the locally computed transaction hash.

Each file is flushed and atomically renamed. On restart, the submitter reloads the journal and rebroadcasts the **same signed bytes**; it never signs a replacement transaction for a pending issuance.

### 5.2 Nonce policy

Only one issuance may be pending for the minter signer at a time. This serializes nonce allocation and avoids a later transaction making a dropped issuance's nonce unrecoverable. A different issuance is rejected until the pending request is resumed or reaches a terminal state.

### 5.3 Finality and reorgs

- The submitter's confirmation depth defaults to 12 blocks and counts the inclusion block as confirmation one.
- A receipt is accepted only when its block hash matches the canonical hash at that height.
- An orphaned receipt causes the original transaction to be rebroadcast.
- A reverted transaction is reported only after it is canonical and final.
- An RPC broadcast timeout is treated as an unknown outcome: the submitter checks the known hash and returns `pending` if it cannot prove inclusion.
- `IssuanceMinter.mint` is the final on-chain exactly-once guard; any repeated issuance ID reverts.
- If the on-chain minted flag is true while the local record is still `pending` or `failed` and no resumable transaction is known, the service repairs the record to `confirmed` instead of reporting a false failure. A pending record with a known transaction hash is left to the submitter so confirmation depth is still enforced.

### 5.4 B1 tests

`offchain/test/submit-issuance.test.ts` covers the four required scenarios plus nonce/duplicate behavior:

- RPC timeout after possible broadcast → known-hash reconciliation.
- Process restart mid-submission → journal reload and rebroadcast.
- Dropped transaction → same nonce/signed bytes rebroadcast.
- Included then reorged out → canonical check and rebroadcast.
- Confirmation depth before final status.
- Different payload for the same issuance ID rejected.
- Missing receipt treated as pending, not RPC failure.
- Nonce-too-low broadcast triggers known-hash reconciliation.

`offchain/test/partb.test.ts` additionally covers recovery of a minted issuance recorded as `pending` or `failed`, including the rule that a pending record with a recorded transaction still resumes through the submitter.

`offchain/test/viem-issuance-chain.test.ts` covers the viem adapter.

---

## 6. Part B2 — reconciliation

`POST /reconciliation/run` accepts a batch:

```json
{
  "token": "0x...",
  "currentHeadBlock": 120,
  "currentTimestamp": "1760000000",
  "canonicalBlockHashes": { "118": "0x...", "119": "0x..." },
  "fromBlock": 118,
  "toBlock": 119,
  "events": [],
  "balances": []
}
```

The endpoint applies finalized canonical events, returns the updated reconciliation result, state snapshot, and discrepancy list, and persists the state in SQLite. The `state` object contains balances, frozen amounts, outstanding authorizations with their epochs, issuances, and the canonical block hashes.

### 6.1 Event identity and idempotency

Event identity is exactly:

```text
(blockNumber, transactionHash, logIndex)
```

`blockHash` is canonical metadata, not identity. A transaction re-included after a reorg is a **replacement** of the same identity, not a second event.

- The same event repeated inside one batch is applied once.
- A finalized event with the same identity and a different block hash is reported as `event-identity-conflict` and not applied twice.
- Each run gets a deterministic `runId`: SHA-256 of the canonical normalized batch JSON.
- Discrepancy rows are unique on `(runId, type, payloadJson)`, so replaying a batch does not duplicate findings.
- The service-level `Idempotency-Key` replays the exact stored result and rejects a different payload with `409 idempotency_conflict`.

### 6.2 Confirmation depth and canonical chain

The confirmation convention matches B1: an event at block `B` is final when

```text
currentHeadBlock - B + 1 >= confirmationDepth
```

Events below that depth are returned in `pendingEvents` and not applied. The shared helper is in `offchain/src/finality.ts`.

An event is applied only when its `blockHash` matches the canonical hash for its block, from the batch or persisted history. Otherwise it is returned in `nonCanonicalEvents` and recorded as `non-canonical-event`. Balance snapshots are checked the same way (`non-canonical-balance-snapshot`).

### 6.3 Reorg handling

When a batch supplies a different hash for a block already stored as canonical:

1. Find the first diverged block.
2. Revert every finalized event at or after that block, newest first, including events in later blocks that the replacement batch does not mention.
3. Delete canonical block rows from that height upward.
4. Store the replacement canonical hashes.
5. Apply the replacement events.

Every applied event stores an effect journal (balance/frozen deltas, authorization and issuance prior state, cleared observations), so reversal is exact. A `reorg-detected` discrepancy records the old hash, new hash, and reverted event keys. A reorged-out event is reported as `non-canonical-event` before the reorg summary.

### 6.4 Reconciliation checks

| Check | Behavior |
|---|---|
| `unauthorized-transfer` | No matching authorization, tuple mismatch, expired, revoked, revoked-all, already consumed, or an expiry that cannot be evaluated because neither `event.blockTimestamp` nor `currentTimestamp` was supplied. |
| `duplicate-issuance` | Same issuance ID already observed or confirmed by a different transaction/block. |
| `conflicting-issuance` | On-chain token/recipient/amount differs from the backend record, or a failed record has a mint event. |
| `unexpected-issuance` | Issuance event has no backend request. |
| `missing-expected-issuance` | Confirmed backend issuance in the scan range has no observed mint event. |
| `balance-mismatch` | Observed balance differs from the expected ledger. |
| `frozen-balance-mismatch` | Observed frozen amount differs from expected. |
| `frozen-balance-invalid` | Frozen amount exceeds balance, a freeze would exceed balance, or an unfreeze exceeds the frozen amount. |
| `address-frozen-mismatch` | Observed address-frozen flag differs from expected. |
| `negative-balance` | An event would drive an expected balance below zero. |
| `non-canonical-event` / `non-canonical-balance-snapshot` | Hash does not match the canonical block at that height. |
| `reorg-detected` | Canonical divergence and the events it reverted. |
| `event-identity-conflict` | Same identity already finalized under another hash. |
| `authorization-mismatch` | Authorization event references an unknown record or a different tuple. |

Behavioral rules:

- Transfers update the expected ledger even when unauthorized, because chain state is the observed truth. The discrepancy records the authorization problem without hiding the balance change.
- Mint/burn transfers update balances; `issuance` events reconcile the backend issuance record only. This avoids double counting a mint.
- The first balance snapshot for a holder seeds the expected baseline; later snapshots are observations and never overwrite expected state.
- Freeze/unfreeze events adjust expected frozen amounts by actual deltas; snapshots compare observed frozen/address-frozen state without overwriting expected values.
- Agent operations are exempt via `agentOperation: true` or bracket events (`agent-operation-started` / `agent-operation-ended`), including brackets that span batches.
- Authorization expiry uses the event `blockTimestamp`, falling back to the batch `currentTimestamp`. A missing (or zero) timestamp is a discrepancy, not an implicit `0`; expiry is never silently skipped.
- `revokeAll` marks matching outstanding authorization rows `revoked-all` in SQLite at the token's new epoch, so reconciliation does not treat a token-wide revocation as locally valid.
- All reconciliation writes for a batch run in one `BEGIN IMMEDIATE` transaction.

### 6.5 B2 tests

`offchain/test/reconciliation.test.ts` contains **34 tests**, covering:

- finalized transfer applied once and consumes the matching authorization,
- confirmation depth and pending events,
- reprocessing a batch changes nothing,
- same-batch duplicate is a no-op,
- event identity includes transaction hash, so same-block/log events are distinct,
- non-canonical event rejected,
- reorged-out event reported before the reorg summary,
- reorg reversal and canonical replacement,
- reorg at an earlier block reverts later finalized events,
- re-included transaction re-applied after reversal,
- unauthorized transfer tracked with discrepancy,
- expired / revoked / consumed authorization cases,
- an authorization-backed transfer with no available timestamp is rejected rather than treated as unexpired,
- the result returns the updated balances, authorizations, issuances, and canonical hashes,
- explicit and bracketed agent operations,
- issuance confirm / duplicate / conflict / unexpected / missing / non-canonical,
- balance mismatch without overwriting expected ledger,
- first snapshot seeds baseline,
- frozen mismatch, freeze/unfreeze deltas, over-unfreeze rejection,
- address-frozen mismatch,
- non-canonical balance snapshot,
- observed frozen amount above balance,
- discrepancy persistence across replays,
- SQLite restart persistence,
- invalid batch rejected before writes.

---

## 7. Part B3 — stock split

`POST /splits/plan` is a pure calculation; it does not sign or submit transactions.

For each holder:

```text
scaled              = oldBalance * numerator
newBalance          = floor(scaled / denominator)
mintedTokens        = newBalance                  (compatibility alias)
tokensToMint        = newBalance - oldBalance     (net mint; negative means burn)
fractionalNumerator = scaled % denominator
```

`tokensToMint` is the amount the issuer should mint for that holder; `newBalance` is the resulting holding. All arithmetic is `bigint`; no `Number` or floating point is used. Rounding is always down, so no holder receives more than their exact entitlement. Fractional entitlements are reported as `fractionalNumerator/denominator` and are not minted.

The plan enforces exact conservation:

```text
sum(newBalance * denominator + fractionalNumerator) === oldSupply * numerator
sum(tokensToMint) === totalTokensToMint
newBalance === oldBalance + tokensToMint
```

It also checks `newBalance * denominator <= oldBalance * numerator` for every holder.

Validation rejects:

- duplicate holders (case-insensitive),
- invalid addresses,
- negative balances,
- non-bigint balances/ratios,
- non-array holder lists,
- zero or negative numerator/denominator.

Addresses are normalized to lowercase. The service stores the plan under its `Idempotency-Key` like the other mutations.

`offchain/test/split.test.ts` contains **18 tests**, including the 3-for-2 case, floor rounding, reverse 2-for-3, empty/zero/1-for-1 cases, values beyond `Number.MAX_SAFE_INTEGER`, conservation across several ratios, recorded numerator/denominator, `tokensToMint`/`newBalance` delta conservation, negative deltas for a reverse split, duplicates, invalid inputs, normalization, and non-array input.

---

## 8. Part C — design note summary

The full two-page design note is in [`DESIGN.md`](./DESIGN.md). Positions taken:

1. **Placement:** Authorization is a T-REX compliance module; issuance is a dedicated minter. Rejected: a token subclass (T-REX `transfer` is not virtual and the standard ABI must be preserved), ERC-20 allowance (not one-time/expiring/revocable), and controller-only minting (mixes mint authority with administrative agent operations).
2. **Roles and keys:** Token/compliance/registry owners are governance multisig/timelock roles; the backend key can only issue/revoke authorizations; controller and minter owners are separate operational roles; claim signer and API keys live in HSMs/secret storage. Contract-enforced limits are distinguished from off-chain process limits.
3. **Intervention:** A court reversal uses `IssuanceController.forceTransfer` after freezing the recipient if needed, with a backend ledger reversal and audit record. Wallet recovery uses `IssuanceController.recover`, which moves the full balance, copies partial/address freeze state, and deletes the old identity; the backend remaps the holder and revokes old authorizations.
4. **Split timing:** Snapshot at a finalized block, pause transfers, settle pending issuance, compute entitlements on total balances, mint, scale frozen amounts, revoke all outstanding authorizations, unpause, and reconcile. Pre-split authorizations must not remain usable after the split because their amount semantics change.
5. **Liquidity:** The design does not support a permissionless AMM directly. Every transfer needs a backend authorization and the pool must be a verified identity. A permissioned pool, RFQ/OTC flow, or dedicated AMM module with KYC'd LPs would be required; that costs composability and liquidity.
6. **Alternatives:** ERC-1400/ERC-1410 is the main alternative for partitioned security tokens and richer corporate-action metadata; ERC-3643 is preferable when on-chain identity and modular compliance are the priority.
7. **What I would change:** R6 is underspecified about mint authority. Exactly-once issuance is only as strong as the token's agent set; a token owner can add another agent and bypass `IssuanceMinter`. The implementation mitigates this with a dedicated minter and documented governance policy, but the requirement should explicitly constrain mint authority.

---

## 9. Part D — AI and sources log

[`AI_LOG.md`](./AI_LOG.md) records the tools used, the recovered OpenCode model/session
metadata, five examples of wrong or incomplete AI output and how each was caught, and the
primary sources that changed the implementation. The model/session metadata was recovered
from local OpenCode state; the log is explicit about what is recovered evidence versus
what is a summary of the repository record. It is not presented as a verbatim prompt
transcript.

---

## 10. Verification evidence

The verification commands below were run on 2026-10-31 from the stated directories and
the current working tree. Foundry commands used native Foundry 1.8.7, not the npm
`forge` wrapper.

### 10.1 Off-chain

| Command | Result |
|---|---|
| `npm run typecheck` | **Passed**, no TypeScript errors. |
| `npm test` | **78 tests, 78 pass, 0 fail, 0 skipped**. |
| `npm run build` | **Passed**. |
| `npm audit` | **Standalone audit unable to reach registry** (`ENOTFOUND registry.npmjs.org`). `npm ci --offline` in the earlier isolated checkout reported 0 vulnerabilities using locally available metadata; this does not replace a current registry-backed audit. |

Test file breakdown:

| File | Tests |
|---|---:|
| `offchain/test/partb.test.ts` | 18 |
| `offchain/test/reconciliation.test.ts` | 34 |
| `offchain/test/split.test.ts` | 18 |
| `offchain/test/submit-issuance.test.ts` | 6 |
| `offchain/test/viem-issuance-chain.test.ts` | 2 |
| **Total** | **78** |

The five added tests since the initial B2/B3 run cover the no-clock authorization expiry,
the returned reconciliation state, minted-but-pending/failed issuance repair,
`tokensToMint` conservation, and reverse-split negative deltas. Existing B1 tests remain and pass.

### 10.2 Foundry

| Command | Result |
|---|---|
| `forge clean` | **Passed**, exit code 0. |
| `forge build` | **Passed**; compilation successful. Two `block-timestamp` warnings remain at `TransferAuthorizationModule.sol:111` and `:318`; no contract changes were made to suppress them. |
| `forge fmt --check` | Not a clean gate on this Windows checkout. Git has `core.autocrlf=true`, so the working tree is CRLF while the committed blobs are LF; `forge fmt` reports the whole files as changed. This is a line-ending artifact, not a Solidity formatting failure in the committed blobs. |
| `forge test --fuzz-runs 10000` | **45 passed, 0 failed, 0 skipped**; the exact-tuple authorization property ran **10,000 cases**. |
| `forge test` in isolated detached checkout | Root and `PartA/` runs each passed **45/45**; clean compilation. |
| `forge test --gas-report` | **Passed**; `transfer`: **202,290** gas; `transferFrom`: **224,966** gas. |
| Stateful invariants | **256 runs × depth 500; 128,000 calls; 0 reverts**. Both supply-backing and frozen-balance invariants passed; all eight handler actions were exercised. |
| `git diff --check` | **Passed**; Git printed only LF→CRLF working-tree notices. |

The working-tree source and tests were also verified from a fresh detached worktree
(`git worktree add --detach HEAD`) with the working-tree patch applied: root `forge test`
and `PartA/ forge test` each passed **45/45**, and the off-chain suite passed **78/78**
with typecheck/build. The worktree used a junction to the existing `offchain/node_modules`;
no packages were installed. The clean copy was removed after the run.

### 10.3 Local deployment and API smoke test

Anvil 1.8.7 was started locally, and `PartA/script/Deploy.s.sol` deployed the contracts
to chain ID **31337**. This smoke run was made before the final review edits; the API was
configured with disposable Anvil accounts and a temporary, ignored `.env`; keys and
temporary state were removed after the test. On port **3124**, the following checks
passed:

- `GET /health` → `{"status":"ok","chainId":31337}`
- `POST /splits/plan` with a 3-for-2 split and balances `2` and `1`:
  - `oldSupply`: `"3"`
  - `totalMintedTokens`: `"4"`
  - `totalFractionalEntitlement`: `"1/2"`
- `POST /reconciliation/run` with an empty event batch returned a run ID and no
  discrepancies.

The final code additionally returns a `state` object from `/reconciliation/run` and the
`tokensToMint`/`newBalance` fields from `/splits/plan`; the unit suite covers both. The
API and Anvil processes were stopped, and the temporary `.env`, SQLite state, and
journal were removed. This smoke test verifies deployment startup and these API routes;
it does not exercise a live transfer, issuance, or reconciliation of on-chain events.

---

## 11. Assumptions, limitations, and unfinished items

1. **B2 is batch-driven.** `POST /reconciliation/run` reconciles the event batch supplied by the caller; it does not autonomously poll chain logs. Canonical/reorg logic is implemented for supplied batches and covered by tests, but was not verified against a live chain in this run.
2. **Finality is depth-based.** The service uses a configurable confirmation depth, not a chain finalized checkpoint. Production should choose a chain-appropriate depth.
3. **The token has 0 decimals.** B3 treats balances as whole shares; fractional entitlements are reported but not minted. A production split needs an issuer policy for fractional cash-in-lieu or rounding reserves.
4. **The backend is a trusted system of record.** Reconciliation detects drift, but the design is not trustless. A compromised backend key can authorize fraudulent transfers (though it cannot mint, burn, freeze, or force transfer).
5. **R6 depends on the token agent set.** `IssuanceMinter` enforces exactly-once issuance, but the token owner can add another agent. Production should use a timelock/multisig and an explicit agent-change policy; this is documented in `PartA/README.md` and `DESIGN.md`.
6. **Single-process signing.** Run one service process per signing account. The in-process nonce queues and SQLite/journal state do not coordinate multiple instances or external writers.
7. **No permissionless AMM support.** Every holder transfer requires a backend authorization; a standard AMM cannot execute atomically without a permissioned pool/RFQ flow or a dedicated module.
8. **Working-tree verification.** The final gates were run against the working tree and against a fresh detached worktree built from the same source and tests. A network clone of the final pushed commit has not been exercised.
9. **No external audit.** The code has extensive unit/integration/invariant tests and a security regression for the rogue-compliance issue, but it has not been professionally audited.
10. **Non-blocking tool warnings and audit limitation.** `forge build` reports two `block.timestamp` lint warnings. `npm audit` could not reach the registry (`ENOTFOUND registry.npmjs.org`), so current dependency vulnerabilities could not be revalidated. Neither condition changes the test results.
11. **AI-log provenance.** The log records model and session metadata recovered from local OpenCode state and the verification evidence preserved in the repository. It is explicit about what could not be recovered; it is not a verbatim prompt transcript.
12. **Repository visibility and sharing.** The GitHub repository is private. The assignment also requires sharing it with the reviewer; add the reviewer's handle under Settings → Collaborators before submitting.

---

## 12. How to run

### Contracts

```powershell
$forge = "$env:USERPROFILE\.foundry\bin\forge.exe"
Set-Location PartA
& $forge clean
& $forge build
& $forge fmt --check
& $forge test -vvv
```

### Off-chain service

```powershell
cd offchain
npm ci
npm run typecheck
npm test
npm run build
npm audit
```

### Start the API

```powershell
Set-Location offchain
# Configure .env with a reachable deployment, contract addresses, and separate keys.
npm start
```

Then use `GET /health` and the documented endpoints in `offchain/README.md`.

### Manual local API health check (Anvil)

Use three PowerShell terminals from the repository root. This procedure is for a
disposable local chain only; Anvil's test accounts and keys must never be used on a
public network.

**Terminal 1 — start Anvil:**

```powershell
& "$env:USERPROFILE\.foundry\bin\anvil.exe" --host 127.0.0.1 --port 8545 --chain-id 31337
```

Leave Anvil running. In Terminal 2, set the seven deployment variables documented
under “To deploy with the script” in `PartA/README.md`, using disposable Anvil accounts.
Then deploy from `PartA/`:

```powershell
Set-Location PartA
& "$env:USERPROFILE\.foundry\bin\forge.exe" script "script/Deploy.s.sol:Deploy" `
  --rpc-url "http://127.0.0.1:8545" --broadcast
```

After deployment succeeds, start the API in Terminal 2 (or another terminal). Its
ignored `offchain/.env` must point to this deployment; if addresses differ, update it
before starting:

```powershell
Set-Location ..\offchain
npm start
```

Wait for `server_started`. In Terminal 3, check the API (directory can be anywhere):

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:3000/health"
```

Expected response: `status` is `ok` and `chainId` is `31337`. Stop each process with
Ctrl+C. Restarting Anvil creates a new empty chain, so redeploy the contracts before
restarting the API. The root deployment instructions in `PartA/README.md` describe the
environment variables; never copy real production keys into this local test setup.

---

## 13. Conclusion

The verified work covers Part A, Part B1/B2/B3, the Part C design note, and the Part D AI/sources log: a real T-REX v4 deployment with holder-transfer authorization and exactly-once issuance (Part A), a durable issuance submitter and reconciliation engine with reorg handling and explicit state snapshots (B1/B2), a bigint-only stock-split planner with per-holder mint deltas (B3), and a design note (Part C). The automated tests, 10,000-run authorization property, invariants, and limited local deployment/API smoke checks pass. The unavailable registry-backed npm audit and the scope of the API smoke test are stated explicitly rather than inferred from unit tests.
