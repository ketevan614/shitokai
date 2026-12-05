use anchor_lang::prelude::*;

/// Error codes are 6000 + position. Keep the order: the UI, the agent and the video show them.
#[error_code]
pub enum MandateError {
    #[msg("Bid is above the mandate's per-lot limit")]
    OverPerLot, // 6000
    #[msg("Spent plus reserved would exceed the mandate's total cap")]
    OverTotalCap, // 6001
    #[msg("Mandate has expired")]
    Expired, // 6002
    #[msg("Mandate was revoked by the user")]
    Revoked, // 6003
    #[msg("Signer is not the agent named in the mandate")]
    WrongAgent, // 6004
    #[msg("Mandate has already won its maximum number of lots")]
    TooManyLots, // 6005
    #[msg("Amount is above what the bid authorization allows")]
    OverAuthorized, // 6006
    #[msg("Total cap must be greater than zero")]
    ZeroCap, // 6007
    #[msg("Expiry must be in the future")]
    ExpiryInPast, // 6008
    #[msg("Per-lot limit must be between 1 and the total cap, and max lots at least 1")]
    InvalidLimits, // 6009
    #[msg("Amount must be greater than zero")]
    ZeroAmount, // 6010
    #[msg("A bid authorization can only be raised")]
    NotARaise, // 6011
    #[msg("Bid authorization is not active")]
    BidNotActive, // 6012
    #[msg("Bid authorization belongs to another mandate")]
    WrongMandate, // 6013
    #[msg("Account does not belong to the mandate's merchant")]
    WrongMerchant, // 6014
    #[msg("Token mint does not match the mandate")]
    WrongMint, // 6015
    #[msg("Signer is not the user who created the mandate")]
    WrongUser, // 6016
    #[msg("Only the mandate's agent or merchant can release a bid")]
    Unauthorized, // 6017
    #[msg("Refund is larger than the amount spent")]
    RefundTooLarge, // 6018
    #[msg("Mandate is still active: revoke it or wait for expiry")]
    StillActive, // 6019
    #[msg("Bids are still reserved: release them or wait for expiry")]
    ReservedOutstanding, // 6020
    #[msg("Arithmetic overflow")]
    MathOverflow, // 6021
}
