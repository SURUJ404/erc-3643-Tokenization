# Part B — authorization, issuance, reconciliation, and split planning

The off-chain service uses Node.js built-ins for HTTP and SQLite, and viem for
interaction with the real Part A T-REX contracts. It contains:

- **B1** — the durable authorization/issuance API and the issuance submitter.
- **B2** — event reconciliation, finality handling, and canonical/reorg recovery.
- **B3** — deterministic, bigint-only stock-split planning.

It does not replace or mock the Part A contracts. The code is split into four layers:
blockchain adapters (`parta-chain.ts`, `viem-issuance-chain.ts`) → domain logic
(`partb-service.ts`, `reconciliation.ts`, `split.ts`, `submit-issuance.ts`) →
persistence (`database.ts`, `submission-journal.ts`) → HTTP (`http-server.ts`,
`index.ts`).

## Requirements and setup

- Node.js 24 or later (`node:sqlite` is used).
- A running deployment from `PartA/script/Deploy.s.sol`.
- A funded backend key matching `TransferAuthorizationModule.backend`.
- A separate funded minter key that owns the deployed `IssuanceMinter`.
- A strong API key of at least 32 characters.

From `offchain/`:

```powershell
npm ci
Copy-Item .env.example .env
```

Set every address and secret in `.env` to the actual local or target deployment.
The zero addresses and zero private keys in `.env.example` are placeholders and will
fail deployment validation. `DATABASE_PATH` and
`ISSUANCE_JOURNAL_DIRECTORY` should point to durable, access-controlled storage.

Start the service:

```powershell
npm run build
npm test
npm start
```

The HTTP server binds to `127.0.0.1`; it is not exposed to a network interface by
default. Startup checks the configured chain ID, deployed bytecode, token/compliance/
authorization-module wiring, module backend/controller, minter owner, and T-REX agent
roles. `/health` is unauthenticated and reports RPC connectivity and chain ID. All
other routes require `Authorization: Bearer <API_KEY>`.

## API

Amounts are integer strings in token base units (not decimal display units). The token
used by Part A has zero decimals, so a base unit is one whole share. Authorization expiry
is a positive Unix timestamp in seconds. Mutating requests require an
`Idempotency-Key` header (1–128 printable characters); use the same key and payload
to resume an uncertain request. A key cannot be reused for a different payload.
Responses with HTTP `202` are pending, not successful; retry using the same key.

| Method and path | Purpose |
|---|---|
| `GET /health` | Check RPC connectivity and configured chain ID. |
| `POST /transfers/authorize` | Issue authorization for `{ "from", "to", "amount", "expiry" }`. Optional `token` must equal the configured token. |
| `GET /transfers/{authorizationId}` | Read authorization and validity from the configured module. |
| `POST /transfers/revoke` | Revoke `{ "authorizationId" }`. |
| `POST /transfers/revoke-all` | Increment the configured token's authorization epoch; optional `token` must match. |
| `POST /issuances` | Submit `{ "issuanceId", "to", "amount" }` to the configured issuance minter. Optional `token` must match. |
| `GET /issuances/{issuanceId}` | Read the backend record and on-chain minted flag. |
| `GET /holders/{address}` | Read on-chain balance, decimals, and identity verification for one address. |
| `POST /reconciliation/run` | Apply a canonical event batch and report discrepancies. |
| `POST /splits/plan` | Compute a whole-share split plan without submitting transactions. |

Authorization IDs are derived from the backend address and idempotency key. A transfer
authorization is bound on-chain to the configured token, sender, recipient, amount, and
expiry. Status is computed from on-chain state, including consumed, revoked, token-wide
revocation epoch, and expiry.

An issuance ID is globally bound to its token, recipient, and amount in backend storage,
and protected against replay by `IssuanceMinter` on-chain. A failed, canonical mint
transaction may be retried with the same issuance ID and payload using a **new**
idempotency key. A pending mint must be retried with its original key. If the on-chain
minted flag is already true while the local record is still `pending` or `failed` and no
resumable transaction is known, the service repairs the record to `confirmed` instead of
resubmitting it and reporting a false failure.

The holder endpoint is deliberately a single-address lookup. It is not a general
transfer-history index, and SQLite is not treated as the source of truth for on-chain
balances or authorization validity.

## B2 reconciliation

`POST /reconciliation/run` accepts one batch. Both new mutation endpoints require the
same bearer API key and `Idempotency-Key` behavior as the B1 routes.

```json
{
  "token": "0x...",
  "currentHeadBlock": 120,
  "currentTimestamp": "1760000000",
  "canonicalBlockHashes": {
    "118": "0x...",
    "119": "0x..."
  },
  "fromBlock": 118,
  "toBlock": 119,
  "events": [
    {
      "kind": "transfer",
      "blockNumber": 118,
      "blockHash": "0x...",
      "transactionHash": "0x...",
      "logIndex": 2,
      "from": "0x...",
      "to": "0x...",
      "amount": "100"
    }
  ],
  "balances": [
    {
      "holder": "0x...",
      "balance": "900",
      "frozenAmount": "0",
      "addressFrozen": false,
      "blockNumber": 118,
      "blockHash": "0x...",
      "transactionHash": "0x..."
    }
  ]
}
```

`token` is optional per event and per batch; it defaults to the configured token. Events
for any other token are rejected. `fromBlock`/`toBlock` are optional and only bound the
missing-issuance scan.

Supported event kinds:

| Kind | Required fields | Effect |
|---|---|---|
| `transfer` | `from`, `to`, `amount` | Updates expected balances; mints/burns are zero-address transfers. |
| `issuance` | `issuanceId`, `to`, `amount` | Reconciles the backend issuance record only. |
| `tokens-frozen` | `holder`, `amount` | Increases expected frozen amount. |
| `tokens-unfrozen` | `holder`, `amount` | Decreases expected frozen amount. |
| `address-frozen` | `holder`, `isFrozen` | Updates expected address-frozen flag. |
| `authorization-consumed` | `authorizationId` | Marks an authorization consumed. |
| `authorization-revoked` | `authorizationId` | Marks an authorization revoked. |
| `agent-operation-started` / `ended` | — | Brackets agent operations in one transaction. |

Events may also carry `agentOperation: true`, `owner`, and `blockTimestamp`. The explicit
flag or a bracket pair exempts transfers from the holder-authorization check. Bracket
state is resolved across the batch and persisted finalized history, so a bracket may
span calls.

Authorization expiry is evaluated with `event.blockTimestamp`, falling back to the batch
`currentTimestamp`. If a non-agent transfer matches an authorization but neither timestamp
is present (or the supplied value is zero), the transfer is reported as
`unauthorized-transfer` with reason `cannot be evaluated without ...` and the
authorization is left unconsumed. Expiry is never silently treated as time zero.

### Event identity and idempotency

Event identity is exactly:

```text
(blockNumber, transactionHash, logIndex)
```

`blockHash` is chain metadata, not identity. A transaction re-included after a reorg is
therefore a **replacement** of the same identity, not a second event. The same event
repeated in one batch is a no-op after the first application. Finalized events with the
same identity and a different block hash are reported as `event-identity-conflict` and
are not applied twice.

Each run also gets a deterministic `runId`: the SHA-256 of the canonical, normalized
batch JSON. Discrepancy rows are unique on `(runId, type, payloadJson)`, so replaying a
batch does not duplicate findings. Service-level `Idempotency-Key` records additionally
replay the exact stored HTTP result for the same payload and reject a different payload
with `409 idempotency_conflict`.

### Confirmation depth and canonical chain

`CONFIRMATION_DEPTH` uses the same convention as the B1 submitter: the inclusion block
counts as confirmation one. An event at block `B` is final when:

```text
currentHeadBlock - B + 1 >= confirmationDepth
```

Events below the depth are returned in `pendingEvents` and are not applied. The depth is
shared through `finality.ts`, so B1 and B2 cannot drift into different definitions.

An event is applied only when its `blockHash` matches the canonical hash for its block,
either from this batch or from persisted canonical history. Otherwise it is returned in
`nonCanonicalEvents` and recorded as `non-canonical-event`. Balance snapshots are checked
the same way (`non-canonical-balance-snapshot`).

When a batch supplies a different hash for a block already stored as canonical, the
service treats it as a reorg:

1. Find the first diverged block.
2. Revert every finalized event at or after that block, newest first, including events in
   later blocks that the replacement batch does not mention.
3. Delete canonical block rows from that height upward.
4. Store the replacement canonical hashes.
5. Apply the replacement events.

Every applied event stores an effect journal (balance/frozen deltas, authorization and
issuance prior state, cleared observations) so reversal is exact. A reorg produces a
`reorg-detected` discrepancy with the old hash, new hash, and reverted event keys.

### Reconciliation checks

The batch response contains `runId`, the post-batch `state` (balances, frozen amounts,
outstanding authorizations with their epochs, issuances, and canonical block hashes),
`appliedEvents`, `skippedEvents`, `pendingEvents`, `finalizedEvents`, `revertedEvents`,
`nonCanonicalEvents`, and `discrepancies`.

Discrepancy types:

- `unauthorized-transfer` — no matching authorization, tuple mismatch, expired, revoked,
  revoked-all, already consumed, or an expiry that cannot be evaluated because no
  timestamp was supplied.
- `duplicate-issuance` — the same issuance ID was already observed or confirmed by a
  different transaction/block.
- `conflicting-issuance` — the on-chain token/recipient/amount differs from the backend
  record, or a failed record has a mint event.
- `unexpected-issuance` — an issuance event has no backend request.
- `missing-expected-issuance` — a confirmed backend issuance in the scan range has no
  observed mint event.
- `balance-mismatch` — observed balance differs from the expected ledger.
- `frozen-balance-mismatch` — observed frozen amount differs from the expected amount.
- `frozen-balance-invalid` — frozen amount exceeds balance, a freeze would exceed the
  balance, or an unfreeze exceeds the frozen amount.
- `address-frozen-mismatch` — observed address-frozen flag differs from expected.
- `negative-balance` — an event would drive an expected balance below zero.
- `non-canonical-event` / `non-canonical-balance-snapshot` — hash does not match the
  canonical block at that height.
- `reorg-detected` — canonical divergence and the events it reverted.
- `event-identity-conflict` — the same identity was already finalized under another hash.
- `authorization-mismatch` — an authorization event references an unknown record or a
  different tuple.

Transfers always update the expected ledger even when unauthorized, because chain state is
the observed truth; the discrepancy records the authorization problem without hiding the
balance change. Mint/burn transfers update balances, while `issuance` events reconcile the
backend issuance record only. This avoids double counting a mint. The first balance
snapshot for a holder seeds the expected baseline; later snapshots are observations and
never overwrite expected state.

## B3 stock-split planning

`POST /splits/plan` is a pure calculation; it does not sign or submit transactions.

```json
{
  "token": "0x...",
  "numerator": "3",
  "denominator": "2",
  "holders": [
    { "holder": "0x...", "balance": "2" },
    { "holder": "0x...", "balance": "1" }
  ]
}
```

For each holder:

```text
scaled              = oldBalance * numerator
newBalance          = floor(scaled / denominator)
mintedTokens        = newBalance                  (compatibility alias)
tokensToMint        = newBalance - oldBalance     (net mint; negative means burn)
fractionalNumerator = scaled % denominator
```

`tokensToMint` is the amount the issuer should mint for that holder; `newBalance` is the
resulting holding. All arithmetic is `bigint`; no `Number` or floating point is used.
Rounding is always down, so no holder receives more than their exact entitlement.
Fractional entitlements are reported as `fractionalNumerator/denominator` and are not
minted.

The plan enforces exact conservation:

```text
sum(newBalance * denominator + fractionalNumerator) === oldSupply * numerator
sum(tokensToMint) === totalTokensToMint
newBalance === oldBalance + tokensToMint
```

It also checks that `newBalance * denominator <= oldBalance * numerator` for every
holder. Duplicate holders (case-insensitive), invalid addresses, negative balances,
non-bigint values, and zero/negative ratios are rejected. The response includes the old
supply, post-split total (`totalMintedTokens`), net delta (`totalTokensToMint`), total
fractional entitlement, and per-holder entitlements. The service stores the result under
its `Idempotency-Key` exactly like the other mutations.

## Durable state and operations

SQLite stores idempotency records, authorization snapshots, issuance state, reconciliation
events/effects, canonical block hashes, expected/observed balances, and discrepancies.
Issuance signed transactions are recorded in an atomically written JSON journal before
broadcast. Backend authorization/revocation transactions are also saved as signed raw
transactions before broadcast. On retry, the service rebroadcasts the same bytes rather
than signing a second transaction for that operation.

All reconciliation writes for a batch run inside one `BEGIN IMMEDIATE` transaction. A
failure rolls back the entire batch. Schema creation is additive; `ensureColumn`
migrations add B2 columns to an existing B1 database without dropping or rewriting B1
tables. Existing B1 databases remain readable.

Run **one service process per signing account**. The in-process nonce queues do not
coordinate multiple service instances or other writers using either account. Do not
delete or restore the SQLite database or issuance journal independently: they are
transaction-critical recovery state. Protect both files and `.env` from unauthorized
access and backups.

`CONFIRMATION_DEPTH` defaults to **12**; the inclusion block counts as confirmation one.
Production should choose a chain-appropriate depth or use a finalized checkpoint where
available. `FEE_MODE` is `eip1559` by default and can be set to `legacy` for networks
that do not support EIP-1559 transactions.

## Issuance finality

The submitter uses **viem** for transaction construction, signing, RPC reads, and raw
transaction broadcast. The tests use a deterministic mocked `IssuanceChain` adapter; no
live Anvil node or RPC endpoint is required for the unit suite.

Before any broadcast, the submitter atomically writes the request, nonce, signed raw
transaction, and locally computed transaction hash to a per-issuance JSON journal. Each
file is flushed and atomically renamed. A restart reloads and rebroadcasts the exact
same signed bytes; it never signs a replacement transaction for a pending issuance.

Only one issuance may be pending for the minter signer at a time. This serializes nonce
allocation and avoids later transactions making a dropped issuance's nonce unrecoverable.
A different issuance is rejected until the pending request is resumed or reaches a
terminal state.

An RPC broadcast timeout is treated as an unknown outcome, not a failed transaction.
The submitter checks the known hash, then returns an explicit `pending` result if it
cannot prove inclusion. The caller must retry the same request until the result is
`confirmed`; `pending` is never a successful issuance result. A dropped transaction is
rebroadcast unchanged on the next call. A receipt is accepted only when its block hash
matches the canonical hash at that height; an orphaned receipt causes the original
transaction to be rebroadcast. A reverted transaction is reported only after it is
canonical and final.

The submitter's default confirmation depth is 12 blocks, configurable at construction.
It counts the inclusion block as confirmation one. This is a practical threshold, not a
claim of absolute finality; use a chain's finalized checkpoint where available.
On-chain `IssuanceMinter.mint` is the final exactly-once guard: it records each issuance
ID before minting and reverts on every repeated ID. A transaction reverted by the token
rolls back that record so the original issuance can be retried.

The viem adapter estimates gas with a 20% margin and supports both EIP-1559 and legacy
fee modes.

## Tests

From `offchain/`:

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm audit
```

The suite covers B1 authorization/issuance durability, B2 finality/reorg/authorization/
issuance/balance/frozen reconciliation and restart persistence, and B3 rounding,
conservation, over-allocation, duplicate-holder, and invalid-input cases. It currently
runs **78 tests, all passing**. The unit tests do not require a live chain; the manual API
smoke test uses Anvil and the Part A deployment script.
