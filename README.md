# ERC-3643 (T-REX) permissioned token — Parts A–D

This repository contains **Part A** and the off-chain **Part B** service of a real
T-REX deployment in Foundry, a backend-issued one-time transfer authorisation module,
an exactly-once issuance minter, a TypeScript authorization/issuance API, event
reconciliation with reorg recovery, and bigint stock-split planning.

## Submission documents

| Document | Contents |
|---|---|
| [`REPORT.md`](./REPORT.md) | Final report: requirement traceability, architecture, implementation, verification results, assumptions, and limitations. |
| [`DESIGN.md`](./DESIGN.md) | Part C design note: placement, roles/keys, intervention, split timing, liquidity, alternatives, and the riskiest requirement. |
| [`AI_LOG.md`](./AI_LOG.md) | Part D AI and sources log, with the verification failures and primary sources that changed the implementation. |
| [`PartA/README.md`](./PartA/README.md) | Contract design, R1–R6 test matrix, gas, invariants, and trust assumptions. |
| [`offchain/README.md`](./offchain/README.md) | Part B setup, API endpoints, B1/B2/B3 design, persistence, and operational details. |

## Pinned release — 4.1.3, not 4.1.5

**T-REX 4.1.5 does not exist.** The v4 tags are `4.1.3` and `4.2.0-beta1`; npm
`@erc3643org/erc-3643@latest` is `4.1.3`. The build is pinned to the latest stable v4
release:

| Component | Version |
|---|---|
| T-REX | **4.1.3** (`b6c5fabf86e733ede017fef754d59eeb8f80e3f4`) |
| ONCHAINID | **2.2.1** |
| OpenZeppelin (contracts + upgradeable) | **4.9.6** |
| Solidity | **0.8.17** |

All dependency sources are vendored under `PartA/lib/`; `forge test` does not need
`npm install`. See `VERSIONS.md` for details.

## Architecture

The implementation uses the requested T-REX component layout. **The dependency is
pinned to T-REX 4.1.3, not 4.1.5:** version 4.1.5 is not an available release.

```
T-REX v4.1.3
│
├── Identity Registry
│
├── ModularCompliance
│       │
│       └── TransferAuthorizationModule
│
└── Token
       │
       ├── holder transfer → authorization required by compliance
       ├── mint           → no authorization
       ├── burn           → no authorization
       ├── freeze         → no authorization
       ├── forcedTransfer → no authorization
       └── recovery       → no authorization

IssuanceController (agent operations)
       │
       ├── burn / freeze / forcedTransfer / recovery / pause

IssuanceMinter (dedicated mint agent)
       │
       └── mint(issuanceId, to, amount) → exactly-once mint protection
```

The Identity Registry verifies holders, while ModularCompliance calls the bound
authorization module for holder transfers. Agent operations do not require or consume a
holder authorization. `IssuanceMinter` owns minting and tracks each issuance id; the
controller retains the other agent-only administrative operations.

## What is implemented

- **Holder `transfer` / `transferFrom`** require a backend-issued authorisation bound to
  `(token, from, to, amount)`, with expiry, one-time use, single revoke, and O(1)
  per-token revoke-all.
- **`mint` / `burn` / `freeze` / `forcedTransfer` / `recovery`** do not require an
  authorisation and do not consume one. The controller brackets forced transfer and
  recovery with an agent-op flag so the module leaves authorisation state untouched.
- **`IssuanceMinter.mint(issuanceId, to, amount)`** mints exactly once. Any repeated
  issuance ID reverts; a new ID is required for another issuance. The
  minter and controller are the only token agents, and only the minter exposes minting.
- The token is stock `Token`; the standard `transfer(address,uint256)` and
  `transferFrom(address,address,uint256)` ABI is preserved. No mock token, registry,
  compliance, or identity is used in the integration path.

### Why consumption is post-transfer

`ModularCompliance.canTransfer` is `view`, so `moduleCheck` cannot write state (the EVM
uses `STATICCALL`). The module consumes the authorisation in `moduleTransferAction`,
which T-REX calls after the balance update. If it reverts, the transfer and all state
changes roll back atomically.

## Layout

| Path | Contents |
|---|---|
| `PartA/contracts/` | `TransferAuthorizationModule.sol`, `IssuanceController.sol`, `IssuanceMinter.sol` |
| `PartA/test/` | Full real T-REX fixture, R1–R6 tests, handler invariant, authorization fuzz properties |
| `PartA/script/` | Foundry deployment script |
| `PartA/lib/` | Vendored pinned dependencies + forge-std |
| `offchain/` | Part B HTTP API, SQLite persistence, viem adapters, signed-tx journals, and tests |
| `PartA/README.md` | Detailed design, test matrix, gas, trust assumptions |
| `REPORT.md` | Final submission report and verification evidence |
| `DESIGN.md` | Part C design note |
| `AI_LOG.md` | Part D AI and sources log |
| `VERSIONS.md` | Pin table and 4.1.5 note |

### Part B file map

Part B is in `offchain/`. Its main implementation files are:

| File | Purpose |
|---|---|
| `offchain/src/config.ts` | Loads and validates environment configuration. |
| `offchain/src/database.ts` | SQLite schema, migrations, and persistence for idempotency/operation results, authorizations, issuances, and reconciliation state. |
| `offchain/src/finality.ts` | Shared confirmation-depth and canonical-hash helpers used by B1 and B2. |
| `offchain/src/http-server.ts` | HTTP server, request validation, authentication, and API routes. |
| `offchain/src/index.ts` | Application entry point and startup wiring. |
| `offchain/src/parta-chain.ts` | viem adapter for reading the deployed Part A contracts. |
| `offchain/src/partb-service.ts` | Authorization, revocation, issuance, holder-read, reconciliation, and split-planning workflows. |
| `offchain/src/partb-types.ts` | Shared Part B domain and service types. |
| `offchain/src/reconciliation.ts` | B2 event validation, finality, canonical/reorg handling, and discrepancy detection. |
| `offchain/src/serialization.ts` | Bigint-safe JSON serialization and canonical hashing. |
| `offchain/src/split.ts` | B3 bigint-only split planning and conservation checks. |
| `offchain/src/submit-issuance.ts` | Durable, retryable issuance transaction submission. |
| `offchain/src/viem-issuance-chain.ts` | viem implementation of the issuance-chain interface. |
| `offchain/test/partb.test.ts` | B1 service and API tests plus new endpoint integration tests. |
| `offchain/test/reconciliation.test.ts` | B2 finality, reorg, authorization, issuance, balance, and persistence tests. |
| `offchain/test/split.test.ts` | B3 rounding, conservation, over-allocation, and validation tests. |
| `offchain/test/viem-issuance-chain.test.ts` | Issuance-chain adapter tests. |
| `offchain/.env.example` | Example environment configuration. |
| `offchain/README.md` | Part B setup, API endpoints, B2/B3 design, and operational details. |

## Run

From the repository root or from `PartA/`:

```powershell
forge test
forge test -vv
```

Run the off-chain API tests and type-check from `offchain/`:

```powershell
npm ci
npm run typecheck
npm test
npm run build
```

See [`offchain/README.md`](./offchain/README.md) for environment setup, endpoints,
durability and single-process signing constraints.

- **45 Foundry tests pass** (42 integration, 1 authorization tuple property, and 2 invariant/reachability tests); the property was run for **10,000 fuzz cases**.
- **78 off-chain tests pass**. The latest `npm audit` could not reach the npm registry, so do not treat it as a current vulnerability scan.
- Reconciliation returns the updated backend state alongside discrepancies. It refuses to
  evaluate an authorization's expiry without an event `blockTimestamp` or batch
  `currentTimestamp`, and `revokeAll` invalidates matching authorization rows in SQLite.
- `CONFIRMATION_DEPTH` defaults to **12**; the inclusion block counts as confirmation one.
- Stateful invariant: 256 runs × 500 depth = **128,000 calls, 0 reverts**, with all eight
  handler actions exercised. Invariants: supply is fully backed by actor balances; frozen
  tokens never exceed balances.
- Main holder transfer path: **≈202k gas** (`transfer`), **≈225k** (`transferFrom`),
  measured end-to-end including T-REX claim verification and authorisation consumption.
  See `PartA/README.md` for the exact numbers.

Deployment script:

```powershell
$env:PRIVATE_KEY = "0x..."
$env:BACKEND_PRIVATE_KEY = "0x..."
$env:GOVERNANCE_OWNER = "0x..."
$env:BACKEND = "0x..."
$env:CONTROLLER_OWNER = "0x..."
$env:MINTER_OWNER = "0x..."
$env:CLAIM_SIGNER = "0x..."
forge script PartA/script/Deploy.s.sol --rpc-url $RPC_URL --broadcast
```

`BACKEND_PRIVATE_KEY` must derive the configured `BACKEND` address; it performs the
authorization module's backend-only controller wiring.

## Main trust assumptions

- The token owner, compliance owner, registry owner, controller owner, and minter owner
  are trusted governance roles. In production they should be a multisig / timelock.
- Keep the token's agent list limited to `IssuanceController` and `IssuanceMinter`.
  The controller brackets forced transfer/recovery with the module; the minter only
  exposes issuance-id-protected minting.
- The **compliance owner can remove the module**, which disables authorisation. This is
  inherent to `ModularCompliance`; monitor `ModuleRemoved` and put ownership behind a
  timelock.
- The backend key can issue/revoke authorisations but cannot mint, burn, freeze, or force
  transfer. The controller owner can perform administrative agent operations, while the
  minter owner can mint; keep both separate from the backend key.

Detailed assumptions, the R1–R6 test matrix, and design notes are in
`PartA/README.md`.
