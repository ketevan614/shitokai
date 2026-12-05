//! Mandate Vault: the user's signed spending limits for an AI agent, enforced on chain.
//!
//! "The AI can be fooled. The chain can't." The agent holds its own key, never the user's. It can
//! only reserve money for a lot inside the mandate (`authorize_bid`) and pay the mandate's merchant
//! for a lot it authorized (`settle_lot`). Everything else is the user's or the merchant's call.
//! See PROJECT_BRIEF §8.1 and apps/auction/API.md.
use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked},
};

pub mod errors;
pub mod events;
pub mod state;

use errors::MandateError;
use events::*;
pub use state::*;

declare_id!("HxQ8h4dENXL4RrkFE3TnUCJLyVSnxqwZ4Hy4BTrFHPPC");

pub const MANDATE_SEED: &[u8] = b"mandate";
pub const BID_SEED: &[u8] = b"bid";

#[program]
pub mod mandate_vault {
    use super::*;

    /// User signs the mandate. On the Solana rail the whole cap moves into the vault.
    pub fn create_mandate(ctx: Context<CreateMandate>, args: CreateMandateArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(args.total_cap > 0, MandateError::ZeroCap);
        require!(args.expires_at > now, MandateError::ExpiryInPast);
        require!(
            args.max_per_lot > 0 && args.max_per_lot <= args.total_cap && args.max_lots > 0,
            MandateError::InvalidLimits
        );

        if args.rail == Rail::Solana {
            let a = &ctx.accounts;
            transfer_checked(
                CpiContext::new(
                    a.token_program.key(),
                    TransferChecked {
                        from: a.user_token.to_account_info(),
                        mint: a.mint.to_account_info(),
                        to: a.vault.to_account_info(),
                        authority: a.user.to_account_info(),
                    },
                ),
                args.total_cap,
                a.mint.decimals,
            )?;
        }

        let key = ctx.accounts.mandate.key();
        let m = &mut ctx.accounts.mandate;
        m.user = ctx.accounts.user.key();
        m.agent = args.agent;
        m.merchant = args.merchant;
        m.mint = ctx.accounts.mint.key();
        m.mandate_id = args.mandate_id;
        m.rail = args.rail;
        m.total_cap = args.total_cap;
        m.max_per_lot = args.max_per_lot;
        m.spent = 0;
        m.reserved = 0;
        m.max_lots = args.max_lots;
        m.lots_won = 0;
        m.expires_at = args.expires_at;
        m.revoked = false;
        m.audit_root = [0; 32];
        m.bump = ctx.bumps.mandate;

        emit!(MandateCreated {
            mandate: key,
            user: m.user,
            agent: m.agent,
            merchant: m.merchant,
            rail: m.rail,
            total_cap: m.total_cap,
            max_per_lot: m.max_per_lot,
            max_lots: m.max_lots,
            expires_at: m.expires_at,
        });
        Ok(())
    }

    /// Agent reserves up to `amount` for one lot (create or raise). Never above the per-lot limit.
    pub fn authorize_bid(ctx: Context<AuthorizeBid>, lot_id_hash: [u8; 32], amount: u64) -> Result<()> {
        let bump = ctx.bumps.bid_auth;
        let a = ctx.accounts;
        authorize(&mut a.mandate, &mut a.bid_auth, lot_id_hash, amount, false, bump)
    }

    /// Same, co-signed by the user: may go above the per-lot limit, never above the total cap.
    pub fn authorize_bid_cosigned(
        ctx: Context<AuthorizeBidCosigned>,
        lot_id_hash: [u8; 32],
        amount: u64,
    ) -> Result<()> {
        let bump = ctx.bumps.bid_auth;
        let a = ctx.accounts;
        authorize(&mut a.mandate, &mut a.bid_auth, lot_id_hash, amount, true, bump)
    }

    /// Agent (walking away) or merchant (lost or unpaid lot) frees the reservation.
    pub fn release_bid(ctx: Context<ReleaseBid>) -> Result<()> {
        let signer = ctx.accounts.authority.key();
        let m = &mut ctx.accounts.mandate;
        let b = &mut ctx.accounts.bid_auth;
        require!(signer == m.agent || signer == m.merchant, MandateError::Unauthorized);
        require!(b.status == BidStatus::Active, MandateError::BidNotActive);
        m.reserved = m.reserved.checked_sub(b.amount).ok_or(MandateError::MathOverflow)?;
        b.status = BidStatus::Released;
        emit!(BidReleased {
            mandate: m.key(),
            lot_id_hash: b.lot_id_hash,
            amount: b.amount,
            released_by: signer,
        });
        Ok(())
    }

    /// Agent pays for a won lot. Solana rail: vault -> merchant. TBC rail: records the payment only.
    /// Allowed after a revoke (the lot was authorized before it), not after expiry.
    pub fn settle_lot(ctx: Context<SettleLot>, final_amount: u64, payment_ref: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts;
        require!(!a.mandate.is_expired(now), MandateError::Expired);
        require!(a.bid_auth.status == BidStatus::Active, MandateError::BidNotActive);
        require!(final_amount > 0, MandateError::ZeroAmount);
        require!(final_amount <= a.bid_auth.amount, MandateError::OverAuthorized);
        require!(a.mandate.lots_won < a.mandate.max_lots, MandateError::TooManyLots);

        if a.mandate.rail == Rail::Solana {
            let user = a.mandate.user;
            let id = a.mandate.mandate_id.to_le_bytes();
            let bump = [a.mandate.bump];
            let seeds: &[&[u8]] = &[MANDATE_SEED, user.as_ref(), &id, &bump];
            transfer_checked(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    TransferChecked {
                        from: a.vault.to_account_info(),
                        mint: a.mint.to_account_info(),
                        to: a.merchant_token.to_account_info(),
                        authority: a.mandate.to_account_info(),
                    },
                    &[seeds],
                ),
                final_amount,
                a.mint.decimals,
            )?;
        }

        let key = ctx.accounts.mandate.key();
        let m = &mut ctx.accounts.mandate;
        let b = &mut ctx.accounts.bid_auth;
        m.spent = m.spent.checked_add(final_amount).ok_or(MandateError::MathOverflow)?;
        m.reserved = m.reserved.checked_sub(b.amount).ok_or(MandateError::MathOverflow)?;
        m.lots_won += 1;
        b.status = BidStatus::Settled;
        b.final_amount = final_amount;
        b.payment_ref = payment_ref;
        emit!(LotSettled {
            mandate: key,
            lot_id_hash: b.lot_id_hash,
            final_amount,
            payment_ref,
            merchant: m.merchant,
            rail: m.rail,
        });
        Ok(())
    }

    /// Merchant gives money back. Solana rail: merchant -> vault. Both rails: `spent` goes down.
    pub fn record_refund(ctx: Context<RecordRefund>, amount: u64) -> Result<()> {
        let a = &ctx.accounts;
        require!(amount > 0, MandateError::ZeroAmount);
        require!(amount <= a.mandate.spent, MandateError::RefundTooLarge);
        if a.mandate.rail == Rail::Solana {
            transfer_checked(
                CpiContext::new(
                    a.token_program.key(),
                    TransferChecked {
                        from: a.merchant_token.to_account_info(),
                        mint: a.mint.to_account_info(),
                        to: a.vault.to_account_info(),
                        authority: a.merchant.to_account_info(),
                    },
                ),
                amount,
                a.mint.decimals,
            )?;
        }
        let m = &mut ctx.accounts.mandate;
        m.spent -= amount;
        emit!(RefundRecorded { mandate: m.key(), amount, rail: m.rail });
        Ok(())
    }

    /// Agent anchors the latest hash of its off-chain audit log.
    pub fn set_audit_root(ctx: Context<SetAuditRoot>, root: [u8; 32]) -> Result<()> {
        let m = &mut ctx.accounts.mandate;
        m.audit_root = root;
        emit!(AuditRootSet { mandate: m.key(), root });
        Ok(())
    }

    /// Kill switch: no new or raised authorizations from now on.
    pub fn revoke(ctx: Context<Revoke>) -> Result<()> {
        let m = &mut ctx.accounts.mandate;
        m.revoked = true;
        emit!(MandateRevoked { mandate: m.key() });
        Ok(())
    }

    /// User takes back what is left in the vault: after expiry, or after a revoke once no bid is
    /// reserved.
    pub fn withdraw(ctx: Context<Withdraw>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts;
        if !a.mandate.is_expired(now) {
            require!(a.mandate.revoked, MandateError::StillActive);
            require!(a.mandate.reserved == 0, MandateError::ReservedOutstanding);
        }
        let amount = a.vault.amount;
        if amount > 0 {
            let user = a.mandate.user;
            let id = a.mandate.mandate_id.to_le_bytes();
            let bump = [a.mandate.bump];
            let seeds: &[&[u8]] = &[MANDATE_SEED, user.as_ref(), &id, &bump];
            transfer_checked(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    TransferChecked {
                        from: a.vault.to_account_info(),
                        mint: a.mint.to_account_info(),
                        to: a.user_token.to_account_info(),
                        authority: a.mandate.to_account_info(),
                    },
                    &[seeds],
                ),
                amount,
                a.mint.decimals,
            )?;
        }
        emit!(Withdrawn { mandate: a.mandate.key(), amount });
        Ok(())
    }
}

/// Shared by authorize_bid and authorize_bid_cosigned. Order of checks = order of errors shown.
fn authorize(
    m: &mut Account<Mandate>,
    b: &mut Account<BidAuth>,
    lot_id_hash: [u8; 32],
    amount: u64,
    cosigned: bool,
    bump: u8,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(!m.revoked, MandateError::Revoked);
    require!(!m.is_expired(now), MandateError::Expired);
    require!(amount > 0, MandateError::ZeroAmount);
    require!(cosigned || amount <= m.max_per_lot, MandateError::OverPerLot);
    require!(m.lots_won < m.max_lots, MandateError::TooManyLots);
    require!(b.status != BidStatus::Settled, MandateError::BidNotActive);

    // A new account reads as Active with amount 0; a released one reserves nothing.
    let current = if b.status == BidStatus::Active { b.amount } else { 0 };
    require!(amount > current, MandateError::NotARaise);
    let delta = amount - current;
    let committed = m
        .spent
        .checked_add(m.reserved)
        .and_then(|v| v.checked_add(delta))
        .ok_or(MandateError::MathOverflow)?;
    require!(committed <= m.total_cap, MandateError::OverTotalCap);

    m.reserved += delta;
    b.mandate = m.key();
    b.lot_id_hash = lot_id_hash;
    b.amount = amount;
    b.status = BidStatus::Active;
    b.cosigned = cosigned;
    b.bump = bump;
    emit!(BidAuthorized { mandate: m.key(), lot_id_hash, amount, delta, cosigned });
    Ok(())
}

#[derive(Accounts)]
#[instruction(args: CreateMandateArgs)]
pub struct CreateMandate<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(
        init,
        payer = user,
        space = 8 + Mandate::INIT_SPACE,
        seeds = [MANDATE_SEED, user.key().as_ref(), &args.mandate_id.to_le_bytes()],
        bump
    )]
    pub mandate: Account<'info, Mandate>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        token::mint = mint,
        token::authority = user,
        token::token_program = token_program
    )]
    pub user_token: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = user,
        associated_token::mint = mint,
        associated_token::authority = mandate,
        associated_token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(lot_id_hash: [u8; 32])]
pub struct AuthorizeBid<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    #[account(mut, has_one = agent @ MandateError::WrongAgent)]
    pub mandate: Account<'info, Mandate>,
    #[account(
        init_if_needed,
        payer = agent,
        space = 8 + BidAuth::INIT_SPACE,
        seeds = [BID_SEED, mandate.key().as_ref(), &lot_id_hash],
        bump
    )]
    pub bid_auth: Account<'info, BidAuth>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(lot_id_hash: [u8; 32])]
pub struct AuthorizeBidCosigned<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    pub user: Signer<'info>,
    #[account(
        mut,
        has_one = agent @ MandateError::WrongAgent,
        has_one = user @ MandateError::WrongUser
    )]
    pub mandate: Account<'info, Mandate>,
    #[account(
        init_if_needed,
        payer = agent,
        space = 8 + BidAuth::INIT_SPACE,
        seeds = [BID_SEED, mandate.key().as_ref(), &lot_id_hash],
        bump
    )]
    pub bid_auth: Account<'info, BidAuth>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReleaseBid<'info> {
    pub authority: Signer<'info>,
    #[account(mut)]
    pub mandate: Account<'info, Mandate>,
    #[account(mut, has_one = mandate @ MandateError::WrongMandate)]
    pub bid_auth: Account<'info, BidAuth>,
}

#[derive(Accounts)]
pub struct SettleLot<'info> {
    pub agent: Signer<'info>,
    #[account(
        mut,
        has_one = agent @ MandateError::WrongAgent,
        has_one = mint @ MandateError::WrongMint
    )]
    pub mandate: Account<'info, Mandate>,
    #[account(mut, has_one = mandate @ MandateError::WrongMandate)]
    pub bid_auth: Account<'info, BidAuth>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = mandate,
        associated_token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        token::token_program = token_program,
        constraint = merchant_token.owner == mandate.merchant @ MandateError::WrongMerchant
    )]
    pub merchant_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct RecordRefund<'info> {
    pub merchant: Signer<'info>,
    #[account(
        mut,
        has_one = merchant @ MandateError::WrongMerchant,
        has_one = mint @ MandateError::WrongMint
    )]
    pub mandate: Account<'info, Mandate>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = mandate,
        associated_token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        token::authority = merchant,
        token::token_program = token_program
    )]
    pub merchant_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct SetAuditRoot<'info> {
    pub agent: Signer<'info>,
    #[account(mut, has_one = agent @ MandateError::WrongAgent)]
    pub mandate: Account<'info, Mandate>,
}

#[derive(Accounts)]
pub struct Revoke<'info> {
    pub user: Signer<'info>,
    #[account(mut, has_one = user @ MandateError::WrongUser)]
    pub mandate: Account<'info, Mandate>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub user: Signer<'info>,
    #[account(
        mut,
        has_one = user @ MandateError::WrongUser,
        has_one = mint @ MandateError::WrongMint
    )]
    pub mandate: Account<'info, Mandate>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = mandate,
        associated_token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        token::authority = user,
        token::token_program = token_program
    )]
    pub user_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}
