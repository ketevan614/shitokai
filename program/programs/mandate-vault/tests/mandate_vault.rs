//! Program tests on LiteSVM (no validator). Covers the cases of PROJECT_BRIEF §8.1 and a few more.
//! Run: `anchor test` (builds, then `cargo test`) from program/.
use {
    anchor_lang::{
        error::ERROR_CODE_OFFSET,
        prelude::{Clock, Pubkey},
        solana_program::{
            instruction::Instruction,
            program_option::COption,
            program_pack::Pack,
            system_program,
        },
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    anchor_spl::{
        associated_token::{self, get_associated_token_address},
        token::spl_token::{self, state::AccountState},
    },
    litesvm::{types::TransactionResult, LiteSVM},
    sha2::{Digest, Sha256},
    mandate_vault::{errors::MandateError, BidAuth, BidStatus, CreateMandateArgs, Mandate, Rail},
    solana_account::Account,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const USDC: u64 = 1_000_000; // base units per test-USDC (6 decimals)
const HOUR: i64 = 3600;

struct Env {
    svm: LiteSVM,
    user: Keypair,
    agent: Keypair,
    merchant: Keypair,
    mint: Pubkey,
    mandate: Pubkey,
}

impl Env {
    /// Cap 10,000 USDC, per lot 8,000, 2 lots, expires in an hour. User holds 50,000 USDC.
    fn new(rail: Rail) -> Self {
        let mut env = Self::bare();
        env.create(rail, 10_000 * USDC, 8_000 * USDC, 2, HOUR).expect("create_mandate");
        env
    }

    fn bare() -> Self {
        let mut svm = LiteSVM::new();
        let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/mandate_vault.so");
        let bytes = std::fs::read(so).unwrap_or_else(|e| panic!("{so}: {e}. Run `anchor build` first."));
        svm.add_program(mandate_vault::id(), &bytes).unwrap();
        let (user, agent, merchant) = (Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&user, &agent, &merchant] {
            svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        }
        let mint = Pubkey::new_unique();
        let mut env = Env { svm, user, agent, merchant, mint, mandate: Pubkey::default() };
        env.put_mint();
        let (user_pk, merchant_pk) = (env.user.pubkey(), env.merchant.pubkey());
        env.put_token_account(user_pk, 50_000 * USDC);
        env.put_token_account(merchant_pk, 0);
        env
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn warp(&mut self, seconds: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp += seconds;
        self.svm.set_sysvar(&clock);
    }

    // ---------------------------------------------------------------- token accounts, written directly

    fn put_mint(&mut self) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint {
            mint_authority: COption::Some(Pubkey::new_unique()),
            supply: 1_000_000 * USDC,
            decimals: 6,
            is_initialized: true,
            freeze_authority: COption::None,
        }
        .pack_into_slice(&mut data);
        self.put(self.mint, data);
    }

    fn put_token_account(&mut self, owner: Pubkey, amount: u64) {
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint: self.mint,
            owner,
            amount,
            delegate: COption::None,
            state: AccountState::Initialized,
            is_native: COption::None,
            delegated_amount: 0,
            close_authority: COption::None,
        }
        .pack_into_slice(&mut data);
        self.put(get_associated_token_address(&owner, &self.mint), data);
    }

    fn put(&mut self, address: Pubkey, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        let account = Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 };
        self.svm.set_account(address, account).unwrap();
    }

    fn ata(&self, owner: &Pubkey) -> Pubkey {
        get_associated_token_address(owner, &self.mint)
    }

    fn balance(&self, owner: &Pubkey) -> u64 {
        let account = self.svm.get_account(&self.ata(owner)).unwrap();
        spl_token::state::Account::unpack(&account.data).unwrap().amount
    }

    // ---------------------------------------------------------------- reading program accounts

    fn mandate(&self) -> Mandate {
        let account = self.svm.get_account(&self.mandate).unwrap();
        Mandate::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    fn bid(&self, lot: &str) -> BidAuth {
        let account = self.svm.get_account(&self.bid_pda(lot)).unwrap();
        BidAuth::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    fn bid_pda(&self, lot: &str) -> Pubkey {
        Pubkey::find_program_address(&[b"bid", self.mandate.as_ref(), &lot_hash(lot)], &mandate_vault::id()).0
    }

    // ---------------------------------------------------------------- instructions

    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> TransactionResult {
        self.svm.expire_blockhash(); // every tx unique, even when repeated
        let msg = Message::new_with_blockhash(&[ix], Some(&signers[0].pubkey()), &self.svm.latest_blockhash());
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
        self.svm.send_transaction(tx)
    }

    fn create(&mut self, rail: Rail, total_cap: u64, max_per_lot: u64, max_lots: u16, expires_in: i64) -> TransactionResult {
        let mandate_id = 1u64;
        let user = self.user.pubkey();
        self.mandate = Pubkey::find_program_address(
            &[b"mandate", user.as_ref(), &mandate_id.to_le_bytes()],
            &mandate_vault::id(),
        )
        .0;
        let args = CreateMandateArgs {
            mandate_id,
            rail,
            agent: self.agent.pubkey(),
            merchant: self.merchant.pubkey(),
            total_cap,
            max_per_lot,
            max_lots,
            expires_at: self.now() + expires_in,
        };
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::CreateMandate { args }.data(),
            mandate_vault::accounts::CreateMandate {
                user,
                mandate: self.mandate,
                mint: self.mint,
                user_token: self.ata(&user),
                vault: self.ata(&self.mandate),
                token_program: spl_token::ID,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        let user = self.user.insecure_clone();
        self.send(ix, &[&user])
    }

    fn authorize_as(&mut self, signer: &Keypair, lot: &str, amount: u64) -> TransactionResult {
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::AuthorizeBid { lot_id_hash: lot_hash(lot), amount }.data(),
            mandate_vault::accounts::AuthorizeBid {
                agent: signer.pubkey(),
                mandate: self.mandate,
                bid_auth: self.bid_pda(lot),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(ix, &[signer])
    }

    fn authorize(&mut self, lot: &str, amount: u64) -> TransactionResult {
        let agent = self.agent.insecure_clone();
        self.authorize_as(&agent, lot, amount)
    }

    fn authorize_cosigned(&mut self, lot: &str, amount: u64) -> TransactionResult {
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::AuthorizeBidCosigned { lot_id_hash: lot_hash(lot), amount }.data(),
            mandate_vault::accounts::AuthorizeBidCosigned {
                agent: self.agent.pubkey(),
                user: self.user.pubkey(),
                mandate: self.mandate,
                bid_auth: self.bid_pda(lot),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        let (agent, user) = (self.agent.insecure_clone(), self.user.insecure_clone());
        self.send(ix, &[&agent, &user])
    }

    fn release_as(&mut self, signer: &Keypair, lot: &str) -> TransactionResult {
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::ReleaseBid {}.data(),
            mandate_vault::accounts::ReleaseBid {
                authority: signer.pubkey(),
                mandate: self.mandate,
                bid_auth: self.bid_pda(lot),
            }
            .to_account_metas(None),
        );
        self.send(ix, &[signer])
    }

    fn settle(&mut self, lot: &str, final_amount: u64) -> TransactionResult {
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::SettleLot { final_amount, payment_ref: payment_ref(lot) }.data(),
            mandate_vault::accounts::SettleLot {
                agent: self.agent.pubkey(),
                mandate: self.mandate,
                bid_auth: self.bid_pda(lot),
                mint: self.mint,
                vault: self.ata(&self.mandate),
                merchant_token: self.ata(&self.merchant.pubkey()),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        let agent = self.agent.insecure_clone();
        self.send(ix, &[&agent])
    }

    fn refund(&mut self, amount: u64) -> TransactionResult {
        let merchant = self.merchant.pubkey();
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::RecordRefund { amount }.data(),
            mandate_vault::accounts::RecordRefund {
                merchant,
                mandate: self.mandate,
                mint: self.mint,
                vault: self.ata(&self.mandate),
                merchant_token: self.ata(&merchant),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        let merchant = self.merchant.insecure_clone();
        self.send(ix, &[&merchant])
    }

    fn set_audit_root_as(&mut self, signer: &Keypair, root: [u8; 32]) -> TransactionResult {
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::SetAuditRoot { root }.data(),
            mandate_vault::accounts::SetAuditRoot { agent: signer.pubkey(), mandate: self.mandate }
                .to_account_metas(None),
        );
        self.send(ix, &[signer])
    }

    fn revoke(&mut self) -> TransactionResult {
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::Revoke {}.data(),
            mandate_vault::accounts::Revoke { user: self.user.pubkey(), mandate: self.mandate }
                .to_account_metas(None),
        );
        let user = self.user.insecure_clone();
        self.send(ix, &[&user])
    }

    fn withdraw(&mut self) -> TransactionResult {
        let user = self.user.pubkey();
        let ix = Instruction::new_with_bytes(
            mandate_vault::id(),
            &mandate_vault::instruction::Withdraw {}.data(),
            mandate_vault::accounts::Withdraw {
                user,
                mandate: self.mandate,
                mint: self.mint,
                vault: self.ata(&self.mandate),
                user_token: self.ata(&user),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        let user = self.user.insecure_clone();
        self.send(ix, &[&user])
    }
}

/// sha256(utf8(lotId)), as in packages/shared/src/chain.ts.
fn lot_hash(lot: &str) -> [u8; 32] {
    Sha256::digest(lot.as_bytes()).into()
}

fn payment_ref(lot: &str) -> [u8; 32] {
    Sha256::digest(format!("ORD-{lot}").as_bytes()).into()
}

fn ok(res: TransactionResult) {
    if let Err(e) = res {
        panic!("expected success, got {:?}\nlogs:\n{}", e.err, e.meta.logs.join("\n"));
    }
}

fn fails_with(res: TransactionResult, expected: MandateError) {
    let code = ERROR_CODE_OFFSET + expected as u32;
    match res {
        Ok(_) => panic!("expected {expected:?} ({code}), but the transaction succeeded"),
        Err(e) => assert!(
            format!("{:?}", e.err).contains(&format!("Custom({code})")),
            "expected {expected:?} ({code}), got {:?}\nlogs:\n{}",
            e.err,
            e.meta.logs.join("\n")
        ),
    }
}

// ==================================================================== the brief's ten cases

#[test]
fn happy_path_solana_rail() {
    let mut env = Env::new(Rail::Solana);
    let vault = env.mandate;
    assert_eq!(env.balance(&vault), 10_000 * USDC, "whole cap moves into the vault");
    assert_eq!(env.balance(&env.user.pubkey()), 40_000 * USDC);

    ok(env.authorize("LOT-0007", 6_063 * USDC));
    assert_eq!(env.mandate().reserved, 6_063 * USDC);

    ok(env.settle("LOT-0007", 6_000 * USDC));
    let m = env.mandate();
    assert_eq!((m.spent, m.reserved, m.lots_won), (6_000 * USDC, 0, 1));
    assert_eq!(env.balance(&env.merchant.pubkey()), 6_000 * USDC);
    assert_eq!(env.balance(&vault), 4_000 * USDC);
    let b = env.bid("LOT-0007");
    assert_eq!(b.status, BidStatus::Settled);
    assert_eq!((b.final_amount, b.payment_ref), (6_000 * USDC, payment_ref("LOT-0007")));
}

#[test]
fn over_per_lot_is_rejected() {
    let mut env = Env::new(Rail::Solana);
    fails_with(env.authorize("LOT-0001", 8_000 * USDC + 1), MandateError::OverPerLot);
    ok(env.authorize("LOT-0001", 8_000 * USDC));
}

#[test]
fn over_total_cap_across_two_lots_is_rejected() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 6_000 * USDC));
    fails_with(env.authorize("LOT-0002", 6_000 * USDC), MandateError::OverTotalCap);
    ok(env.authorize("LOT-0002", 4_000 * USDC));
}

#[test]
fn expired_mandate_rejects_bids_and_settlement() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 5_000 * USDC));
    env.warp(HOUR);
    fails_with(env.authorize("LOT-0002", 1_000 * USDC), MandateError::Expired);
    fails_with(env.settle("LOT-0001", 5_000 * USDC), MandateError::Expired);
}

#[test]
fn revoked_mandate_rejects_new_and_raised_bids() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 3_000 * USDC));
    ok(env.revoke());
    assert!(env.mandate().revoked);
    fails_with(env.authorize("LOT-0002", 1_000 * USDC), MandateError::Revoked);
    fails_with(env.authorize("LOT-0001", 4_000 * USDC), MandateError::Revoked);
}

#[test]
fn wrong_signer_is_rejected() {
    let mut env = Env::new(Rail::Solana);
    let attacker = Keypair::new();
    env.svm.airdrop(&attacker.pubkey(), 1_000_000_000).unwrap();
    fails_with(env.authorize_as(&attacker, "LOT-0001", 1_000 * USDC), MandateError::WrongAgent);
    let user = env.user.insecure_clone();
    fails_with(env.authorize_as(&user, "LOT-0001", 1_000 * USDC), MandateError::WrongAgent);
}

#[test]
fn cosigned_bid_may_pass_per_lot_but_never_total_cap() {
    let mut env = Env::new(Rail::Solana);
    fails_with(env.authorize("LOT-0001", 9_000 * USDC), MandateError::OverPerLot);
    ok(env.authorize_cosigned("LOT-0001", 9_000 * USDC));
    let b = env.bid("LOT-0001");
    assert!(b.cosigned);
    assert_eq!(b.amount, 9_000 * USDC);
    fails_with(env.authorize_cosigned("LOT-0002", 1_001 * USDC), MandateError::OverTotalCap);
}

#[test]
fn settle_above_authorization_is_rejected() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 5_000 * USDC));
    fails_with(env.settle("LOT-0001", 5_000 * USDC + 1), MandateError::OverAuthorized);
    ok(env.settle("LOT-0001", 5_000 * USDC));
    fails_with(env.settle("LOT-0001", 1), MandateError::BidNotActive);
}

#[test]
fn refund_returns_tokens_and_lowers_spent() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 5_000 * USDC));
    ok(env.settle("LOT-0001", 5_000 * USDC));
    fails_with(env.refund(5_000 * USDC + 1), MandateError::RefundTooLarge);
    ok(env.refund(1_000 * USDC));
    assert_eq!(env.mandate().spent, 4_000 * USDC);
    assert_eq!(env.balance(&env.merchant.pubkey()), 4_000 * USDC);
    let vault = env.mandate;
    assert_eq!(env.balance(&vault), 6_000 * USDC);
}

#[test]
fn withdraw_needs_revoke_and_no_reservations_or_expiry() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 2_000 * USDC));
    fails_with(env.withdraw(), MandateError::StillActive);
    ok(env.revoke());
    fails_with(env.withdraw(), MandateError::ReservedOutstanding);
    ok(env.release_as(&env.agent.insecure_clone(), "LOT-0001"));
    ok(env.withdraw());
    let vault = env.mandate;
    assert_eq!(env.balance(&vault), 0);
    assert_eq!(env.balance(&env.user.pubkey()), 50_000 * USDC);
}

// ==================================================================== more cases

#[test]
fn withdraw_after_expiry_even_with_reservations() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 2_000 * USDC));
    env.warp(HOUR);
    ok(env.withdraw());
    assert_eq!(env.balance(&env.user.pubkey()), 50_000 * USDC);
}

#[test]
fn tbc_rail_records_payment_without_moving_tokens() {
    let mut env = Env::new(Rail::Tbc);
    let vault = env.mandate;
    assert_eq!(env.balance(&vault), 0, "card rail: no tokens locked");
    ok(env.authorize("LOT-0001", 5_000 * USDC));
    ok(env.settle("LOT-0001", 4_500 * USDC));
    assert_eq!(env.balance(&env.merchant.pubkey()), 0);
    let m = env.mandate();
    assert_eq!((m.spent, m.reserved, m.lots_won), (4_500 * USDC, 0, 1));
    assert_eq!(env.bid("LOT-0001").payment_ref, payment_ref("LOT-0001"));
    ok(env.refund(4_500 * USDC)); // card decline reversal: spent back to 0
    assert_eq!(env.mandate().spent, 0);
}

#[test]
fn raise_and_release_track_reserved() {
    let mut env = Env::new(Rail::Solana);
    ok(env.authorize("LOT-0001", 3_000 * USDC));
    ok(env.authorize("LOT-0001", 4_000 * USDC));
    assert_eq!(env.mandate().reserved, 4_000 * USDC, "raise reserves only the difference");
    fails_with(env.authorize("LOT-0001", 4_000 * USDC), MandateError::NotARaise);

    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    fails_with(env.release_as(&stranger, "LOT-0001"), MandateError::Unauthorized);
    ok(env.release_as(&env.merchant.insecure_clone(), "LOT-0001"));
    assert_eq!(env.mandate().reserved, 0);
    assert_eq!(env.bid("LOT-0001").status, BidStatus::Released);
    fails_with(env.release_as(&env.agent.insecure_clone(), "LOT-0001"), MandateError::BidNotActive);

    ok(env.authorize("LOT-0001", 1_000 * USDC)); // a released lot can be bid on again
    assert_eq!(env.mandate().reserved, 1_000 * USDC);
}

#[test]
fn max_lots_is_enforced() {
    let mut env = Env::bare();
    ok(env.create(Rail::Solana, 10_000 * USDC, 5_000 * USDC, 1, HOUR));
    ok(env.authorize("LOT-0001", 2_000 * USDC));
    ok(env.authorize("LOT-0002", 2_000 * USDC));
    ok(env.settle("LOT-0001", 2_000 * USDC));
    fails_with(env.authorize("LOT-0003", 1_000 * USDC), MandateError::TooManyLots);
    fails_with(env.settle("LOT-0002", 2_000 * USDC), MandateError::TooManyLots);
}

#[test]
fn create_rejects_bad_limits() {
    let mut env = Env::bare();
    fails_with(env.create(Rail::Solana, 0, 0, 1, HOUR), MandateError::ZeroCap);
    fails_with(env.create(Rail::Solana, 1_000 * USDC, 500 * USDC, 1, -1), MandateError::ExpiryInPast);
    fails_with(env.create(Rail::Solana, 1_000 * USDC, 2_000 * USDC, 1, HOUR), MandateError::InvalidLimits);
    fails_with(env.create(Rail::Solana, 1_000 * USDC, 500 * USDC, 0, HOUR), MandateError::InvalidLimits);
}

#[test]
fn only_the_agent_sets_the_audit_root() {
    let mut env = Env::new(Rail::Solana);
    let root = [7u8; 32];
    let user = env.user.insecure_clone();
    fails_with(env.set_audit_root_as(&user, root), MandateError::WrongAgent);
    let agent = env.agent.insecure_clone();
    ok(env.set_audit_root_as(&agent, root));
    assert_eq!(env.mandate().audit_root, root);
}
