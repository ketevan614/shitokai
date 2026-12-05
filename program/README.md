# Mandate Vault (Solana program)

The user's signed spending limits for the AI agent, enforced on chain. The agent has its own
key. It can only reserve money for a lot inside the mandate and pay the mandate's merchant for a
lot it reserved. Spec: `PROJECT_BRIEF.md` §8.1. How the auction uses it: `apps/auction/API.md`.

- Program id: `HxQ8h4dENXL4RrkFE3TnUCJLyVSnxqwZ4Hy4BTrFHPPC` (devnet)
- Test-USDC mint: `3fycx4nVqsmiLnc3yfMS6i8F1TBT9ozESYuY3R3qPds7` (devnet, 6 decimals)
- Anchor 1.2.2, Agave CLI 4.4.2, SBPF v3. Devnet and test tokens only.

## Toolchain (why these versions)

Devnet only accepts new programs and upgrades built as SBPF v3 (SIMD-0500). Older bytecode fails
at deploy with `Detected sbpf_version required by the executable which are not enabled`.

- Agave CLI 4.4.2: `sh -c "$(curl -sSfL https://release.anza.xyz/v4.4.2/install)"`
- Anchor 1.2.2: `avm install 1.2.2 && avm use 1.2.2`. It builds with platform-tools v1.57 (Rust
  1.95) and SBPF v3. Anchor 1.1.x hardcodes platform-tools v1.52 and builds v0, which devnet
  rejects. On Ubuntu 22.04 the Anchor 1.2.2 binary prints a `GLIBC_2.39` warning; it still works.
- Host Rust 1.100.1 (`rust-toolchain.toml`), for the IDL build and the tests: LiteSVM 0.18
  (LiteSVM 0.10 cannot load SBPF v3 programs) needs Agave 4.3 crates, which need a recent Rust.

## Layout

| Path | What |
|---|---|
| `programs/mandate-vault/src/lib.rs` | instructions and account constraints |
| `programs/mandate-vault/src/state.rs` | `Mandate`, `BidAuth`, `Rail`, `BidStatus`, `CreateMandateArgs` |
| `programs/mandate-vault/src/errors.rs` | named errors, codes 6000+ (order matters) |
| `programs/mandate-vault/src/events.rs` | one event per instruction; `LotSettled` is what the auction verifies |
| `programs/mandate-vault/tests/mandate_vault.rs` | Rust tests on LiteSVM (no validator) |
| `idl/` | IDL and TS types, copied from `target/` after a build (`target/` is not committed) |
| `client/index.ts` | TS client: PDAs, hashes, `send`, `getLotSettled`, Explorer links |
| `scripts/setup-devnet.ts` | keys, SOL, test-USDC mint, 50,000 test USDC to the user, prints `.env` |
| `scripts/devnet-flow.ts` | one real devnet run with Explorer links, including a rejected bid |

## Build and test (WSL)

```bash
cd program
anchor build                    # program .so + IDL
anchor test                     # build, then cargo test (LiteSVM)
pnpm --filter @autobroker/program idl   # copy IDL and types into idl/ (then commit them)
```

## Devnet

The devnet RPC faucet is closed, so test SOL comes from https://faucet.solana.com (sign in with
GitHub for 5 SOL). Fund one key, `keys/funder-keypair.json`; everything else is paid from it.

```bash
pnpm --filter @autobroker/program setup:devnet    # repo root: creates keys, prints the funder address if it has no SOL
# fund the funder address at https://faucet.solana.com, then from program/:
anchor deploy --provider.cluster devnet --provider.wallet ../keys/funder-keypair.json   # ~1.5 SOL while deploying, ~0.71 stays as rent
pnpm --filter @autobroker/program setup:devnet    # again: SOL to user/agent/merchant, test-USDC mint, 50,000 to user
pnpm --filter @autobroker/program flow:devnet     # one real run; prints Explorer links
```

The funder is the program's upgrade authority. Share `keys/` with teammates only directly, never
through git.

### Verified run on devnet (2026-12-05, `flow:devnet`)

Program: [HxQ8h4…FHPPC](https://explorer.solana.com/address/HxQ8h4dENXL4RrkFE3TnUCJLyVSnxqwZ4Hy4BTrFHPPC?cluster=devnet).
Mandate: [7cUz2f…sBkV](https://explorer.solana.com/address/7cUz2ftB15PznB38PqY1F38McVxUyZDTkEvJ9SvasBkV?cluster=devnet).

| Step | Signer | Result | Transaction |
|---|---|---|---|
| `create_mandate`: cap 10,000, per lot 8,000, 2 lots | user | ok, 10,000 test USDC into the vault | [3FSarr…](https://explorer.solana.com/tx/3FSarrP2Emvc9Q1HrMQP5szJuukg4aut3y4wnmF3hMCamW2XqtRwboQorkEnEEUoh2J78cgBKqzSudFnUkfyDsf1?cluster=devnet) |
| `authorize_bid`: lot A up to 6,063 | agent | ok | [5PBjfj…](https://explorer.solana.com/tx/5PBjfjsFumZC7VbrzfzYTdAbAtK4Z99tfZsrGABzE8zoK3W1TdbgcwdXDzyPbGNd7qU7QHCYiJKswa18f6s6Mcmr?cluster=devnet) |
| `authorize_bid`: lot B up to 9,000 | agent | **rejected on chain: `OverPerLot` (6000)** | [BoDgKz…](https://explorer.solana.com/tx/BoDgKz7u5VfbhxMTFZo5tRknSbHb96gn5hfjZ3GFhG1TBNSWt6pkHUSQy8e1iWfGbMyKeprCLCSWRV6XWbaKV4F?cluster=devnet) |
| `settle_lot`: lot A for 6,000, vault → merchant | agent | ok, `LotSettled` matches the order | [Kaqrir…](https://explorer.solana.com/tx/KaqrirR2AACJtyXPmGTjjDzBBWSMQeEudvnnbGnSfgrfM5VqyLxAqdfxazZSz1j4cmGWueha7oAxgyLczuDwfFT?cluster=devnet) |
| `set_audit_root` | agent | ok | [29hNQj…](https://explorer.solana.com/tx/29hNQjm1cszZJQ8nCnaFd2kMu4tr238oxdFFyNfMa3PWiDyLnYv2UPDbCfzXnmaF5ifsUCnrsTUtksFvciY7MBP5?cluster=devnet) |

Keys live in the repo's `keys/` folder, which is gitignored. The program keypair is
`program/target/deploy/mandate_vault-keypair.json`, with a backup at
`keys/mandate_vault-program-keypair.json`. Losing it means a new program id.

## Rules in one table

| Instruction | Signer | Rejects with |
|---|---|---|
| `create_mandate` | user | `ZeroCap`, `ExpiryInPast`, `InvalidLimits` |
| `authorize_bid` | agent | `Revoked`, `Expired`, `ZeroAmount`, `OverPerLot`, `TooManyLots`, `BidNotActive` (settled), `NotARaise`, `OverTotalCap`, `WrongAgent` |
| `authorize_bid_cosigned` | agent + user | same minus `OverPerLot`; plus `WrongUser` |
| `release_bid` | agent or merchant | `Unauthorized`, `BidNotActive` |
| `settle_lot` | agent | `Expired`, `BidNotActive`, `ZeroAmount`, `OverAuthorized`, `TooManyLots`, `WrongMerchant`, `WrongMint` |
| `record_refund` | merchant | `ZeroAmount`, `RefundTooLarge`, `WrongMerchant` |
| `set_audit_root` | agent | `WrongAgent` |
| `revoke` | user | `WrongUser` |
| `withdraw` | user | `StillActive`, `ReservedOutstanding` (before expiry only) |

`settle_lot` still works after `revoke`, so a lot the agent already won can be paid; it does not
work after expiry.
