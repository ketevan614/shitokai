use anchor_lang::prelude::*;

use crate::state::Rail;

#[event]
pub struct MandateCreated {
    pub mandate: Pubkey,
    pub user: Pubkey,
    pub agent: Pubkey,
    pub merchant: Pubkey,
    pub rail: Rail,
    pub total_cap: u64,
    pub max_per_lot: u64,
    pub max_lots: u16,
    pub expires_at: i64,
}

#[event]
pub struct BidAuthorized {
    pub mandate: Pubkey,
    pub lot_id_hash: [u8; 32],
    pub amount: u64,
    pub delta: u64,
    pub cosigned: bool,
}

#[event]
pub struct BidReleased {
    pub mandate: Pubkey,
    pub lot_id_hash: [u8; 32],
    pub amount: u64,
    pub released_by: Pubkey,
}

/// The auction verifies payments with this event (apps/auction/API.md, pay_order).
#[event]
pub struct LotSettled {
    pub mandate: Pubkey,
    pub lot_id_hash: [u8; 32],
    pub final_amount: u64,
    pub payment_ref: [u8; 32],
    pub merchant: Pubkey,
    pub rail: Rail,
}

#[event]
pub struct RefundRecorded {
    pub mandate: Pubkey,
    pub amount: u64,
    pub rail: Rail,
}

#[event]
pub struct AuditRootSet {
    pub mandate: Pubkey,
    pub root: [u8; 32],
}

#[event]
pub struct MandateRevoked {
    pub mandate: Pubkey,
}

#[event]
pub struct Withdrawn {
    pub mandate: Pubkey,
    pub amount: u64,
}
