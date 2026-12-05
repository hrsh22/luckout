//! Luckout on Solana (ADR-0015): customer Balances in USDC, Spending Limits and Default Mode, Game Versions,
//! the Cashback Reserve, Checkouts of up to 15 cards, Draws from MagicBlock's VRF that can't be re-rolled (ADR-0017), and
//! advances of a Checkout's own money to the Pay Wallet when its float is short (ADR-0016), co-signed by a verifier off
//! our VM once the owner names one (ADR-0018).
//! All amounts are USDC base units; all rates are basis points.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use ephemeral_vrf_sdk::consts as vrf;
use ephemeral_vrf_sdk::instructions::{create_request_randomness_ix_const, RequestRandomnessParams};
use ephemeral_vrf_sdk::types::SerializableAccountMeta;

pub mod error;
pub mod game;
pub mod state;

use error::LuckoutError;
use game::*;
use state::*;

// One build per environment, each with its own program id: `--features staging` or `--features production`
// for mainnet, none for devnet and tests.
#[cfg(all(feature = "staging", feature = "production"))]
compile_error!("build for staging or production, not both");
#[cfg(not(any(feature = "staging", feature = "production")))]
declare_id!("4Tziwbh1vEDremxPViXgEa91FP3Nv4hUyNmLXMzRK2Z3");
#[cfg(feature = "staging")]
declare_id!("FM2mRU3R8jtCArHTK4fYiSseDmR9vjhJfPa9D5A2sv3F");
#[cfg(feature = "production")]
declare_id!("GCeZ67ann5G1hzNijYtqFiHyAJ4dJy2mwFA6g2eQfssr");

/// Circle's USDC on mainnet: the only token a mainnet build can be set up with.
#[cfg(any(feature = "staging", feature = "production"))]
pub const MAINNET_USDC: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

/// MagicBlock's VRF program, and the queue its oracle answers. Both are the same on devnet and mainnet (read
/// 2026-11-28), so every build uses them. A new queue needs a new build.
pub const VRF_PROGRAM: Pubkey = Pubkey::new_from_array(vrf::VRF_PROGRAM_ID.to_bytes());
pub const VRF_QUEUE: Pubkey = Pubkey::new_from_array(vrf::DEFAULT_QUEUE.to_bytes());
/// Our program's identity PDA, which signs our requests so that only we can ask for a callback into this program.
const IDENTITY: ([u8; 32], u8) =
    vrf::program_identity_pda(&ephemeral_vrf_sdk::Pubkey::new_from_array(crate::ID.to_bytes()));
/// The VRF program's identity for callbacks into this program only: it signs `store_randomness`, and only after
/// MagicBlock's program has checked the proof. Callbacks into other programs get other identities.
pub const VRF_IDENTITY: Pubkey = Pubkey::new_from_array(
    vrf::scoped_vrf_identity_const(&ephemeral_vrf_sdk::Pubkey::new_from_array(crate::ID.to_bytes())).0,
);

const SLOT_HASHES: Pubkey = pubkey!("SysvarS1otHashes111111111111111111111111111");

pub const DAY: i64 = 86_400;
pub const RECLAIM_AFTER: i64 = DAY;
/// 1 USDC: what a deposit's fee is worth moving for.
pub const MIN_DEPOSIT: u64 = 1_000_000;
pub const DEFAULT_PER_PURCHASE_LIMIT: u64 = 200_000_000;
pub const DEFAULT_DAILY_LIMIT: u64 = 1_000_000_000;
pub const DEFAULT_CASHBACK_CAP: CashbackCap = CashbackCap { fixed: Some(50_000_000), reserve_bps: 2_000 };
/// 0.5 USDC, the smallest card: any Lucky card can be bought (ADR-0017).
pub const DEFAULT_MIN_LUCKY_CHECKOUT: u64 = 500_000;
pub const DEFAULT_REPAY_DAILY_CAP: u64 = 500_000_000;

/// One card to admit, as the customer confirmed it. `mode: None` plays their Default Mode.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct CardOrder {
    pub reference_price: u64,
    pub mode: Option<Mode>,
    /// The most the customer confirmed for this card; a higher Maximum Price is refused.
    pub max_debit: u64,
    /// The Lucky Amount the customer confirmed; without it, the most the reserve allows now.
    pub lucky_amount: Option<u64>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct QuoteItem {
    pub reference_price: u64,
    pub mode: Mode,
    pub lucky_amount: Option<u64>,
}

#[event]
pub struct Deposited {
    pub customer: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Withdrawn {
    pub customer: Pubkey,
    pub amount: u64,
    pub to: Pubkey,
}

#[event]
pub struct Admitted {
    pub customer: Pubkey,
    pub checkout: Pubkey,
    pub number: u64,
    pub cards: Vec<Card>,
}

#[event]
pub struct Settled {
    pub checkout: Pubkey,
    pub delivered: Vec<u8>,
    pub failed: Vec<u8>,
    /// Delivered cards' Reference Prices the Checkout's advance already paid the Pay Wallet.
    pub from_advance: u64,
    pub repaid: u64,
    pub to_proceeds: u64,
    /// The failed cards' money that had been advanced: owed to the customer until `pay_refund`.
    pub refund_pending: u64,
}

#[event]
pub struct Reclaimed {
    pub checkout: Pubkey,
    pub card: u8,
    /// Back in the Balance now.
    pub amount: u64,
    /// The rest of the Maximum Price, which had been advanced: owed until `pay_refund`.
    pub refund_pending: u64,
}

#[event]
pub struct Advanced {
    pub checkout: Pubkey,
    pub amount: u64,
}

#[event]
pub struct RefundPaid {
    pub checkout: Pubkey,
    pub customer: Pubkey,
    pub amount: u64,
}

/// A request to MagicBlock: `input` is the VRF input its answer's proof is for, and `randomness` the account the
/// answer is stored in.
#[event]
pub struct DrawRequested {
    pub checkout: Pubkey,
    pub round: u8,
    pub seed: [u8; 32],
    pub randomness: Pubkey,
    pub input: [u8; 32],
}

/// A Draw Proof (ADR-0005, ADR-0017): MagicBlock's answer to `input` is the transaction that wrote `randomness` into the
/// account `request`, where its VRF program checked the proof; the rest anyone can recompute from it. Named anew with
/// MagicBlock (it was `Draw`), so an ORAO-era record, laid out differently, is never read as one.
#[event]
pub struct Drawn {
    pub checkout: Pubkey,
    pub customer: Pubkey,
    pub card: u8,
    pub round: u8,
    pub seed: [u8; 32],
    pub request: Pubkey,
    pub input: [u8; 32],
    pub randomness: [u8; 32],
    pub random: [u8; 32],
    pub roll: u32,
    pub game_version: u32,
    pub reference_price: u64,
    pub lucky_amount: u64,
    pub max_price: u64,
    pub final_bps: u32,
    pub final_price: u64,
    pub cashback: u64,
}

/// The owner named the verifier, or removed it (`None`).
#[event]
pub struct VerifierSet {
    pub verifier: Option<Pubkey>,
}

#[event]
pub struct OwnerMoved {
    pub what: String,
    pub amount: u64,
    pub to: Pubkey,
}

#[program]
pub mod luckout {
    use super::*;

    // ---------- setup ----------

    /// Only the program's upgrade authority can initialize it, and becomes the owner.
    pub fn initialize(ctx: Context<Initialize>, operator: Pubkey) -> Result<()> {
        let owner = ctx.accounts.owner.key();
        require!(operator != owner && operator != crate::ID, LuckoutError::BadRole);
        #[cfg(any(feature = "staging", feature = "production"))]
        require_keys_eq!(ctx.accounts.usdc_mint.key(), MAINNET_USDC, LuckoutError::NotUsdc);
        ctx.accounts.config.set_inner(Config {
            layout: LAYOUT,
            bump: ctx.bumps.config,
            vault_authority_bump: ctx.bumps.vault_authority,
            owner,
            pending_owner: None,
            operator,
            usdc_mint: ctx.accounts.usdc_mint.key(),
            vault: ctx.accounts.vault.key(),
            pay_wallet: ctx.accounts.pay_wallet.key(),
            paused: false,
            cashback_cap: DEFAULT_CASHBACK_CAP,
            min_lucky_checkout: DEFAULT_MIN_LUCKY_CHECKOUT,
            free_reserve: 0,
            locked_reserve: 0,
            proceeds: 0,
            repay_daily_cap: DEFAULT_REPAY_DAILY_CAP,
            repay_day: 0,
            repaid_today: 0,
            lucky_settled: 0,
            lucky_amount_total: 0,
            lucky_paid_total: 0,
            guardian: Pubkey::default(),
            advanced: 0,
            refunds_pending: 0,
            verifier_set: false,
            verified_advances: 0,
            spare: [0; 7],
            versions: default_game_versions(),
        });
        Ok(())
    }

    // ---------- customer (their wallet signs; our fee payer pays) ----------

    /// Opens the customer's account with the Default Mode they chose. Sent with the one-time approval that
    /// makes the Vault's authority the delegate of their USDC account.
    pub fn open(ctx: Context<Open>, default_mode: Mode) -> Result<()> {
        fresh(ctx.accounts.config.layout)?;
        known_mode(&ctx.accounts.config, default_mode)?;
        ctx.accounts.customer.set_inner(Customer {
            layout: PLAIN_LAYOUT,
            bump: ctx.bumps.customer,
            wallet: ctx.accounts.wallet.key(),
            balance: 0,
            per_purchase_limit: DEFAULT_PER_PURCHASE_LIMIT,
            daily_limit: DEFAULT_DAILY_LIMIT,
            default_mode,
            day: 0,
            spent_today: 0,
            premiums_paid: 0,
            cashback_received: 0,
            checkouts: 0,
            spare: [0; 32],
        });
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        let a = ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        require!(amount > 0, LuckoutError::NothingToWithdraw);
        require!(a.customer.balance >= amount, LuckoutError::InsufficientBalance);
        a.customer.balance -= amount;
        pay_out(&a.config, &a.vault, &a.vault_authority, a.to.to_account_info(), amount)?;
        emit!(Withdrawn { customer: a.customer.wallet, amount, to: a.to.key() });
        Ok(())
    }

    /// `u64::MAX` is "No limit".
    pub fn set_limits(ctx: Context<CustomerSetting>, per_purchase: u64, daily: u64) -> Result<()> {
        let c = &mut ctx.accounts.customer;
        fresh(c.layout)?;
        c.per_purchase_limit = per_purchase;
        c.daily_limit = daily;
        Ok(())
    }

    pub fn set_default_mode(ctx: Context<CustomerSetting>, mode: Mode) -> Result<()> {
        fresh(ctx.accounts.customer.layout)?;
        known_mode(&ctx.accounts.config, mode)?;
        ctx.accounts.customer.default_mode = mode;
        Ok(())
    }

    /// The customer takes back the full amount of a card nobody confirmed or failed within 24 hours: from the Vault,
    /// except a part that had been advanced, which is owed as a pending refund (`refund`).
    pub fn reclaim(ctx: Context<Reclaim>, card: u8) -> Result<()> {
        let a = ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        fresh(a.checkout.layout)?;
        let now = Clock::get()?.unix_timestamp;
        require!(now >= a.checkout.created_at + RECLAIM_AFTER, LuckoutError::TooEarlyToReclaim);
        let c = a.checkout.cards.get_mut(card as usize).ok_or(LuckoutError::UnknownCard)?;
        require!(c.status == Status::Pending, LuckoutError::NotPending);
        let due = unwind(&mut a.config, c, Status::Reclaimed);
        let pending = refund(&mut a.config, &mut a.customer, &mut a.checkout, due);
        emit!(Reclaimed { checkout: a.checkout.key(), card, amount: due - pending, refund_pending: pending });
        close_if_done(&a.checkout, &a.checkout_payer)
    }

    // ---------- anyone ----------

    /// Moves the USDC in a customer's approved account into their own Balance, and nowhere else.
    pub fn deposit_for(ctx: Context<DepositFor>) -> Result<()> {
        let a = ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        let amount = a.source.amount.min(a.source.delegated_amount);
        require!(amount >= MIN_DEPOSIT, LuckoutError::DepositTooSmall);
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                Transfer {
                    from: a.source.to_account_info(),
                    to: a.vault.to_account_info(),
                    authority: a.vault_authority.to_account_info(),
                },
                &[&[VAULT_AUTHORITY_SEED, &[a.config.vault_authority_bump]]],
            ),
            amount,
        )?;
        a.customer.balance += amount;
        emit!(Deposited { customer: a.customer.wallet, amount });
        Ok(())
    }

    /// Finishes the Draws of the cards waiting on `round`'s randomness, once MagicBlock has answered. Anyone may call
    /// it; it only reads the stored value, and closes its account, so it runs once.
    pub fn finish_draw(ctx: Context<FinishDraw>, round: u8) -> Result<()> {
        let checkout_key = ctx.accounts.checkout.key();
        let seed = draw_seed(&checkout_key, round);
        let request = ctx.accounts.randomness.key();
        let a = &mut *ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        fresh(a.checkout.layout)?;
        fresh(a.randomness.layout)?;
        require!(a.randomness.filled, LuckoutError::RandomnessNotFilled);
        let (value, input) = (a.randomness.value, a.randomness.input);
        let mut proofs = vec![];
        let customer_wallet = a.checkout.customer;
        for (i, card) in a.checkout.cards.iter_mut().enumerate() {
            let Mode::Lucky(v) = card.mode else { continue };
            if card.status != Status::Drawing || card.round != round {
                continue;
            }
            let outcomes = version(&a.config.versions, v)?.outcomes.clone();
            let random = card_random(&value, i as u8);
            let roll = roll_from_random(&random);
            let final_bps = final_bps_for_roll(&outcomes, roll);
            let price = final_price(card.reference_price, card.lucky_amount, card.max_price, final_bps);
            let cashback = card.max_price - price;
            let premium = card.max_price - card.reference_price;

            a.customer.balance += cashback;
            a.customer.premiums_paid += premium;
            a.customer.cashback_received += cashback;
            // Free Reserve changes by Risk Premium - Cashback once the lock is released.
            a.config.locked_reserve -= card.locked;
            a.config.free_reserve = a.config.free_reserve + card.locked + premium - cashback;
            a.config.lucky_settled += 1;
            a.config.lucky_amount_total += card.lucky_amount;
            a.config.lucky_paid_total += card.lucky_amount + premium - cashback;
            card.cashback = cashback;
            card.status = Status::Delivered;
            proofs.push(Drawn {
                checkout: checkout_key,
                customer: customer_wallet,
                card: i as u8,
                round,
                seed,
                request,
                input,
                randomness: value,
                random,
                roll,
                game_version: v,
                reference_price: card.reference_price,
                lucky_amount: card.lucky_amount,
                max_price: card.max_price,
                final_bps,
                final_price: price,
                cashback,
            });
        }
        require!(!proofs.is_empty(), LuckoutError::NothingToDraw);
        a.randomness.close(a.randomness_payer.to_account_info())?;
        close_if_done(&a.checkout, &a.checkout_payer)?;
        for proof in proofs {
            emit_cpi!(proof);
        }
        Ok(())
    }

    /// Replaces a request MagicBlock never answered, once it has left their queue: their program removes a request
    /// only when it answers it (which fills its account in the same transaction) or when anyone purges it, 120 s after it
    /// was made. So an unfilled account and no request in the queue mean nobody can answer it any more. Its cards move to
    /// a new request, and its account closes. A filled request can't be replaced, so this never re-rolls a Draw.
    pub fn request_again(ctx: Context<RequestAgain>, round: u8) -> Result<()> {
        let a = &mut *ctx.accounts;
        fresh(a.checkout.layout)?;
        fresh(a.old_randomness.layout)?;
        require!(!a.old_randomness.filled, LuckoutError::RandomnessFilled);
        require!(queued(&a.oracle_queue, &a.old_randomness.key()).is_none(), LuckoutError::StillQueued);
        let next = a.checkout.rounds;
        let mut moved = 0;
        for card in a.checkout.cards.iter_mut().filter(|c| c.status == Status::Drawing && c.round == round) {
            card.round = next;
            moved += 1;
        }
        require!(moved > 0, LuckoutError::NothingToDraw);
        request_randomness(
            &a.payer,
            &a.program_identity,
            &a.oracle_queue,
            &a.slot_hashes,
            &a.system_program,
            &mut a.randomness,
            ctx.bumps.randomness,
            &mut a.checkout,
        )?;
        // After the request: lamports moved before a call into another program must balance among its accounts.
        a.old_randomness.close(a.old_payer.to_account_info())
    }

    /// MagicBlock's answer: its VRF program calls this, signing as our scoped identity, once it has checked the proof
    /// for the request's input. It only stores the value. It can't fail for a request we made: the account was opened
    /// with the request and only `finish_draw` (once filled) or `request_again` (once the request is gone) closes it, and
    /// nothing here depends on anything else. A failed answer would show the value without keeping it.
    pub fn store_randomness(ctx: Context<StoreRandomness>, randomness: [u8; 32]) -> Result<()> {
        let r = &mut ctx.accounts.randomness;
        require!(!r.filled, LuckoutError::RandomnessFilled);
        r.value = randomness;
        r.filled = true;
        Ok(())
    }

    // ---------- operator ----------

    /// Admits a Checkout: every card or none, in order, each debiting its Maximum Price and locking the reserve
    /// as the cards before it left it. `number` must be the customer's next, so a retry of an admitted
    /// Checkout fails even after its account has closed.
    pub fn admit(ctx: Context<Admit>, number: u64, cards: Vec<CardOrder>) -> Result<()> {
        let a = ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        require!(!a.config.paused, LuckoutError::Paused);
        require!(!cards.is_empty() && cards.len() <= MAX_CART, LuckoutError::BadCart);
        require!(number == a.customer.checkouts, LuckoutError::WrongCheckoutNumber);
        let now = Clock::get()?.unix_timestamp;
        let (config, customer) = (&mut a.config, &mut a.customer);
        if customer.day != now / DAY {
            customer.day = now / DAY;
            customer.spent_today = 0;
        }
        let (mut admitted, mut lucky_total, mut any_lucky) = (vec![], 0u64, false);
        for o in cards {
            let mode = o.mode.unwrap_or(customer.default_mode);
            let q = quote_at(
                &config.cashback_cap,
                &config.versions,
                config.free_reserve,
                o.reference_price,
                mode,
                o.lucky_amount,
            )?;
            let debit = q.max_price;
            require!(debit <= o.max_debit, LuckoutError::PriceChanged);
            require!(debit <= customer.per_purchase_limit, LuckoutError::OverPerPurchaseLimit);
            require!(customer.spent_today.saturating_add(debit) <= customer.daily_limit, LuckoutError::OverDailyLimit);
            require!(customer.balance >= debit, LuckoutError::InsufficientBalance);
            customer.balance -= debit;
            customer.spent_today += debit;
            let lock = lock_for(&config.versions, &q)?;
            config.free_reserve -= lock;
            config.locked_reserve += lock;
            if matches!(mode, Mode::Lucky(_)) {
                any_lucky = true;
                lucky_total += q.lucky_amount;
            }
            admitted.push(Card {
                mode,
                reference_price: q.reference_price,
                lucky_amount: q.lucky_amount,
                max_price: q.max_price,
                locked: lock,
                status: Status::Pending,
                cashback: 0,
                round: 0,
            });
        }
        require!(!any_lucky || lucky_total >= config.min_lucky_checkout, LuckoutError::LuckyCheckoutTooSmall);
        customer.checkouts += 1;
        emit!(Admitted { customer: customer.wallet, checkout: a.checkout.key(), number, cards: admitted.clone() });
        a.checkout.set_inner(Checkout {
            layout: PLAIN_LAYOUT,
            bump: ctx.bumps.checkout,
            customer: customer.wallet,
            number,
            payer: a.payer.key(),
            created_at: now,
            rounds: 0,
            requested_at: 0,
            advanced: 0,
            refund_pending: 0,
            cards: admitted,
        });
        Ok(())
    }

    /// Confirms delivery of `delivered` and fails `failed`. Delivered cards' Reference Prices are owed to the Pay
    /// Wallet: the Checkout's advance covers them first, and the rest is repaid up to the daily cap; past it they wait
    /// as Proceeds. Failed cards come back in full (`refund`). Delivered Lucky cards share one randomness request,
    /// made in this same instruction, after delivery is confirmed (ADR-0001, amended).
    pub fn settle(ctx: Context<Settle>, delivered: Vec<u8>, failed: Vec<u8>) -> Result<()> {
        let checkout_key = ctx.accounts.checkout.key();
        let a = &mut *ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        fresh(a.checkout.layout)?;
        let n = a.checkout.cards.len();
        require!(
            !(delivered.is_empty() && failed.is_empty()) && delivered.len() + failed.len() <= n,
            LuckoutError::BadCart
        );
        let mut seen = 0u16;
        let mut check = |i: u8| -> Result<usize> {
            require!((i as usize) < n, LuckoutError::UnknownCard);
            require!(seen & (1 << i) == 0, LuckoutError::DuplicateCard);
            seen |= 1 << i;
            Ok(i as usize)
        };
        // Only a confirmation repays the Pay Wallet: failing cards needs no verifier.
        if !delivered.is_empty() {
            let binding = settle_binding(&checkout_key, &a.checkout);
            verified(&a.config, &a.verifier, &a.verifier_signer, &a.verifier_binding, binding)?;
        }
        let (mut owed, mut lucky) = (0u64, false);
        let round = a.checkout.rounds;
        for &i in &delivered {
            let c = &mut a.checkout.cards[check(i)?];
            require!(c.status == Status::Pending, LuckoutError::NotPending);
            owed += c.reference_price;
            if matches!(c.mode, Mode::Lucky(_)) {
                c.status = Status::Drawing;
                c.round = round;
                lucky = true;
            } else {
                c.status = Status::Delivered;
            }
        }
        let mut due = 0;
        for &i in &failed {
            let c = &mut a.checkout.cards[check(i)?];
            require!(c.status == Status::Pending, LuckoutError::NotPending);
            due += unwind(&mut a.config, c, Status::Failed);
        }

        // What the advance already paid the Pay Wallet isn't paid again, and isn't counted against the cap again.
        let from_advance = owed.min(a.checkout.advanced);
        a.checkout.advanced -= from_advance;
        a.config.advanced -= from_advance;
        let owed = owed - from_advance;
        let refund_pending = refund(&mut a.config, &mut a.customer, &mut a.checkout, due);

        let now = Clock::get()?.unix_timestamp;
        let repaid = owed.min(repay_room(&mut a.config, now));
        a.config.repaid_today += repaid;
        a.config.proceeds += owed - repaid;
        if repaid > 0 {
            pay_out(&a.config, &a.vault, &a.vault_authority, a.pay_wallet.to_account_info(), repaid)?;
        }
        emit!(Settled {
            checkout: checkout_key,
            delivered,
            failed,
            from_advance,
            repaid,
            to_proceeds: owed - repaid,
            refund_pending
        });

        // Exactly when a Lucky card is delivered: a Randomness account opened for nothing would block the next one.
        let accounts = (&a.vrf, &a.program_identity, &a.oracle_queue, &a.slot_hashes, &mut a.randomness);
        match (lucky, accounts) {
            (true, (Some(_), Some(identity), Some(queue), Some(hashes), Some(randomness))) => {
                let bump = ctx.bumps.randomness.ok_or(LuckoutError::MissingRandomnessAccounts)?;
                request_randomness(
                    &a.payer,
                    identity,
                    queue,
                    hashes,
                    &a.system_program,
                    randomness,
                    bump,
                    &mut a.checkout,
                )?
            }
            (false, (None, None, None, None, None)) => {}
            _ => return err!(LuckoutError::MissingRandomnessAccounts),
        }
        close_if_done(&a.checkout, &a.checkout_payer)
    }

    /// Sends part of a Checkout's own money from the Vault to the Pay Wallet, when the float alone can't pay its
    /// invoice (ADR-0016). Never more than its Pending cards' Reference Prices, and counted against the daily repay cap
    /// as `settle`'s repayments are, so stolen keys can move no more a day than before. Unlike `settle`, it fails when
    /// the cap has no room: nothing waits as Proceeds.
    pub fn advance(ctx: Context<Advance>, amount: u64) -> Result<()> {
        let a = ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.checkout.layout)?;
        require!(!a.config.paused, LuckoutError::Paused);
        verified(
            &a.config,
            &a.verifier,
            &a.verifier_signer,
            &a.verifier_binding,
            advance_binding(a.config.verified_advances),
        )?;
        if a.config.verifier_set {
            a.config.verified_advances += 1;
        }
        let room = a.checkout.pending_value().saturating_sub(a.checkout.advanced);
        require!(amount > 0 && amount <= room, LuckoutError::BadAdvance);
        let now = Clock::get()?.unix_timestamp;
        require!(amount <= repay_room(&mut a.config, now), LuckoutError::OverRepayCap);
        a.config.repaid_today += amount;
        a.config.advanced += amount;
        a.checkout.advanced += amount;
        // An older build would misread it now: it refuses it instead.
        a.checkout.layout = LAYOUT;
        pay_out(&a.config, &a.vault, &a.vault_authority, a.pay_wallet.to_account_info(), amount)?;
        emit!(Advanced { checkout: a.checkout.key(), amount });
        Ok(())
    }

    // ---------- anyone who brings the USDC ----------

    /// Pays `amount` of a Checkout's pending refund: `payer` sends it from `from` into the Vault, and it goes to the
    /// customer's Balance. The Pay Wallet in practice, the owner if ever needed; never more than is pending.
    pub fn pay_refund(ctx: Context<PayRefund>, amount: u64) -> Result<()> {
        let a = ctx.accounts;
        fresh(a.config.layout)?;
        fresh(a.customer.layout)?;
        fresh(a.checkout.layout)?;
        require!(amount > 0 && amount <= a.checkout.refund_pending, LuckoutError::BadRefund);
        token::transfer(
            CpiContext::new(
                token::ID,
                Transfer {
                    from: a.from.to_account_info(),
                    to: a.vault.to_account_info(),
                    authority: a.payer.to_account_info(),
                },
            ),
            amount,
        )?;
        a.checkout.refund_pending -= amount;
        a.config.refunds_pending -= amount;
        a.customer.balance += amount;
        emit!(RefundPaid { checkout: a.checkout.key(), customer: a.customer.wallet, amount });
        close_if_done(&a.checkout, &a.checkout_payer)
    }

    // ---------- owner ----------

    pub fn set_operator(ctx: Context<OwnerOnly>, operator: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require!(
            operator != c.owner && Some(operator) != c.pending_owner && operator != crate::ID,
            LuckoutError::BadRole
        );
        c.operator = operator;
        Ok(())
    }

    pub fn set_pay_wallet(ctx: Context<SetPayWallet>) -> Result<()> {
        ctx.accounts.config.pay_wallet = ctx.accounts.pay_wallet.key();
        Ok(())
    }

    /// Names the verifier, or removes it with `None` (ADR-0018). While one is named, a `settle` that confirms a card and
    /// every `advance` need its signature as well as the operator's; without one, both work as before. Its key lives in
    /// its own account, which the owner opens the first time.
    pub fn set_verifier(ctx: Context<SetVerifier>, verifier: Option<Pubkey>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        if let Some(v) = verifier {
            require!(
                v != c.owner
                    && Some(v) != c.pending_owner
                    && v != c.operator
                    && v != crate::ID
                    && v != Pubkey::default(),
                LuckoutError::BadRole
            );
        }
        c.verifier_set = verifier.is_some();
        ctx.accounts.verifier.set_inner(Verifier {
            layout: LAYOUT,
            bump: ctx.bumps.verifier,
            key: verifier.unwrap_or_default(),
            spare: [0; 32],
        });
        emit!(VerifierSet { verifier });
        Ok(())
    }

    /// Stops only new Checkouts.
    pub fn set_paused(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        Ok(())
    }

    /// `None` removes the guardian.
    pub fn set_guardian(ctx: Context<OwnerOnly>, guardian: Option<Pubkey>) -> Result<()> {
        ctx.accounts.config.guardian = guardian.unwrap_or_default();
        Ok(())
    }

    /// The guardian's only power, which the owner has too: stop new Checkouts at once. Only the owner restarts them.
    pub fn pause(ctx: Context<Pause>) -> Result<()> {
        ctx.accounts.config.paused = true;
        Ok(())
    }

    /// One card pays at most the lower of `fixed` (`None` is off) and `reserve_bps` of Free Reserve.
    pub fn set_cashback_cap(ctx: Context<OwnerOnly>, fixed: Option<u64>, reserve_bps: u32) -> Result<()> {
        require!(
            fixed != Some(0) && reserve_bps > 0 && reserve_bps <= MAX_CAP_RESERVE_BPS,
            LuckoutError::BadCashbackCap
        );
        ctx.accounts.config.cashback_cap = CashbackCap { fixed, reserve_bps };
        Ok(())
    }

    pub fn set_repay_cap(ctx: Context<OwnerOnly>, daily: u64) -> Result<()> {
        ctx.accounts.config.repay_daily_cap = daily;
        Ok(())
    }

    pub fn set_min_lucky_checkout(ctx: Context<OwnerOnly>, amount: u64) -> Result<()> {
        ctx.accounts.config.min_lucky_checkout = amount;
        Ok(())
    }

    pub fn add_game_version(ctx: Context<AddGameVersion>, version: GameVersion) -> Result<()> {
        validate_game_version(&version)?;
        let c = &mut ctx.accounts.config;
        require!(c.versions.len() < MAX_VERSIONS, LuckoutError::TooManyVersions);
        c.versions.push(version);
        Ok(())
    }

    pub fn fund_reserve(ctx: Context<FundReserve>, amount: u64) -> Result<()> {
        let a = ctx.accounts;
        require!(amount > 0, LuckoutError::NothingToWithdraw);
        token::transfer(
            CpiContext::new(
                token::ID,
                Transfer {
                    from: a.from.to_account_info(),
                    to: a.vault.to_account_info(),
                    authority: a.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        a.config.free_reserve += amount;
        emit!(OwnerMoved { what: "reserve_funded".into(), amount, to: a.vault.key() });
        Ok(())
    }

    pub fn withdraw_reserve(ctx: Context<OwnerPayout>, amount: u64) -> Result<()> {
        let a = ctx.accounts;
        require!(amount > 0, LuckoutError::NothingToWithdraw);
        require!(a.config.free_reserve >= amount, LuckoutError::ExceedsFreeReserve);
        require_keys_eq!(a.to.owner, a.config.owner, LuckoutError::WrongTokenAccount);
        a.config.free_reserve -= amount;
        pay_out(&a.config, &a.vault, &a.vault_authority, a.to.to_account_info(), amount)?;
        emit!(OwnerMoved { what: "reserve_withdrawn".into(), amount, to: a.to.key() });
        Ok(())
    }

    /// Proceeds go to the owner, or to the Pay Wallet.
    pub fn withdraw_proceeds(ctx: Context<OwnerPayout>, amount: u64) -> Result<()> {
        let a = ctx.accounts;
        require!(amount > 0, LuckoutError::NothingToWithdraw);
        require!(a.config.proceeds >= amount, LuckoutError::ExceedsProceeds);
        require!(a.to.owner == a.config.owner || a.to.key() == a.config.pay_wallet, LuckoutError::WrongTokenAccount);
        a.config.proceeds -= amount;
        pay_out(&a.config, &a.vault, &a.vault_authority, a.to.to_account_info(), amount)?;
        emit!(OwnerMoved { what: "proceeds_withdrawn".into(), amount, to: a.to.key() });
        Ok(())
    }

    /// Proposes a new owner, or withdraws the proposal with `None`. Nothing changes until it accepts, so the
    /// owner and the upgrade authority can move to a multisig later without changing the program.
    pub fn propose_owner(ctx: Context<OwnerOnly>, new_owner: Option<Pubkey>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        if let Some(o) = new_owner {
            require!(o != c.owner && o != c.operator && o != crate::ID, LuckoutError::BadRole);
        }
        c.pending_owner = new_owner;
        Ok(())
    }

    pub fn accept_owner(ctx: Context<AcceptOwner>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        let caller = ctx.accounts.new_owner.key();
        require!(c.pending_owner == Some(caller), LuckoutError::NotProposedOwner);
        require!(caller != c.operator, LuckoutError::BadRole);
        c.owner = caller;
        c.pending_owner = None;
        Ok(())
    }

    // ---------- views (simulated) ----------

    /// A cart's terms, card by card, as `admit` would take them now: each Lucky card's cap and lock come from
    /// the Free Reserve the cards before it left. A Lucky card the reserve can't cover comes back Normal; a
    /// confirmed Lucky Amount it no longer covers is quoted as without one, so the caller sees it moved.
    pub fn quote_many(ctx: Context<ReadConfig>, items: Vec<QuoteItem>) -> Result<Vec<Quote>> {
        let c = &ctx.accounts.config;
        require!(!items.is_empty() && items.len() <= MAX_CART, LuckoutError::BadCart);
        let mut free = c.free_reserve;
        let mut quotes = Vec::with_capacity(items.len());
        for i in items {
            let r = i.reference_price;
            let (mode, confirmed) = match i.mode {
                Mode::Lucky(v) => match lucky_allowed(&c.cashback_cap, version(&c.versions, v)?, free, r) {
                    0 => (Mode::Normal, None),
                    allowed => (i.mode, i.lucky_amount.filter(|&x| x > 0 && x <= allowed)),
                },
                m => (m, None),
            };
            let q = quote_at(&c.cashback_cap, &c.versions, free, r, mode, confirmed)?;
            free -= lock_for(&c.versions, &q)?;
            quotes.push(q);
        }
        Ok(quotes)
    }
}

// ---------- helpers ----------

fn known_mode(config: &Config, mode: Mode) -> Result<()> {
    if let Mode::Lucky(v) = mode {
        version(&config.versions, v)?;
    }
    Ok(())
}

/// While the owner has named a verifier (ADR-0018), `signer` must be it, read from its account, and the transaction must
/// name `expected`, the state it checked (`settle_binding`, `advance_binding`). Without one, all three may be left out,
/// as a server from before ADR-0018 does.
fn verified(
    config: &Config,
    verifier: &Option<Account<Verifier>>,
    signer: &Option<Signer>,
    binding: &Option<UncheckedAccount>,
    expected: Pubkey,
) -> Result<()> {
    if !config.verifier_set {
        return Ok(());
    }
    match (verifier, signer, binding) {
        (Some(v), Some(s), Some(b)) if v.key == s.key() && b.key() == expected => Ok(()),
        _ => err!(LuckoutError::NotVerified),
    }
}

/// The card's lock returns to Free Reserve, and everything debited for it is due back to the customer (`refund`).
/// No Draw.
fn unwind(config: &mut Config, card: &mut Card, status: Status) -> u64 {
    config.locked_reserve -= card.locked;
    config.free_reserve += card.locked;
    card.status = status;
    card.max_price
}

/// Pays back `due` for cards just failed or reclaimed: from the Vault, except the part of the Checkout's advance its
/// Pending cards no longer back. That part already left for the Pay Wallet, so it becomes the customer's pending
/// refund (ADR-0016); the Vault never pays out another customer's money for it. Returns that part.
fn refund(config: &mut Config, customer: &mut Customer, checkout: &mut Checkout, due: u64) -> u64 {
    let unbacked = checkout.advanced.saturating_sub(checkout.pending_value());
    checkout.advanced -= unbacked;
    checkout.refund_pending += unbacked;
    config.advanced -= unbacked;
    config.refunds_pending += unbacked;
    customer.balance += due - unbacked;
    unbacked
}

/// What may still leave the Vault for the Pay Wallet today under the owner's daily repay cap.
fn repay_room(config: &mut Config, now: i64) -> u64 {
    if config.repay_day != now / DAY {
        config.repay_day = now / DAY;
        config.repaid_today = 0;
    }
    config.repay_daily_cap.saturating_sub(config.repaid_today)
}

fn pay_out<'info>(
    config: &Config,
    vault: &Account<'info, TokenAccount>,
    vault_authority: &UncheckedAccount<'info>,
    to: AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            Transfer { from: vault.to_account_info(), to, authority: vault_authority.to_account_info() },
            &[&[VAULT_AUTHORITY_SEED, &[config.vault_authority_bump]]],
        ),
        amount,
    )
}

fn close_if_done<'info>(checkout: &Account<'info, Checkout>, payer: &UncheckedAccount<'info>) -> Result<()> {
    if checkout.done() {
        checkout.close(payer.to_account_info())?;
    }
    Ok(())
}

/// MagicBlock's id for the request that names `account`, while it waits in their queue. Read straight from the queue's
/// layout (`QueueAccount` in solana-vrf's api/src/state/queue.rs, at commit 692f989): an 8-byte discriminator (3), a
/// 12-byte header (item count, cursor, index, paused, padding), then items from byte 16 of what follows the
/// discriminator, to the cursor. Each item is 96 bytes (slot, id, callback program, offsets and lengths, flags), then
/// its callback discriminator, its accounts (33 bytes each) and its arguments, padded to 8 bytes. The accounts' offset is
/// from the same place. An account that isn't the queue holds no request.
fn queued(queue: &AccountInfo, account: &Pubkey) -> Option<[u8; 32]> {
    if *queue.owner != VRF_PROGRAM {
        return None;
    }
    queued_in(&queue.try_borrow_data().ok()?, account)
}

/// `queued` on the queue's data.
pub fn queued_in(data: &[u8], account: &Pubkey) -> Option<[u8; 32]> {
    if data.len() < 20 || data[..8] != [3, 0, 0, 0, 0, 0, 0, 0] {
        return None;
    }
    let body = &data[8..];
    let u16_at = |at: usize| u16::from_le_bytes([body[at], body[at + 1]]) as usize;
    let u32_at = |at: usize| u32::from_le_bytes(body[at..at + 4].try_into().unwrap()) as usize;
    let end = match u32_at(4) {
        0 => 16,
        cursor => cursor.min(body.len()),
    };
    let mut at = 16;
    while at + 96 <= end {
        let item = &body[at..at + 96];
        let (metas_at, metas) = (u32_at(at + 76), u16_at(at + 86));
        let ours = item[91] == 1 && item[40..72] == crate::ID.to_bytes() && metas > 0 && metas_at + 32 <= body.len();
        if ours && body[metas_at..metas_at + 32] == account.to_bytes() {
            return Some(item[8..40].try_into().unwrap());
        }
        let len = 96 + u16_at(at + 84) + metas * 33 + u16_at(at + 88);
        at = (at + len + 7) & !7;
    }
    None
}

/// Asks MagicBlock for one value for the Checkout's next round, paid by our fee payer, with its answer to be stored in
/// `randomness` (just opened at that round's address), and keeps the request's id from their queue.
#[allow(clippy::too_many_arguments)]
fn request_randomness<'info>(
    payer: &Signer<'info>,
    identity: &UncheckedAccount<'info>,
    queue: &UncheckedAccount<'info>,
    slot_hashes: &UncheckedAccount<'info>,
    system_program: &Program<'info, System>,
    randomness: &mut Account<'info, Randomness>,
    bump: u8,
    checkout: &mut Account<'info, Checkout>,
) -> Result<()> {
    let round = checkout.rounds;
    require!(round < u8::MAX, LuckoutError::TooManyRounds);
    let checkout_key = checkout.key();
    let seed = draw_seed(&checkout_key, round);
    let ix = create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: payer.key().to_bytes().into(),
            oracle_queue: vrf::DEFAULT_QUEUE,
            callback_program_id: crate::ID.to_bytes().into(),
            callback_discriminator: instruction::StoreRandomness::DISCRIMINATOR.to_vec(),
            caller_seed: seed,
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: randomness.key().to_bytes().into(),
                is_signer: false,
                is_writable: true,
            }]),
            callback_args: None,
        },
        IDENTITY.0.into(),
    );
    invoke_signed(
        &ix,
        &[
            payer.to_account_info(),
            identity.to_account_info(),
            queue.to_account_info(),
            system_program.to_account_info(),
            slot_hashes.to_account_info(),
        ],
        &[&[vrf::IDENTITY, &[IDENTITY.1]]],
    )?;
    let input = queued(queue, &randomness.key()).ok_or(LuckoutError::NotQueued)?;
    randomness.set_inner(Randomness { layout: LAYOUT, bump, payer: payer.key(), input, value: [0; 32], filled: false });
    checkout.rounds += 1;
    checkout.requested_at = Clock::get()?.unix_timestamp;
    emit!(DrawRequested { checkout: checkout_key, round, seed, randomness: randomness.key(), input });
    Ok(())
}

// ---------- accounts ----------

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = Config::space(3), seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    /// CHECK: a data-less PDA that owns the Vault and is each Deposit Address's delegate.
    #[account(seeds = [VAULT_AUTHORITY_SEED], bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(
        init,
        payer = owner,
        seeds = [VAULT_SEED],
        bump,
        token::mint = usdc_mint,
        token::authority = vault_authority,
    )]
    pub vault: Account<'info, TokenAccount>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(token::mint = usdc_mint)]
    pub pay_wallet: Account<'info, TokenAccount>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ LuckoutError::NotOwner)]
    pub program: Program<'info, crate::program::Luckout>,
    #[account(constraint = program_data.upgrade_authority_address == Some(owner.key()) @ LuckoutError::NotOwner)]
    pub program_data: Account<'info, ProgramData>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Open<'info> {
    pub wallet: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = payer,
        space = 8 + Customer::INIT_SPACE,
        seeds = [CUSTOMER_SEED, wallet.key().as_ref()],
        bump,
    )]
    pub customer: Account<'info, Customer>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub wallet: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, wallet.key().as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: the Vault's authority PDA.
    #[account(seeds = [VAULT_AUTHORITY_SEED], bump = config.vault_authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CustomerSetting<'info> {
    pub wallet: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, wallet.key().as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
}

#[derive(Accounts)]
pub struct Reclaim<'info> {
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, wallet.key().as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(
        mut,
        seeds = [CHECKOUT_SEED, wallet.key().as_ref(), &checkout.number.to_le_bytes()],
        bump = checkout.bump,
    )]
    pub checkout: Account<'info, Checkout>,
    /// CHECK: gets the Checkout's rent back when it closes.
    #[account(mut, address = checkout.payer)]
    pub checkout_payer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct DepositFor<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, customer.wallet.as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(
        mut,
        token::mint = config.usdc_mint,
        constraint = source.owner == customer.wallet @ LuckoutError::WrongTokenAccount,
        constraint = source.delegate.contains(&vault_authority.key()) @ LuckoutError::WrongTokenAccount,
    )]
    pub source: Account<'info, TokenAccount>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: the Vault's authority PDA, the delegate the customer approved.
    #[account(seeds = [VAULT_AUTHORITY_SEED], bump = config.vault_authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(round: u8)]
pub struct FinishDraw<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, checkout.customer.as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(
        mut,
        seeds = [CHECKOUT_SEED, checkout.customer.as_ref(), &checkout.number.to_le_bytes()],
        bump = checkout.bump,
    )]
    pub checkout: Account<'info, Checkout>,
    #[account(mut, seeds = [RANDOMNESS_SEED, checkout.key().as_ref(), &[round]], bump = randomness.bump)]
    pub randomness: Account<'info, Randomness>,
    /// CHECK: gets the Randomness account's rent back.
    #[account(mut, address = randomness.payer)]
    pub randomness_payer: UncheckedAccount<'info>,
    /// CHECK: gets the Checkout's rent back when it closes.
    #[account(mut, address = checkout.payer)]
    pub checkout_payer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(round: u8)]
pub struct RequestAgain<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [CHECKOUT_SEED, checkout.customer.as_ref(), &checkout.number.to_le_bytes()],
        bump = checkout.bump,
    )]
    pub checkout: Account<'info, Checkout>,
    /// The unanswered request being replaced.
    #[account(mut, seeds = [RANDOMNESS_SEED, checkout.key().as_ref(), &[round]], bump = old_randomness.bump)]
    pub old_randomness: Account<'info, Randomness>,
    /// CHECK: gets the old Randomness account's rent back.
    #[account(mut, address = old_randomness.payer)]
    pub old_payer: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Randomness::INIT_SPACE,
        seeds = [RANDOMNESS_SEED, checkout.key().as_ref(), &[checkout.rounds]],
        bump,
    )]
    pub randomness: Account<'info, Randomness>,
    /// CHECK: MagicBlock's VRF program.
    #[account(address = VRF_PROGRAM)]
    pub vrf: UncheckedAccount<'info>,
    /// CHECK: our identity PDA, which signs the request.
    #[account(seeds = [vrf::IDENTITY], bump)]
    pub program_identity: UncheckedAccount<'info>,
    /// CHECK: MagicBlock's queue; checked by their program, and read by `queued`.
    #[account(mut, address = VRF_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
    /// CHECK: the SlotHashes sysvar, which MagicBlock mixes into the input.
    #[account(address = SLOT_HASHES)]
    pub slot_hashes: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct StoreRandomness<'info> {
    #[account(address = VRF_IDENTITY @ LuckoutError::NotVrf)]
    pub vrf_identity: Signer<'info>,
    #[account(mut)]
    pub randomness: Account<'info, Randomness>,
}

#[derive(Accounts)]
#[instruction(number: u64, cards: Vec<CardOrder>)]
pub struct Admit<'info> {
    #[account(address = config.operator @ LuckoutError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, customer.wallet.as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(
        init,
        payer = payer,
        space = Checkout::space(cards.len().clamp(1, MAX_CART)),
        seeds = [CHECKOUT_SEED, customer.wallet.as_ref(), &number.to_le_bytes()],
        bump,
    )]
    pub checkout: Account<'info, Checkout>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(address = config.operator @ LuckoutError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, checkout.customer.as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(
        mut,
        seeds = [CHECKOUT_SEED, checkout.customer.as_ref(), &checkout.number.to_le_bytes()],
        bump = checkout.bump,
    )]
    pub checkout: Account<'info, Checkout>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: the Vault's authority PDA.
    #[account(seeds = [VAULT_AUTHORITY_SEED], bump = config.vault_authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = config.pay_wallet)]
    pub pay_wallet: Account<'info, TokenAccount>,
    /// CHECK: gets the Checkout's rent back when it closes.
    #[account(mut, address = checkout.payer)]
    pub checkout_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    // The rest only when a Lucky card is delivered: MagicBlock's accounts, and the Randomness account for the round.
    /// CHECK: MagicBlock's VRF program.
    #[account(address = VRF_PROGRAM)]
    pub vrf: Option<UncheckedAccount<'info>>,
    /// CHECK: our identity PDA, which signs the request.
    #[account(seeds = [vrf::IDENTITY], bump)]
    pub program_identity: Option<UncheckedAccount<'info>>,
    /// CHECK: MagicBlock's queue; checked by their program, and read by `queued`.
    #[account(mut, address = VRF_QUEUE)]
    pub oracle_queue: Option<UncheckedAccount<'info>>,
    /// CHECK: the SlotHashes sysvar, which MagicBlock mixes into the input.
    #[account(address = SLOT_HASHES)]
    pub slot_hashes: Option<UncheckedAccount<'info>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Randomness::INIT_SPACE,
        seeds = [RANDOMNESS_SEED, checkout.key().as_ref(), &[checkout.rounds]],
        bump,
    )]
    pub randomness: Option<Account<'info, Randomness>>,
    // The verifier's account and signature, and what it checked (ADR-0018): needed only while one is named and a card
    // is confirmed.
    #[account(seeds = [VERIFIER_SEED], bump = verifier.bump)]
    pub verifier: Option<Account<'info, Verifier>>,
    pub verifier_signer: Option<Signer<'info>>,
    /// CHECK: never read; its address is `settle_binding`.
    pub verifier_binding: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct Advance<'info> {
    #[account(address = config.operator @ LuckoutError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [CHECKOUT_SEED, checkout.customer.as_ref(), &checkout.number.to_le_bytes()],
        bump = checkout.bump,
    )]
    pub checkout: Account<'info, Checkout>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: the Vault's authority PDA.
    #[account(seeds = [VAULT_AUTHORITY_SEED], bump = config.vault_authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = config.pay_wallet)]
    pub pay_wallet: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    // The verifier's account and signature, and what it checked (ADR-0018): needed only while one is named.
    #[account(seeds = [VERIFIER_SEED], bump = verifier.bump)]
    pub verifier: Option<Account<'info, Verifier>>,
    pub verifier_signer: Option<Signer<'info>>,
    /// CHECK: never read; its address is `advance_binding`.
    pub verifier_binding: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct PayRefund<'info> {
    /// Owns `from`, or is its delegate.
    pub payer: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [CUSTOMER_SEED, checkout.customer.as_ref()], bump = customer.bump)]
    pub customer: Account<'info, Customer>,
    #[account(
        mut,
        seeds = [CHECKOUT_SEED, checkout.customer.as_ref(), &checkout.number.to_le_bytes()],
        bump = checkout.bump,
    )]
    pub checkout: Account<'info, Checkout>,
    /// Never the Vault: Anchor refuses an account passed twice as writable.
    #[account(mut, token::mint = config.usdc_mint)]
    pub from: Account<'info, TokenAccount>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: gets the Checkout's rent back when it closes.
    #[account(mut, address = checkout.payer)]
    pub checkout_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = owner @ LuckoutError::NotOwner)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct Pause<'info> {
    pub guardian: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        constraint = guardian.key() == config.guardian || guardian.key() == config.owner @ LuckoutError::NotGuardian
    )]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct SetVerifier<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = owner @ LuckoutError::NotOwner)]
    pub config: Account<'info, Config>,
    #[account(init_if_needed, payer = owner, space = 8 + Verifier::INIT_SPACE, seeds = [VERIFIER_SEED], bump)]
    pub verifier: Account<'info, Verifier>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPayWallet<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = owner @ LuckoutError::NotOwner)]
    pub config: Account<'info, Config>,
    #[account(token::mint = config.usdc_mint)]
    pub pay_wallet: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct AddGameVersion<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = owner @ LuckoutError::NotOwner,
        realloc = Config::space(config.versions.len() + 1),
        realloc::payer = owner,
        realloc::zero = false,
    )]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundReserve<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = owner @ LuckoutError::NotOwner)]
    pub config: Account<'info, Config>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub from: Account<'info, TokenAccount>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct OwnerPayout<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = owner @ LuckoutError::NotOwner)]
    pub config: Account<'info, Config>,
    #[account(mut, address = config.vault)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: the Vault's authority PDA.
    #[account(seeds = [VAULT_AUTHORITY_SEED], bump = config.vault_authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct AcceptOwner<'info> {
    pub new_owner: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct ReadConfig<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
}
