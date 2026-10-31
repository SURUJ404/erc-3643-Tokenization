# Part A — ERC-3643 (T-REX) transfer authorisations + exactly-once issuance

A real T-REX v4 deployment with:

- **stock `Token`**, real `IdentityRegistry` (+ `IdentityRegistryStorage`,
  `TrustedIssuersRegistry`, `ClaimTopicsRegistry`), real `ModularCompliance`, and
  ONCHAINID identities / claim signatures;
- a `TransferAuthorizationModule` bound as a real compliance module, so every
  holder-initiated `transfer` / `transferFrom` needs a backend-issued, one-time,
  expiring, revocable authorisation;
- an `IssuanceMinter` dedicated to minting with exactly-once protection per `issuanceId`,
  separate from the `IssuanceController` for other agent-only operations.

No mock token, mock registry, or mock compliance is used by the integration tests.

## Version pin — why 4.1.3 and not 4.1.5

**T-REX 4.1.5 does not exist.** I checked both source repositories and npm:

| Source | Available v4 tags / versions |
|---|---|
| `ERC-3643/ERC-3643` GitHub tags | `4.1.3`, `4.2.0-beta1` |
| `T-REX-Network/T-REX` GitHub tags | `4.1.3`, `4.2.0-beta1`, `5.0.0-beta*` |
| `@erc3643org/erc-3643` npm | `latest = 4.1.3`, `beta = 4.2.0-beta1` |

The build is pinned to the latest stable v4 release:

| Component | Version | Identifier |
|---|---|---|
| T-REX | **4.1.3** | tag `4.1.3`, commit `b6c5fabf86e733ede017fef754d59eeb8f80e3f4` |
| ONCHAINID | **2.2.1** | `@onchain-id/solidity@2.2.1` |
| OpenZeppelin Contracts | **4.9.6** | `@openzeppelin/contracts@4.9.6` |
| OpenZeppelin Upgradeable | **4.9.6** | `@openzeppelin/contracts-upgradeable@4.9.6` |
| Solidity | **0.8.17** | exact pragma, matching T-REX |

`4.2.0-beta1` has the same relevant `canTransfer` / `forcedTransfer` behaviour, but it is
a beta. If the exercise actually meant "latest v4", 4.1.3 is the correct stable pin. The
integration points are unchanged if the pin is moved to 4.2.0-beta1.

## Architecture

The deployment follows this T-REX component layout. The version is pinned to **4.1.3**;
T-REX **4.1.5 is not an available release**.

```
T-REX v4.1.3
│
├── Identity Registry
│       └── IdentityRegistryStorage / TrustedIssuersRegistry / ClaimTopicsRegistry
│
├── ModularCompliance
│       │
│       └── TransferAuthorizationModule (real IModule, bound via addModule)
│               └── backend-issued authorization:
│                   token / from / to / amount / expiry
│
└── Token (stock T-REX Token)
       │
       ├── holder transfer → compliance requires authorization
       ├── mint           → no authorization
       ├── burn           → no authorization
       ├── freeze         → no authorization
       ├── forcedTransfer → no authorization
       └── recovery       → no authorization

IssuanceController (agent operations)
       │
       └── burn / freeze / forcedTransfer / recovery / pause

IssuanceMinter (dedicated mint agent)
       │
       └── mint(issuanceId, to, amount) → exactly-once mint protection
```

The Identity Registry performs holder verification; ModularCompliance evaluates the
holder-transfer authorization through the bound module. Controller-only agent operations
bypass that holder authorization path. Forced transfers and recovery are bracketed by the
controller so the module does not consume holder authorizations for those operations.

### Holder transfers

```
holder → Token.transfer(to, amount)
          ├── IdentityRegistry.isVerified(to)                  (real KYC)
          ├── ModularCompliance.canTransfer(from, to, amount)  (view)
          │     └── TransferAuthorizationModule.moduleCheck    (view: is auth live?)
          ├── balances update
          └── ModularCompliance.transferred(from, to, amount)
                └── TransferAuthorizationModule.moduleTransferAction
                      └── mark used + delete active tuple index
```

T-REX 4.1.3's `Token.transfer` and `transferFrom` are not `virtual`, and the standard
`transfer(address,uint256)` ABI must be preserved. The authorisation is therefore looked
up by `(token, from, to, amount)` inside the module — no extra calldata parameter and no
alternate selector.

### Why consumption is in `moduleTransferAction`, not `moduleCheck`

`ModularCompliance.canTransfer` is `view`, so the EVM performs a `STATICCALL` and
`moduleCheck` cannot write state. The one-time consumption is done in
`moduleTransferAction`, which T-REX calls **after** the balance update. The whole
transaction is atomic: if `moduleTransferAction` reverts, the token transfer and all
module writes roll back together. This is the intended T-REX split between a view check
and a post-transfer action.

### Agent operations

`forcedTransfer` and `recoveryAddress` do **not** call `canTransfer`, but they do call
`compliance.transferred`, which reaches `moduleTransferAction`. To distinguish an agent
operation from a holder transfer, the controller brackets those calls:

```
IssuanceController.forceTransfer(...)
    module.beginAgentOp()
    token.forcedTransfer(...)
    module.endAgentOp()
```

`moduleTransferAction` sees the flag, returns without touching authorisation state, and
the controller clears the flag. If the token call reverts, the whole transaction
(including the flag) reverts, so the flag can never get stuck. `agentOperationActive` is
asserted to be `false` after both successful and failed agent operations in the tests.

`mint` and `burn` use `moduleMintAction` / `moduleBurnAction`, which are no-ops for
authorisation state. Freeze, unfreeze, and pause never touch authorisation state.

## Contracts

| File | Purpose |
|---|---|
| `contracts/TransferAuthorizationModule.sol` | `IModule` implementation: issue / check / consume / revoke / revoke-all, per-token epoch, agent-op flag. |
| `contracts/IssuanceController.sol` | Agent-operation wrappers for burn, freeze, forced transfer, recovery, and pause. |
| `contracts/IssuanceMinter.sol` | Dedicated mint agent. Idempotent `mint` and public `minted` issuance-id mapping. |
| `test/Base.t.sol` | Full real T-REX + ONCHAINID fixture (registries, claims, compliance, token, controller, investors). |
| `test/PartA.t.sol` | R1–R6 tests, failure cases, security tests, gas measurement. |
| `test/Invariant.t.sol` | Handler-based stateful invariant test. |
| `test/AuthorizationFuzz.t.sol` | Fuzz property verifying exact tuple binding for stored authorizations. |
| `script/Deploy.s.sol` | Full Foundry deployment script. |

## Authorisation lifecycle

- `issue(id, token, from, to, amount, expiry)` — backend only. The id is globally unique
  for the module; `(token, from, to, amount)` can have at most one **live**
  authorisation. A dead (used / revoked / expired / old-epoch) tuple can be re-issued.
- `moduleCheck` — true only if the tuple's active id is live:
  `block.timestamp < expiry`, not used, not revoked, and matching `tokenEpoch[token]`.
- `moduleTransferAction` — consumes exactly once and deletes the tuple index.
- `revoke(id)` — single authorisation.
- `revokeAll(token)` — increments `tokenEpoch[token]`, invalidating every outstanding
  authorisation for that token in **O(1)** without enumeration. Authorisations for other
  tokens are unaffected.

## Exactly-once issuance

`IssuanceMinter.mint(issuanceId, to, amount)`:

1. `issuanceId` must be non-zero.
2. The payload hash is `keccak256(abi.encode(to, amount))`.
3. First use → record hash, call `Token.mint`, emit.
4. Any repeated id reverts: a matching payload reverts `IssuanceAlreadyMinted`; a
   different recipient or amount reverts `IssuanceIdConflict(issuanceId)`.
5. A revert in `Token.mint` rolls the mapping and payload hash back, so a failed mint can be retried with the
   same id.

Only `IssuanceMinter` exposes a mint operation; `IssuanceController` remains an agent for
its administrative operations. Keep the token's agent list limited to these two
contracts so no other account can bypass issuance-id protection by calling `Token.mint`.

## Requirement coverage

| Requirement | Tests |
|---|---|
| **R1** authorisation binds token / sender / recipient / amount | `test_R1_*` — happy path, wrong sender, wrong recipient, wrong amount, wrong token, `transferFrom`, unverified recipient |
| **R2** single use | `test_R2_*` — reuse, duplicate id, unbound caller, rogue self-bound compliance |
| **R3** expiry | `test_R3_*` — expired, exact expiry boundary, just before expiry, past expiry on issue |
| **R4** revoke one / all | `test_R4_*` — single revoke, revoke-all, per-token isolation, duplicate live tuple, revoke-after-use |
| **R5** agent ops without authorisation + consistent state | `test_R5_*` — mint, forced transfer, burn, full freeze, partial freeze, auto-unfreeze, recovery (identity + freeze copy), failed recovery, pause, unverified recipients, dedicated agents |
| **R6** exactly-once issuance | `test_R6_*` — first mint, repeated ID reverts, payload conflict, distinct IDs, retry after failure, direct `mint` bypass rejected |
| R1–R6 failure cases | included in every group above |

`forge test --fuzz-runs 10000` result: **45 tests passed, 0 failed, 0 skipped**:
42 integration tests, 1 authorization tuple property test (10,000 generated cases),
and 2 invariant/reachability tests.

## Stateful invariant test

`TokenHandler` exposes eight actions: `mint`, `transfer`, `burn`, `forceTransfer`,
`freezePartial`, `unfreezePartial`, `freezeAddress`, `revokeAllAuthorisations`, and uses
fixed actors with the real controller / module / token. It skips actions that cannot
succeed rather than swallowing reverts, so the call table reflects real state transitions.

Two invariants are checked after every call:

1. `invariant_supplyFullyBackedByActorBalances` — `totalSupply == Σ balanceOf(actor)`.
2. `invariant_frozenTokensNeverExceedBalance` — T-REX's partial-freeze invariant for
   every actor, including after burns and forced transfers that auto-unfreeze.

Result: **256 runs × 500 depth = 128,000 calls, 0 reverts**, all eight handler actions
exercised. A separate `test_handlerActionsAreReachable` proves each handler path produces
at least one successful state transition.

## Gas

Measured with `forge test --match-test test_gas -vv` (Solidity 0.8.17, optimizer 200,
including T-REX identity/claim verification, the compliance module check, balance writes,
and one-time authorisation consumption):

| Path | Gas |
|---|---|
| `transfer` with authorisation (main holder path) | **202,290** |
| `transferFrom` with authorisation | **224,966** |

This is the cold, end-to-end path. The dominant costs are the real `isVerified` claim
checks and the authorisation `SSTORE` / tuple-index delete; the UI-visible transfer cost
should be quoted as ≈200k gas.

## Running

From `PartA/`:

```powershell
forge test           # integration, fuzz, and invariant tests
forge test -vv       # gas logs for test_gas_*
```

All Solidity dependencies are vendored under `lib/` at the pinned versions (see
`lib/README.md`), so `forge test` does **not** require `npm install`. `package.json` and
`package-lock.json` record the same pins if you prefer to reinstall them.

From the repository root, `forge test` also works via the root `foundry.toml`:

```powershell
forge test
```

Built and tested with Foundry 1.8.7 and solc 0.8.17.

To deploy with the script:

```powershell
$env:PRIVATE_KEY = "0x..."
$env:BACKEND_PRIVATE_KEY = "0x..."
$env:GOVERNANCE_OWNER = "0x..."
$env:BACKEND = "0x..."
$env:CONTROLLER_OWNER = "0x..."
$env:MINTER_OWNER = "0x..."
$env:CLAIM_SIGNER = "0x..."
forge script script/Deploy.s.sol --rpc-url $RPC_URL --broadcast
```

The deployment key temporarily manages the newly created claim issuer while the script
adds the claim signer and governance management key. Before deployment completes, the
deployment key is removed and claim-issuer management is held by `GOVERNANCE_OWNER`.
`BACKEND_PRIVATE_KEY` must derive the configured `BACKEND` address; the script uses it
to perform the module's backend-only controller wiring.

The deployment key and claim signer must each be distinct from the governance, backend,
controller-owner, and minter-owner addresses. T-REX contracts are handed to
`GOVERNANCE_OWNER`; use a multisig for production. The script leaves the token unpaused
with the controller and minter as agents.
Register investor identities / claims and then mint through `IssuanceMinter`.

## Trust assumptions and limitations

T-REX is an owner-governed permissioned token. The following are **trusted** and must be
a multisig / timelock in production:

- **Token owner** — can add/remove agents, replace the identity registry or compliance,
  and unpause. Keep the agent list limited to `IssuanceController` and `IssuanceMinter`.
  The controller brackets forced transfers/recovery with the module; the minter exposes
  only issuance-id-protected minting.
- **Compliance owner** — can remove the module, which disables authorisation entirely.
  This is inherent to `ModularCompliance`; monitor `ModuleRemoved` and put compliance
  ownership behind a timelock.
- **Backend key** — can issue and revoke authorisations. Compromise lets an attacker
  authorise holder transfers, but cannot mint, burn, freeze, or force transfer. It cannot
  bypass `isVerified` / compliance checks.
- **Controller owner** — can burn, freeze, force transfer, recover, and pause.
  **Minter owner** — can mint. Protect both roles with separate operational keys and
  multisig ownership.
- **Registry owner / trusted issuers** — can change KYC requirements and trusted claim
  issuers. Standard T-REX governance assumptions.

Other notes:

- `bindCompliance` is callable by any contract that wants to self-bind (the standard
  T-REX `IModule` flow). `moduleTransferAction` rejects a caller unless
  `Token(token).compliance() == msg.sender`, so a rogue self-bound compliance cannot
  consume a live authorisation. This is covered by
  `test_R2_rogueComplianceCannotConsumeAuthorisation`.
- Expiry uses `block.timestamp`. Validator drift is seconds; choose expiries accordingly.
- `revoke(id)` on a used authorisation reverts (`already used`); backend retries should
  treat that as success, or query `getAuthorisation(id).used` first.

## License

The exercise contracts are GPL-3.0, matching the pinned T-REX sources.
