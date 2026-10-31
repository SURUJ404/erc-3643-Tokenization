# Part D — AI and sources log

**Prepared:** 2026-10-31
**Project:** ERC-3643 (T-REX) permissioned-token take-home

This log records the AI tools I used, five places where their output was wrong or
incomplete, how I caught each one, and the primary sources that changed the design. I
recovered the model and session metadata from the local OpenCode state; the log is not a
verbatim prompt transcript, and it does not claim details that could not be recovered.

## 1. Tools and models

**OpenCode coding agent (primary implementation tool).** I used OpenCode for repository
inspection, Solidity and TypeScript implementation, test authoring, command execution,
and documentation. Two implementation sessions were recovered from the local OpenCode
SQLite session/message records:

| Session | UTC window (2026-10-30) | Assistant messages | Models recorded |
|---|---|---:|---|
| `ses_e757d7497ffej6N2PLtERmBjfN` | 01:52–03:16 | 163 | `deepseek-v4.1-flash-free` (162), `mimo-v2.6-flash-free` (1 at the end) |
| `ses_e71e3484affeec0zTv8TmBiDvz` | 18:40–19:49 | 193 | `mimo-v2.6-flash-free` (16 at the start), `deepseek-v4.1-flash-free` (177) |

That is 356 recorded assistant messages: 339 from `deepseek-v4.1-flash-free` and 17 from
`mimo-v2.6-flash-free`. The model changed only at the session boundaries; DeepSeek did
almost all of the implementation. The final review and documentation corrections on
2026-10-31 were also done in OpenCode with `deepseek-v4.1-flash-free`.

Tooling used through the agent: file read/write/edit, PowerShell, Git, Node.js/npm,
Foundry, and a read-only Node `DatabaseSync` query against the local OpenCode database to
recover the session metadata above.

An earlier draft of this log referred to GitHub Copilot. I found no recovered session
evidence for Copilot, so I removed that claim rather than keep an unsupported attribution.

**How the work was divided.** I supplied the requirements and the decision to use real
T-REX rather than a mock, reviewed the diffs, ran the gates, and decided which findings
to fix. The agent wrote most of the first implementation and tests, and drafted
documentation. The corrections below are the places where I did not accept its output
until I had reproduced or otherwise checked it.

## 2. Five wrong or incomplete outputs

### 2.1 It built a T-REX-shaped mock and called it Part A

**What the AI produced.** An `AuthorisedTREXToken` with a hand-rolled balance ledger,
plus `MockIdentityRegistry` and `MockModularCompliance`. The README itself said to
replace the harness with the pinned T-REX contracts later. No T-REX import appeared in
the integration path.

**How I caught it.** I compared the tree with the assignment, which explicitly asks for a
T-REX token with its identity registry and compliance contract, and checked the imports.
I also rejected the direction directly: no fake ERC-20 and no mocked T-REX in the main
integration test.

**Correction.** I pinned T-REX 4.1.3 (`b6c5fabf86e733ede017fef754d59eeb8f80e3f4`) and
rewrote the fixture around the real `Token`, `IdentityRegistry`,
`IdentityRegistryStorage`, `TrustedIssuersRegistry`, `ClaimTopicsRegistry`,
`ModularCompliance`, and ONCHAINID identities. The old harness was moved aside and then
removed from the submission. The final integration tests import the real contracts; the
only mocks left are in unit-test adapters for the off-chain chain port.

### 2.2 The tests passed for the wrong reason

**What the AI produced.** Two R1 tests expected the revert string `"auth unavailable"`,
but the contract checked `a.token == token` first. For an unknown id the struct is
zeroed, so the actual revert was `"wrong token"`: `forge test` reported 12 passed and 2
failed. Separately, the first “invariant” test ran 256 × 500 calls but about 121.9k of
the 128,000 calls reverted, because the fuzzer called permissioned entry points with
random senders. It summed three hard-coded addresses and explored essentially no
successful state transitions.

**How I caught it.** I read the failure output rather than only the pass count
(`wrong token != auth unavailable`), then read the invariant call table instead of
treating a green invariant as proof. The call table showed zero successful transfers,
issues, or burns.

**Correction.** The contract tests were rewritten with `forge-std`, a real T-REX fixture,
fixed actors, and a handler targeted with `targetContract`. A reachability test proves
the handler paths execute. The final invariant run is 256 × 500 = 128,000 calls with 0
reverts. A separate authorization tuple property runs for 10,000 fuzz cases.

### 2.3 Any contract could self-bind and burn a live authorization

**What the AI produced.** The module trusted
`IModularCompliance(msg.sender).getTokenBound()` and allowed a caller to bind itself as
its own compliance. An attacker contract could self-bind, return the real token address,
and call `moduleTransferAction(from, to, amount)`. The module marked the authorization
used and deleted the active tuple without any token transfer. Because the tuple is
public in the issuance event, anyone could grief a pending approval.

**How I caught it.** I wrote an independent adversarial PoC and ran it against the module.
The attack call succeeded and `isAuthorisationValid(id)` became false with no balance
change. After the fix, the same harness expected the new revert and the authorization
stayed valid.

**Correction.** `moduleTransferAction` now requires the caller to be the token's actual
compliance:

```solidity
require(address(IToken(token).compliance()) == msg.sender, "not token compliance");
```

Regression tests: `test_R2_rogueComplianceCannotConsumeAuthorisation` and
`test_R2_unboundCallerCannotConsumeAuthorisation`.

### 2.4 Reorg reversal re-applied the original deltas instead of their inverse

**What the AI produced.** When a reorg invalidated a finalized event, the reversal loop
called `applyBalanceDelta(delta)` and `applyFrozenDelta(delta)` with the stored delta.
That applied the original change a second time instead of undoing it, so a reorged-out
transfer moved the expected ledger further in the wrong direction.

**How I caught it.** The B2 reorg tests compared the expected balances after a
replacement batch. The values did not return to the pre-event baseline, and the test
failure pointed at the sign of the reversal. The agent then confirmed the bug in its own
message before changing the code.

**Correction.** Reversal now applies `-delta` in reverse order for both balance and
frozen deltas, and the tests cover reorg reversal, replacement, a reorg at an earlier
block that also reverts later events, and re-inclusion of a transaction after reversal.

### 2.5 Reconciliation could treat an unknown expiry as fresh, and revoke-all did not reach SQLite

**What the AI produced.** The reconciliation code used
`event.blockTimestamp ?? batch.currentTimestamp ?? 0n`. A missing clock therefore became
time zero, so an authorization that might already have expired was accepted and consumed.
Separately, `revokeAll` incremented the on-chain epoch but left matching
`transfer_authorizations` rows at `valid` in SQLite, so local status and reconciliation
could disagree with the chain. The final review also found that a minted issuance left
`pending`/`failed` could be reported as a failure even though no resubmission was
possible, and that B3's `mintedTokens` field was ambiguous about whether it meant the
post-split balance or the additional tokens to mint.

**How I caught it.** I read the fallback against the R3 expiry requirement, read the
`revokeAll` path against the persisted authorization rows, and added regression tests
before changing behavior. For the missing-clock case the test asserts a discrepancy and
that the authorization remains unconsumed. For revoke-all the test asserts the database
row is `revoked-all` before the on-chain status is queried again. The issuance and split
cases are covered by new tests as well.

**Correction.**

- Reconciliation requires an event `blockTimestamp` or batch `currentTimestamp`; if
  neither is available (or the value is zero), the transfer is reported as
  `unauthorized-transfer` and the authorization is not consumed.
- `transfer_authorizations` stores the token epoch. `revokeAll` marks outstanding rows
  `revoked-all` at the new epoch, and new authorizations capture the current epoch.
- A minted issuance recorded as `pending`/`failed` is repaired to `confirmed` only when
  no resumable transaction exists. A pending record with a known transaction hash still
  goes through the submitter so confirmation depth is enforced.
- B3 reports per-holder `newBalance` and `tokensToMint` (`newBalance - oldBalance`) and a
  plan-level `totalTokensToMint`, while retaining `mintedTokens` as the post-split total
  for compatibility.

## 3. Primary sources actually read

- **The take-home assignment PDF**, all sections, including the Part A–D requirements,
  the clean-clone and one-command test requirements, and the private-repository rule.
- **T-REX 4.1.3 source**, tag `4.1.3`, commit
  `b6c5fabf86e733ede017fef754d59eeb8f80e3f4`. The files that changed the design were
  `contracts/token/Token.sol`, `contracts/token/IToken.sol`,
  `contracts/token/TokenStorage.sol`, `contracts/compliance/modular/ModularCompliance.sol`,
  `contracts/compliance/modular/modules/IModule.sol`,
  `contracts/compliance/modular/modules/AbstractModule.sol`,
  `contracts/compliance/modular/MCStorage.sol`, and `contracts/roles/AgentRole.sol`.
  In particular, `canTransfer` is a `view` call, `moduleTransferAction` runs after the
  balance update, `forcedTransfer` skips `canTransfer`, and agent roles are
  all-or-nothing. Those facts determined where authorization is consumed and why the
  controller brackets agent operations. A pinned copy of the relevant files is under
  `reference/T-REX-4.1.3/`.
- **ONCHAINID 2.2.1 contracts and the T-REX identity/claim interfaces**, vendored under
  `PartA/lib/onchain-id/`. These determined the real claim-signing and identity
  registration setup rather than a `verified[address] = true` shortcut.
- **OpenZeppelin 4.9.6 contracts**, as used by T-REX and the controller (`Ownable`,
  reentrancy and math primitives).
- **npm registry metadata and GitHub tags** for `@erc3643org/erc-3643`. This is how I
  confirmed that 4.1.5 is not a release: the v4 tags are 4.1.3 and 4.2.0-beta1, and
  `latest` is 4.1.3. The pin table is in `VERSIONS.md`.
- **Node.js 24 documentation** for `node:sqlite`, `node:test`, the built-in HTTP server,
  and `--env-file-if-exists`.
- **viem 2.57.13 documentation and types** for public/wallet clients, EIP-1559 and
  legacy fees, raw transaction serialization, and receipt handling.
- **Foundry documentation and actual `forge` output** for `forge test`, fuzz runs,
  invariant handlers, gas reports, and the `fmt` behavior on this Windows checkout.
- **ERC-3643 interface semantics as implemented by the pinned T-REX contracts.** I used
  the contract interfaces and the T-REX implementation as the primary source for exact
  behavior (identity registry checks, modular compliance hooks, agent operations) rather
  than relying on a secondary summary.

## 4. Verification discipline and residual limits

I treated AI output as a draft, not as evidence. The checks I actually ran on the final
working tree were:

- `forge test` from the repository root and from `PartA/`: **45 passed, 0 failed**.
- `forge test --fuzz-runs 10000`: the authorization tuple property passed 10,000 cases.
- Stateful invariants: **256 runs × 500 depth = 128,000 calls, 0 reverts**, with a
  reachability test for the handler.
- `npm run typecheck`, `npm test`, and `npm run build`: typecheck and build passed;
  **78 off-chain tests passed**.
- A local Anvil deployment and API smoke test for `/health`, `/splits/plan`, and an empty
  `/reconciliation/run` passed in the earlier smoke run. It did not exercise a live
  transfer, issuance, or on-chain event reconciliation.
- `npm audit` could not reach the npm registry (`ENOTFOUND registry.npmjs.org`), so I do
  not claim a current vulnerability scan.
- `forge fmt --check` is not a clean gate on this Windows checkout because Git has
  `core.autocrlf=true` and the working tree is CRLF while the committed blobs are LF.
  This is a line-ending artifact, not a formatting failure in the committed source.

The remaining limitations are documented in `REPORT.md`: B2 is batch-driven rather than
an autonomous indexer, finality is depth-based rather than a finalized checkpoint, the
token has zero decimals, the backend is a trusted system of record, the token owner can
still change the agent set, and there has been no professional audit. The GitHub
repository is private; reviewer access still needs to be granted before submission.
