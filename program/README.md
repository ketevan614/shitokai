# Mandate Vault (Solana program)

The user's signed spending limits for the AI agent, enforced on chain. The agent has its own
key. It can only reserve money for a lot inside the mandate and pay the mandate's merchant for a
lot it reserved. Spec: `PROJECT_BRIEF.md` §8.1. How the auction uses it: `apps/auction/API.md`.

- Program id: `HxQ8h4dENXL4RrkFE3TnUCJLyVSnxqwZ4Hy4BTrFHPPC` (devnet)
- Anchor 1.1.2, Rust 1.89.0, Solana CLI 3.x. Devnet and test tokens only.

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
anchor deploy --provider.cluster devnet --provider.wallet ../keys/funder-keypair.json   # ~1.7 SOL while deploying, ~0.82 stays as rent
pnpm --filter @autobroker/program setup:devnet    # again: SOL to user/agent/merchant, test-USDC mint, 50,000 to user
pnpm --filter @autobroker/program flow:devnet     # one real run; prints Explorer links
```

The funder is the program's upgrade authority. Share `keys/` with teammates only directly, never
through git.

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
