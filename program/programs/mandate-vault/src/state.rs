use anchor_lang::prelude::*;

/// How a won lot is paid. Borsh-encoded as one byte: 0 = Solana (test USDC from the vault),
/// 1 = TBC (card, paid off chain; settle_lot only records it).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum Rail {
    Solana,
    Tbc,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum BidStatus {
    Active,
    Released,
    Settled,
}

/// The user's signed limits for one agent and one merchant (AP2 "intent mandate").
/// PDA: ["mandate", user, mandate_id (u64 little-endian)].
#[account]
#[derive(InitSpace, Debug)]
pub struct Mandate {
    pub user: Pubkey,
    pub agent: Pubkey,
    pub merchant: Pubkey,
    pub mint: Pubkey,
    pub mandate_id: u64,
    pub rail: Rail,
    /// All amounts are test-USDC base units (6 decimals).
    pub total_cap: u64,
    pub max_per_lot: u64,
    pub spent: u64,
    pub reserved: u64,
    pub max_lots: u16,
    pub lots_won: u16,
    /// Unix seconds. At and after this time nothing can be authorized or settled.
    pub expires_at: i64,
    pub revoked: bool,
    /// Latest hash of the off-chain audit log.
    pub audit_root: [u8; 32],
    pub bump: u8,
}

impl Mandate {
    pub fn is_expired(&self, now: i64) -> bool {
        now >= self.expires_at
    }
}

/// The agent's authorization to bid up to `amount` on one lot (AP2 "cart mandate").
/// PDA: ["bid", mandate, lot_id_hash], where lot_id_hash = sha256(utf8(lotId)).
#[account]
#[derive(InitSpace, Debug)]
pub struct BidAuth {
    pub mandate: Pubkey,
    pub lot_id_hash: [u8; 32],
    pub amount: u64,
    pub status: BidStatus,
    pub cosigned: bool,
    /// Set by settle_lot.
    pub final_amount: u64,
    pub payment_ref: [u8; 32],
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct CreateMandateArgs {
    pub mandate_id: u64,
    pub rail: Rail,
    pub agent: Pubkey,
    pub merchant: Pubkey,
    pub total_cap: u64,
    pub max_per_lot: u64,
    pub max_lots: u16,
    pub expires_at: i64,
}
