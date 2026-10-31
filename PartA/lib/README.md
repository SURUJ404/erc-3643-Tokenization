# Vendored dependencies

These directories are exact copies of the pinned npm packages, committed so that
`forge test` works from a clean clone without running `npm install`.

| Directory | Package | Version |
|---|---|---|
| `erc-3643/` | `@erc3643org/erc-3643` | 4.1.3 |
| `onchain-id/` | `@onchain-id/solidity` | 2.2.1 |
| `openzeppelin-contracts/` | `@openzeppelin/contracts` | 4.9.6 |
| `openzeppelin-contracts-upgradeable/` | `@openzeppelin/contracts-upgradeable` | 4.9.6 |
| `forge-std/` | `foundry-rs/forge-std` | 1.9.7 |

The package `package.json`, `README`, and license files are kept inside each directory.
`PartA/package.json` / `package-lock.json` record the same pins and can be used to
reinstall the packages if desired; they are not required by the build.

Remappings live in `foundry.toml`.
