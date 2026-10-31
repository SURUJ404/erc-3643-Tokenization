# Part C — Design Note

The implementation is a real T-REX v4.1.3 deployment, not a mock.

## 1. Placement

**Authorization lives in `TransferAuthorizationModule`, a T-REX compliance module. Issuance lives in `IssuanceMinter`, a dedicated mint agent. `IssuanceController` owns the other agent operations.**

T-REX already routes holder transfers through `ModularCompliance.canTransfer` and `transferred`, so a module can reject a transfer in the view check and consume the authorization after the balance update. `canTransfer` is a `view` call, so consumption must happen in `moduleTransferAction`; if consumption reverts, the whole transfer rolls back atomically.

I rejected a token subclass because T-REX 4.1.3's `transfer`/`transferFrom` are not `virtual` and the standard ERC-20 ABI must be preserved. I rejected an ERC-20 allowance because it is not one-time, expiring, individually revocable, or backend-bound. I rejected controller-only minting because it mixes mint authority with burn, freeze, forced transfer, recovery, and pause; a separate minter makes the exactly-once guard explicit.

If authorizations were signed off-chain and carried in the holder's transaction, the module would verify an EIP-712 signature over `(token, from, to, amount, expiry, nonce)` instead of stored state. The backend would only sign; the holder would pay gas and submit. Replay protection would move to a consumed-nonce mapping. Expiry and revoke-all would still work, but individual revocation would need an on-chain revocation list or short expiries. This removes the backend issue transaction but adds holder fee/UX burden and weakens direct revocation; I kept stored authorizations for backend control and simple revocation.

## 2. Roles and keys

| Role / key | Can do | Production location | Enforced by |
|---|---|---|---|
| **Token owner** | Agents, registry/compliance, pause | Governance multisig + timelock | T-REX `onlyOwner` |
| **Compliance owner** | Modules, bind authorization module | Governance multisig + timelock; monitor `ModuleRemoved` | `ModularCompliance` `onlyOwner` |
| **Registry owner** | Trusted issuers/topics, identities | Governance multisig | Registry `onlyOwner` / agent roles |
| **Claim signer** | KYC claims | HSM/secret manager | ONCHAINID signature and purpose checks |
| **Backend key** | Issue/revoke one, revoke-all, `setController` once | Backend HSM; never governance | `TransferAuthorizationModule.onlyBackend`; immutable `backend` |
| **Controller owner** | Burn, freeze, force transfer, recovery, pause | Operations multisig/timelock, separate from backend | `IssuanceController.onlyOwner` |
| **Minter owner** | Mint | Treasury/issuance multisig, separate from controller | `IssuanceMinter.onlyOwner` |
| **Deployment key** | Deploy/wire temporarily | Ephemeral environment; removed before handover | Script transfers ownership away |
| **API key / SQLite / journal** | HTTP auth; idempotency/journal state | Secret manager; access-controlled storage | Off-chain process only |

**Contract-enforced:** tuple binding, single use, expiry, per-token revocation epoch, agent-only operations, issuance-ID uniqueness, identity/compliance checks, and ownership/agent roles. **Off-chain-enforced:** business rules, API auth, idempotency, nonce allocation, journaling, reconciliation, and split planning. The off-chain process cannot bypass an on-chain check.

**Upgrade/replace:** the T-REX contracts are non-upgradeable, so there is no proxy admin. The token owner can replace the registry or compliance, and the compliance owner can remove the authorization module; both should sit behind a timelock. Replacing a contract means deploying a new one and migrating state. The token owner can also add an agent, which is the main residual centralization risk (section 7).

## 3. Intervention

**(a) Court orders a completed transfer reversed.** Holder A transferred 100 tokens to B. If B may dispose of them, the controller owner first calls `IssuanceController.setAddressFrozen(B, true)`. Then `IssuanceController.forceTransfer(B, A, 100)` brackets `token.forcedTransfer` with `beginAgentOp`/`endAgentOp`; the module does not require or consume a holder authorization. T-REX auto-unfreezes the amount needed from B's partial freeze, and A must still be verified. The backend appends a ledger reversal with case ID, operator, reason, and transaction hash, then records an `agentOperation` event so B2 reconciles it. If B no longer has enough tokens, an exact on-chain reversal is impossible: freeze first, recover what remains, and settle the shortfall off-chain. Do not claim a reversal the token ledger did not make.

**(b) Holder loses a wallet.** The investor proves control of the new wallet, whose ONCHAINID has a management key with purpose 1 and valid KYC claims. The controller owner calls `IssuanceController.recover(lostWallet, newWallet, investorOnchainID)`, which brackets `token.recoveryAddress`. T-REX registers the new identity, forced-transfers the full lost balance, copies partial-freeze and address-freeze state, and deletes the old identity. The backend maps the investor to the new wallet, marks the old wallet lost, revokes every outstanding authorization for the old wallet (treating used/expired IDs as success), and records the recovery event and transaction hash. B2 then reconciles the new wallet's balance and freeze state.

## 4. Split timing

`planSplit` is pure; it does not execute the split. Frozen tokens receive their full entitlement because the plan uses total balances, but the operator must scale frozen amounts by the same ratio with a documented rounding rule. Outstanding authorizations would otherwise remain valid, which is wrong after a split: an authorization for 2 pre-split tokens would transfer 2 post-split tokens, a different economic amount.

**What should happen:** snapshot at a finalized block, pause transfers, settle or explicitly defer pending issuance, compute the plan on total balances, mint, scale frozen amounts with the same conservative rounding, revoke all outstanding authorizations (`revokeAll`), unpause, and reconcile. Fractional entitlements should be handled by issuer policy (cash-in-lieu or a rounding reserve), not by minting fractions, because the token has zero decimals. Pre-split authorizations must be re-issued with post-split amounts.

## 5. Liquidity

The design does **not** support a permissionless AMM directly. Every holder transfer needs a backend authorization bound to the exact tuple, and the pool would need to be a verified identity with a registered ONCHAINID. Even then, each swap needs a fresh authorization or a module change.

What would support it: a permissioned pool with KYC'd LPs, the pool registered as a verified holder, and a dedicated module permitting pool↔holder transfers under pool-specific rules; or an RFQ/OTC flow where the backend signs an authorization just-in-time; or a regulated venue that already performs KYC and settlement. The cost is composability and liquidity: no permissionless LP access, no atomic DeFi composability, added backend latency/key risk, and fragmented liquidity. That may be the right trade-off for private securities, but it is not an AMM.

## 6. Alternatives

**ERC-1400 / ERC-1410** is the main alternative for permissioned security tokens. ERC-1400 supports partitioned tranches, document references, and corporate-action metadata; ERC-1410 adds partially fungible partitions. Choose ERC-1400 when the asset needs multiple share classes/tranches or richer on-chain corporate-action data. Choose ERC-3643 when on-chain identity, modular compliance, and the T-REX ecosystem matter more. A simple ERC-1404 allowlist is adequate for a single-jurisdiction Reg D token but offers less identity/compliance infrastructure.

## 7. What I would change

**R6 is underspecified about mint authority.** It says the same issuance ID must never mint twice, but not where that is enforced or who may hold mint authority. I enforced it in `IssuanceMinter`, but the token owner can add another agent, and that agent could call `Token.mint` directly and bypass the issuance-ID guard. The guarantee is therefore conditional on governance, not absolute.

I would require mint authority to be exclusive to the issuance contract, or require the token's agent set to be immutable/constrained by policy. In production I would put token ownership behind a timelock/multisig with an explicit agent-change policy and monitor `AgentAdded`/`AgentRemoved`. The README and this note document the residual risk rather than hiding it.
