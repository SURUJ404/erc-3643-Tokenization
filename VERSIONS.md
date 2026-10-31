# Pinned versions

Part A is built against these exact versions. **Do not use `main` of either repo.**

| Component | Version | Identifier |
|---|---|---|
| T-REX | 4.1.3 | tag `4.1.3`, commit `b6c5fabf86e733ede017fef754d59eeb8f80e3f4` |
| ONCHAINID | 2.2.1 | npm `@onchain-id/solidity@2.2.1` |
| OpenZeppelin Contracts | 4.9.6 | `@openzeppelin/contracts@4.9.6` |
| OpenZeppelin Upgradeable | 4.9.6 | `@openzeppelin/contracts-upgradeable@4.9.6` |
| Solidity | 0.8.17 | exact pragma in T-REX, not `^0.8.17` |

**T-REX 4.1.5 does not exist.** The v4 tags are `4.1.3` and `4.2.0-beta1`; npm's
`@erc3643org/erc-3643@latest` is `4.1.3` and `beta` is `4.2.0-beta1`. The repository
therefore pins the latest stable v4 release, 4.1.3. Moving to `4.2.0-beta1` does not
change the integration points used here (`canTransfer` is still `view`, and
`forcedTransfer` still skips `canTransfer`).

## Why these

- `ERC-3643/ERC-3643` `main` (`2f0704dee9658ad9cd5b6ed82e7427da74c28345`) reports version 4.1.3, but it is a **branch**. Pin the tag, not the branch.
- T-REX 4.1.3's `package-lock.json` resolves `@onchain-id/solidity` to **2.2.1** and both OpenZeppelin packages to **4.9.6**.
- ONCHAINID `main` is the 0.8.27 / v5 line (`Structs.ClaimData` in `IERC735`). It does not compile against T-REX 4.1.3, which is exact-pinned to 0.8.17 and expects `bytes data` claims.

## Where this appears

- `PartA/README.md` — pinned release + commit, plus the 4.1.5 non-existence note.
- `PartA/foundry.toml` — `solc_version = "0.8.17"` and the dependency remappings.
- `PartA/package.json` — exact versions, no `^`.

## Remappings

Both Foundry configs map the vendored packages under `lib/`; no `node_modules` tree is
required to build or test.

From `PartA/foundry.toml`:

```
@openzeppelin/contracts/=lib/openzeppelin-contracts/
@openzeppelin/contracts-upgradeable/=lib/openzeppelin-contracts-upgradeable/
@onchain-id/solidity/=lib/onchain-id/
@erc3643org/erc-3643/=lib/erc-3643/
forge-std/=lib/forge-std/src/
```

The root `foundry.toml` uses the same mappings with a `PartA/` prefix
(`@openzeppelin/contracts/=PartA/lib/openzeppelin-contracts/`, and so on).

`forge-std` v1.9.7 is vendored under `PartA/lib/forge-std`.

## Reference copies

Read-only copies of the pinned sources used for review are in `reference/T-REX-4.1.3/`.
They keep their GPL-3.0 headers. If any are vendored into `contracts/`, keep the headers
and the license notice.
