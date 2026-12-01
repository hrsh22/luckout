//! Accounts and the types they hold (ADR-0015, "Accounts"). Every account starts with a layout version
//! byte and keeps spare bytes, so a new field rarely needs a resize, and a build refuses an account whose
//! layout is newer than it knows (`fresh`).
//!
//! Layout 2 (ADR-0016) put a Checkout's advance and pending refund, and their totals on Config, in what were spare
//! bytes, so an account layout 1 wrote reads them as 0 and needs no migration. Only a Checkout that advances is written
//! as layout 2: a rolled-back build refuses those, and keeps working on every other account (`PLAIN_LAYOUT`).
//!
//! The verifier (ADR-0018) took 9 more spare bytes of Config, `verifier_set` and `verified_advances`, which an older build
//! carries through as spare and ignores; its key sits in an account of its own (`Verifier`), as Config has no room for one.

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::error::LuckoutError;

/// The account layout this build writes, and the newest it reads.
pub const LAYOUT: u8 = 2;
/// What a new Customer or Checkout is written as: until a Checkout advances, both are byte for byte what layout 1
/// wrote, so a rolled-back build goes on working on them.
pub const PLAIN_LAYOUT: u8 = 1;
/// The most cards one Checkout holds: Bitrefill's own cart size.
pub const MAX_CART: usize = 15;
pub const MAX_NAME: usize = 16;
pub const MAX_OUTCOMES: usize = 8;
pub const MAX_VERSIONS: usize = 32;

pub const CONFIG_SEED: &[u8] = b"config";
/// The Vault's authority. It is also the delegate every Deposit Address approves once.
pub const VAULT_AUTHORITY_SEED: &[u8] = b"vault";
pub const VAULT_SEED: &[u8] = b"vault-usdc";
pub const CUSTOMER_SEED: &[u8] = b"customer";
pub const CHECKOUT_SEED: &[u8] = b"checkout";
pub const RANDOMNESS_SEED: &[u8] = b"randomness";
pub const VERIFIER_SEED: &[u8] = b"verifier";

/// Refuses an account written by a newer build, so a rolled-back build never misreads one.
pub fn fresh(layout: u8) -> Result<()> {
    require!(layout <= LAYOUT, LuckoutError::NewerLayout);
    Ok(())
}

/// Normal is a Standard Purchase; Lucky(n) plays Game Version n.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum Mode {
    Normal,
    Lucky(u32),
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct Outcome {
    /// Final Price as a share of the Lucky Amount, e.g. 5_000 = pays half.
    pub final_bps: u32,
    pub chance_bps: u32,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct GameVersion {
    #[max_len(MAX_NAME)]
    pub name: String,
    pub premium_bps: u32,
    #[max_len(MAX_OUTCOMES)]
    pub outcomes: Vec<Outcome>,
}

/// The most Cashback one card can pay: the lower of a fixed amount (`None` is off) and a share of Free Reserve.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct CashbackCap {
    pub fixed: Option<u64>,
    pub reserve_bps: u32,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub layout: u8,
    pub bump: u8,
    pub vault_authority_bump: u8,
    pub owner: Pubkey,
    /// Becomes the owner only when it accepts, so a typo can't hand the program to a key nobody holds.
    pub pending_owner: Option<Pubkey>,
    pub operator: Pubkey,
    pub usdc_mint: Pubkey,
    pub vault: Pubkey,
    /// The Pay Wallet's USDC account, which `settle` repays.
    pub pay_wallet: Pubkey,
    /// Stops only new Checkouts. Settling, Draws, Reclaim, deposits and withdrawals keep working.
    pub paused: bool,
    pub cashback_cap: CashbackCap,
    /// A Checkout with Lucky cards plays at least this much Lucky Amount, so its margin pays for its Draw.
    pub min_lucky_checkout: u64,
    pub free_reserve: u64,
    pub locked_reserve: u64,
    /// Delivered cards' Reference Prices not yet repaid to the Pay Wallet (past the daily cap), held for the owner.
    pub proceeds: u64,
    pub repay_daily_cap: u64,
    pub repay_day: i64,
    pub repaid_today: u64,
    /// Live Average = lucky_paid_total / lucky_amount_total, promised to be about 105.6%.
    pub lucky_settled: u64,
    pub lucky_amount_total: u64,
    pub lucky_paid_total: u64,
    /// May only pause (`pause`), so a time lock on the owner never delays one. All zeros: none.
    pub guardian: Pubkey,
    /// Checkouts' outstanding advances: sent to the Pay Wallet ahead of delivery (`advance`).
    pub advanced: u64,
    /// Refunds owed to customers whose money had been advanced: the Vault doesn't hold them (`pay_refund`).
    pub refunds_pending: u64,
    /// While true, a `settle` that confirms a card and every `advance` also need the verifier's signature: its key is in
    /// the Verifier account (ADR-0018). False: both work as before.
    pub verifier_set: bool,
    /// Advances the verifier has signed for so far: each one's signature is for the next number (`advance_binding`).
    pub verified_advances: u64,
    pub spare: [u8; 7],
    /// Append-only. Grows by one entry with each `add_game_version`.
    #[max_len(0)]
    pub versions: Vec<GameVersion>,
}

impl Config {
    pub fn space(versions: usize) -> usize {
        8 + Config::INIT_SPACE + versions * GameVersion::INIT_SPACE
    }
}

#[account]
#[derive(InitSpace)]
pub struct Customer {
    pub layout: u8,
    pub bump: u8,
    /// The customer's Privy wallet: their Deposit Address, and the key that signs for them.
    pub wallet: Pubkey,
    pub balance: u64,
    pub per_purchase_limit: u64,
    pub daily_limit: u64,
    pub default_mode: Mode,
    pub day: i64,
    pub spent_today: u64,
    /// Running Total = cashback_received - premiums_paid.
    pub premiums_paid: u64,
    pub cashback_received: u64,
    /// Checkouts admitted so far: the next one must carry this number.
    pub checkouts: u64,
    pub spare: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum Status {
    Pending,
    /// Delivered and Lucky: waiting for its randomness.
    Drawing,
    Delivered,
    Failed,
    Reclaimed,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct Card {
    pub mode: Mode,
    pub reference_price: u64,
    pub lucky_amount: u64,
    /// Debited at admission: the Maximum Price, or the Reference Price for Normal.
    pub max_price: u64,
    /// Free Reserve locked for this card: its largest Reference Discount.
    pub locked: u64,
    pub status: Status,
    pub cashback: u64,
    /// Which of the Checkout's randomness requests draws this card.
    pub round: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Checkout {
    pub layout: u8,
    pub bump: u8,
    /// The customer's wallet.
    pub customer: Pubkey,
    pub number: u64,
    /// Paid the rent, and gets it back when the Checkout closes.
    pub payer: Pubkey,
    pub created_at: i64,
    /// Randomness requests made so far; the next request's seed and Randomness account use this number.
    pub rounds: u8,
    pub requested_at: i64,
    /// Sent to the Pay Wallet ahead of delivery and not yet taken by a delivered card. Never more than the Pending
    /// cards' Reference Prices: it is their money.
    pub advanced: u64,
    /// Owed to the customer for failed or reclaimed cards whose money had been advanced. The Checkout stays open
    /// until it is paid. These two took the last spare bytes: a new field needs a bigger Checkout.
    pub refund_pending: u64,
    #[max_len(MAX_CART)]
    pub cards: Vec<Card>,
}

impl Checkout {
    pub fn space(cards: usize) -> usize {
        8 + Checkout::INIT_SPACE - MAX_CART * Card::INIT_SPACE + cards * Card::INIT_SPACE
    }

    /// Every card is delivered (and drawn), failed or reclaimed, and no refund is owed.
    pub fn done(&self) -> bool {
        self.refund_pending == 0
            && self
                .cards
                .iter()
                .all(|c| !matches!(c.status, Status::Pending | Status::Drawing))
    }

    /// The Pending cards' Reference Prices: the most the Checkout may have advanced.
    pub fn pending_value(&self) -> u64 {
        self.cards.iter().filter(|c| c.status == Status::Pending).map(|c| c.reference_price).sum()
    }
}

/// One randomness request to MagicBlock's VRF, for one round of a Checkout's Draws (ADR-0017), at
/// [RANDOMNESS_SEED, checkout, round]. The `settle` or `request_again` that asks opens it, MagicBlock's callback
/// (`store_randomness`) fills it, and `finish_draw` reads it and closes it, returning its rent. The callback writes
/// nothing else, so nothing that changes between the request and the answer can make the answer fail.
#[account]
#[derive(InitSpace)]
pub struct Randomness {
    pub layout: u8,
    pub bump: u8,
    /// Paid its rent, and gets it back when it closes.
    pub payer: Pubkey,
    /// MagicBlock's id for the request, read from their queue right after asking: the VRF input its proof is for.
    pub input: [u8; 32],
    /// sha256 of the VRF output, as MagicBlock's program hands it over once it has checked the proof.
    pub value: [u8; 32],
    pub filled: bool,
}

/// The verifier's key (ADR-0018), at [VERIFIER_SEED]: a key off our VM that co-signs once it has checked, with Bitrefill
/// and the chain, that the money leaving the Vault for the Pay Wallet paid for cards. In force only while Config's
/// `verifier_set` is true.
#[account]
#[derive(InitSpace)]
pub struct Verifier {
    pub layout: u8,
    pub bump: u8,
    pub key: Pubkey,
    pub spare: [u8; 32],
}

/// What the verifier's signature on a `settle` is for (ADR-0018): the Checkout as it checked it, by how many of its cards
/// are delivered and what it has advanced and owes. The settle names this as an account. Any change since (another
/// settle's confirmation, an advance, a refund) and it no longer matches, so one check can't be spent twice.
pub fn settle_binding(checkout: &Pubkey, co: &Checkout) -> Pubkey {
    let delivered = co.cards.iter().filter(|c| matches!(c.status, Status::Delivered | Status::Drawing)).count() as u8;
    let state = [&[delivered][..], &co.advanced.to_le_bytes(), &co.refund_pending.to_le_bytes()].concat();
    Pubkey::new_from_array(hashv(&[b"luckout-settle", checkout.as_ref(), &state]).to_bytes())
}

/// What the verifier's signature on an `advance` is for (ADR-0018): the next verified advance, so of advances signed
/// together, for any Checkouts, only one lands. The server makes one payment at a time anyway.
pub fn advance_binding(verified_advances: u64) -> Pubkey {
    Pubkey::new_from_array(hashv(&[b"luckout-advance", &verified_advances.to_le_bytes()]).to_bytes())
}
