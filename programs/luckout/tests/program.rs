//! The program on LiteSVM, with MagicBlock's real VRF program, queue and oracle account copied from mainnet
//! (`../fixtures.sh`). The only thing faked is MagicBlock's oracle: the test holds a VRF key of its own, writes it into
//! the oracle's account, and answers requests with real proofs, which MagicBlock's program checks. It can't sign as the
//! oracle, so its answers alone are sent without signature checks.
//! Run `anchor build` first, so `target/deploy/luckout.so` is current.

use anchor_lang::{
    prelude::{Clock, Pubkey},
    solana_program::{
        instruction::{AccountMeta, Instruction},
        system_program,
    },
    AccountDeserialize, AccountSerialize, AnchorDeserialize, AnchorSerialize, Discriminator, InstructionData,
    ToAccountMetas,
};
use anchor_spl::token::TokenAccount;
use curve25519_dalek::{constants::RISTRETTO_BASEPOINT_POINT as G, ristretto::CompressedRistretto, scalar::Scalar};
use litesvm::LiteSVM;
use luckout::{error::LuckoutError, game::Quote, state::*, CardOrder, QuoteItem};
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_sha256_hasher::hashv;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

const USDC: u64 = 1_000_000;
const TOKEN: Pubkey = anchor_spl::token::ID;
const VRF: Pubkey = luckout::VRF_PROGRAM;
/// MagicBlock's oracle on mainnet, whose queue `luckout::VRF_QUEUE` is.
const ORACLE: Pubkey = anchor_lang::pubkey!("vrfkfM4uoisXZQPrFiS2brY4oMkU9EWjyvmvqaFd5AS");
const SLOT_HASHES: Pubkey = anchor_lang::pubkey!("SysvarS1otHashes111111111111111111111111111");
/// MagicBlock's errors: a request not in the queue, and a proof that doesn't check.
const REQUEST_NOT_FOUND: u32 = 1;
const INVALID_PROOF: u32 = 2;
const COMPUTE_BUDGET: Pubkey = anchor_lang::pubkey!("ComputeBudget111111111111111111111111111111");

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &luckout::ID).0
}

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    operator: Keypair,
    fee_payer: Keypair,
    mint: Pubkey,
    /// The Pay Wallet's USDC account, and the key that owns it.
    pay_wallet: Pubkey,
    pay_key: Keypair,
    owner_usdc: Pubkey,
    /// The test oracle's VRF key, in place of MagicBlock's.
    vrf_key: Scalar,
}

struct Shopper {
    kp: Keypair,
    usdc: Pubkey,
}

impl Shopper {
    fn wallet(&self) -> Pubkey {
        self.kp.pubkey()
    }
    fn account(&self) -> Pubkey {
        pda(&[CUSTOMER_SEED, self.wallet().as_ref()])
    }
    fn checkout(&self, number: u64) -> Pubkey {
        pda(&[CHECKOUT_SEED, self.wallet().as_ref(), &number.to_le_bytes()])
    }
}

type Sent = Result<litesvm::types::TransactionMetadata, litesvm::types::FailedTransactionMetadata>;

/// Anchor's custom errors start at 6000, in enum order.
fn assert_fails(res: Sent, e: LuckoutError) {
    assert_code(res, 6000 + e as u32)
}

/// Anchor's own errors: 2006 a wrong PDA, 2012 a wrong fixed address, 2040 a writable account passed twice.
fn assert_code(res: Sent, code: u32) {
    match res {
        Ok(_) => panic!("expected error {code}, but it went through"),
        Err(f) => assert!(
            format!("{:?}", f.err).contains(&format!("Custom({code})")),
            "expected {code}, got {:?}\n{}",
            f.err,
            f.meta.logs.join("\n")
        ),
    }
}

fn ok(res: Sent) -> litesvm::types::TransactionMetadata {
    res.unwrap_or_else(|f| panic!("{:?}\n{}", f.err, f.meta.logs.join("\n")))
}

fn mint_data(authority: &Pubkey) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[0..4].copy_from_slice(&1u32.to_le_bytes());
    d[4..36].copy_from_slice(authority.as_ref());
    d[44] = 6;
    d[45] = 1;
    d
}

fn token_data(mint: &Pubkey, owner: &Pubkey, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // Initialized
    d
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(luckout::ID, include_bytes!("../../target/deploy/luckout.so")).unwrap();
        svm.add_program(VRF, include_bytes!("fixtures/magicblock_vrf.so")).unwrap();
        let account = |json: &str| -> (Pubkey, Account) {
            let v: serde_json::Value = serde_json::from_str(json).unwrap();
            let a = &v["account"];
            let data = base64_decode(a["data"][0].as_str().unwrap());
            let owner = a["owner"].as_str().unwrap().parse().unwrap();
            let lamports = a["lamports"].as_u64().unwrap();
            (
                v["pubkey"].as_str().unwrap().parse().unwrap(),
                Account { lamports, data, owner, executable: false, rent_epoch: 0 },
            )
        };
        // The queue as on mainnet, emptied of whatever it held when copied.
        let (queue, mut q) = account(include_str!("fixtures/magicblock_queue.json"));
        assert_eq!((queue, q.owner), (luckout::VRF_QUEUE, VRF), "the program's queue is MagicBlock's oracle's");
        q.data[8..16].fill(0);
        svm.set_account(queue, q).unwrap();
        // The oracle's account, with the test's VRF key in place of MagicBlock's.
        let vrf_key = Scalar::from_bytes_mod_order(hashv(&[b"luckout test oracle"]).to_bytes());
        let (oracle_data, mut o) = account(include_str!("fixtures/magicblock_oracle.json"));
        assert_eq!(oracle_data, Pubkey::find_program_address(&[b"oracle", ORACLE.as_ref()], &VRF).0);
        o.data[8..40].copy_from_slice((vrf_key * G).compress().as_bytes());
        svm.set_account(oracle_data, o).unwrap();

        let (owner, operator, fee_payer) = (Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&owner.pubkey(), &operator.pubkey(), &fee_payer.pubkey(), &ORACLE] {
            svm.airdrop(k, 100_000_000_000).unwrap();
        }

        // LiteSVM deploys with no upgrade authority: make the owner the program's upgrade authority.
        let programdata = Pubkey::find_program_address(
            &[luckout::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        )
        .0;
        let mut pd = svm.get_account(&programdata).unwrap();
        pd.data[12] = 1;
        pd.data[13..45].copy_from_slice(owner.pubkey().as_ref());
        svm.set_account(programdata, pd).unwrap();

        let mint = Pubkey::new_unique();
        svm.set_account(
            mint,
            Account {
                lamports: 1_461_600,
                data: mint_data(&owner.pubkey()),
                owner: TOKEN,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
        let pay_key = Keypair::new();
        let mut env = Env {
            svm,
            owner,
            operator,
            fee_payer,
            mint,
            pay_wallet: Pubkey::default(),
            pay_key,
            owner_usdc: Pubkey::default(),
            vrf_key,
        };
        env.pay_wallet = env.token_account(&env.pay_key.pubkey(), 0);
        env.owner_usdc = env.token_account(&env.owner.pubkey(), 10_000 * USDC);

        let ix = Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::Initialize {
                owner: env.owner.pubkey(),
                config: pda(&[CONFIG_SEED]),
                vault_authority: pda(&[VAULT_AUTHORITY_SEED]),
                vault: pda(&[VAULT_SEED]),
                usdc_mint: mint,
                pay_wallet: env.pay_wallet,
                program: luckout::ID,
                program_data: programdata,
                token_program: TOKEN,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: luckout::instruction::Initialize { operator: env.operator.pubkey() }.data(),
        };
        let owner = env.owner.insecure_clone();
        ok(env.send(&[ix], &[&owner]));
        env
    }

    fn token_account(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let k = Pubkey::new_unique();
        self.svm
            .set_account(
                k,
                Account {
                    lamports: 2_039_280,
                    data: token_data(&self.mint, owner, amount),
                    owner: TOKEN,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
        k
    }

    fn tokens(&self, k: &Pubkey) -> u64 {
        TokenAccount::try_deserialize(&mut &self.svm.get_account(k).unwrap().data[..]).unwrap().amount
    }

    fn give(&mut self, k: &Pubkey, amount: u64) {
        let mut a = self.svm.get_account(k).unwrap();
        let now = u64::from_le_bytes(a.data[64..72].try_into().unwrap());
        a.data[64..72].copy_from_slice(&(now + amount).to_le_bytes());
        self.svm.set_account(*k, a).unwrap();
    }

    /// The fee payer pays every transaction, as on mainnet.
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Sent {
        let mut all: Vec<&Keypair> = vec![&self.fee_payer];
        all.extend(signers.iter().filter(|s| s.pubkey() != self.fee_payer.pubkey()));
        let msg = Message::new_with_blockhash(ixs, Some(&self.fee_payer.pubkey()), &self.svm.latest_blockhash());
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).unwrap();
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        res
    }

    fn config(&self) -> Config {
        self.read(&pda(&[CONFIG_SEED]))
    }

    fn read<T: AccountDeserialize>(&self, k: &Pubkey) -> T {
        T::try_deserialize(&mut &self.svm.get_account(k).unwrap().data[..]).unwrap()
    }

    fn customer(&self, s: &Shopper) -> Customer {
        self.read(&s.account())
    }

    fn warp(&mut self, seconds: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += seconds;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }

    fn fund_reserve(&mut self, amount: u64) {
        let ix = Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::FundReserve {
                owner: self.owner.pubkey(),
                config: pda(&[CONFIG_SEED]),
                from: self.owner_usdc,
                vault: pda(&[VAULT_SEED]),
                token_program: TOKEN,
            }
            .to_account_metas(None),
            data: luckout::instruction::FundReserve { amount }.data(),
        };
        let owner = self.owner.insecure_clone();
        ok(self.send(&[ix], &[&owner]));
    }

    /// A new customer: opens their account and approves the Vault's authority once, as the app does.
    fn shopper(&mut self, mode: Mode) -> Shopper {
        let kp = Keypair::new();
        let usdc = self.token_account(&kp.pubkey(), 0);
        let s = Shopper { kp, usdc };
        let approve = Instruction {
            program_id: TOKEN,
            accounts: vec![
                AccountMeta::new(s.usdc, false),
                AccountMeta::new_readonly(pda(&[VAULT_AUTHORITY_SEED]), false),
                AccountMeta::new_readonly(s.wallet(), true),
            ],
            data: [&[4u8][..], &u64::MAX.to_le_bytes()].concat(),
        };
        let kp = s.kp.insecure_clone();
        ok(self.send(&[approve, self.open_ix(&s, mode)], &[&kp]));
        s
    }

    fn open_ix(&self, s: &Shopper, mode: Mode) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::Open {
                wallet: s.wallet(),
                payer: self.fee_payer.pubkey(),
                config: pda(&[CONFIG_SEED]),
                customer: s.account(),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: luckout::instruction::Open { default_mode: mode }.data(),
        }
    }

    fn deposit_ix(&self, customer: Pubkey, source: Pubkey) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::DepositFor {
                config: pda(&[CONFIG_SEED]),
                customer,
                source,
                vault: pda(&[VAULT_SEED]),
                vault_authority: pda(&[VAULT_AUTHORITY_SEED]),
                token_program: TOKEN,
            }
            .to_account_metas(None),
            data: luckout::instruction::DepositFor {}.data(),
        }
    }

    /// Money arrives at the Deposit Address, and anyone moves it into the Balance.
    fn deposit(&mut self, s: &Shopper, amount: u64) {
        self.give(&s.usdc, amount);
        let ix = self.deposit_ix(s.account(), s.usdc);
        ok(self.send(&[ix], &[]));
    }

    fn admit_ix(&self, s: &Shopper, number: u64, cards: Vec<CardOrder>) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::Admit {
                operator: self.operator.pubkey(),
                payer: self.fee_payer.pubkey(),
                config: pda(&[CONFIG_SEED]),
                customer: s.account(),
                checkout: s.checkout(number),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: luckout::instruction::Admit { number, cards }.data(),
        }
    }

    fn admit(&mut self, s: &Shopper, number: u64, cards: Vec<CardOrder>) -> Sent {
        let ix = self.admit_ix(s, number, cards);
        let op = self.operator.insecure_clone();
        self.send(&[budget(), ix], &[&op])
    }

    fn settle_ix(&self, s: &Shopper, number: u64, delivered: Vec<u8>, failed: Vec<u8>, with_vrf: bool) -> Instruction {
        let checkout = s.checkout(number);
        let round = self.svm.get_account(&checkout).map(|_| self.read::<Checkout>(&checkout).rounds).unwrap_or(0);
        let vrf = |k: Pubkey| if with_vrf { Some(k) } else { None };
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::Settle {
                operator: self.operator.pubkey(),
                payer: self.fee_payer.pubkey(),
                config: pda(&[CONFIG_SEED]),
                customer: s.account(),
                checkout,
                vault: pda(&[VAULT_SEED]),
                vault_authority: pda(&[VAULT_AUTHORITY_SEED]),
                pay_wallet: self.pay_wallet,
                checkout_payer: self.fee_payer.pubkey(),
                token_program: TOKEN,
                system_program: system_program::ID,
                vrf: vrf(VRF),
                program_identity: vrf(pda(&[b"identity"])),
                oracle_queue: vrf(luckout::VRF_QUEUE),
                slot_hashes: vrf(SLOT_HASHES),
                randomness: vrf(randomness(&checkout, round)),
                verifier: None,
                verifier_signer: None,
                verifier_binding: None,
            }
            .to_account_metas(None),
            data: luckout::instruction::Settle { delivered, failed }.data(),
        }
    }

    /// Settles as the server does: with the randomness accounts when a Lucky card is delivered.
    fn settle(&mut self, s: &Shopper, number: u64, delivered: Vec<u8>, failed: Vec<u8>) -> Sent {
        let open = self.svm.get_account(&s.checkout(number)).filter(|a| !a.data.is_empty());
        let cards = open.map(|a| Checkout::try_deserialize(&mut &a.data[..]).unwrap().cards).unwrap_or_default();
        let lucky = delivered.iter().any(|&i| cards.get(i as usize).is_some_and(|c| matches!(c.mode, Mode::Lucky(_))));
        let ix = self.settle_ix(s, number, delivered, failed, lucky);
        let op = self.operator.insecure_clone();
        self.send(&[budget(), ix], &[&op])
    }

    fn randomness(&self, checkout: &Pubkey, round: u8) -> Option<Randomness> {
        self.svm
            .get_account(&randomness(checkout, round))
            .filter(|a| !a.data.is_empty())
            .map(|a| Randomness::try_deserialize(&mut &a.data[..]).unwrap())
    }

    /// MagicBlock's oracle answering the request for a Checkout's round, as theirs does: one `provide_randomness` to their
    /// program, with the proof for the input their queue holds, signed by the oracle (here, unchecked) and paid by it.
    /// `forge` sends another output with the same proof. Returns the transaction, and the VRF output it carried.
    fn answer_with(&mut self, checkout: &Pubkey, round: u8, forge: bool) -> (Sent, [u8; 32]) {
        let account = randomness(checkout, round);
        let queue = self.svm.get_account(&luckout::VRF_QUEUE).unwrap();
        let input = luckout::queued_in(&queue.data, &account).unwrap_or([0; 32]);
        let [mut output, base, hash, s] = prove(self.vrf_key, &input);
        if forge {
            output = (Scalar::from(2u8) * CompressedRistretto(output).decompress().unwrap()).compress().to_bytes();
        }
        let ix = Instruction {
            program_id: VRF,
            accounts: vec![
                AccountMeta::new(ORACLE, true),
                AccountMeta::new_readonly(luckout::VRF_IDENTITY, false),
                AccountMeta::new_readonly(Pubkey::find_program_address(&[b"oracle", ORACLE.as_ref()], &VRF).0, false),
                AccountMeta::new(luckout::VRF_QUEUE, false),
                AccountMeta::new_readonly(luckout::ID, false),
                AccountMeta::new(account, false),
            ],
            data: [&[4u8, 0, 0, 0, 0, 0, 0, 0][..], &input, &output, &base, &hash, &s].concat(),
        };
        // An answer comes in a later slot than its request.
        self.warp(0);
        let limit = Instruction {
            program_id: COMPUTE_BUDGET,
            accounts: vec![],
            data: [&[2u8][..], &300_000u32.to_le_bytes()].concat(),
        };
        (self.send_unchecked(&[limit, ix], ORACLE), output)
    }

    /// A transaction `payer` pays and every signer "signs" without its key: only the test oracle's answers, and a
    /// test that signs as MagicBlock's program would.
    fn send_unchecked(&mut self, ixs: &[Instruction], payer: Pubkey) -> Sent {
        let msg = Message::new_with_blockhash(ixs, Some(&payer), &self.svm.latest_blockhash());
        let tx = VersionedTransaction {
            signatures: vec![Default::default(); msg.header.num_required_signatures as usize],
            message: VersionedMessage::Legacy(msg),
        };
        self.svm = std::mem::take(&mut self.svm).with_sigverify(false);
        let res = self.svm.send_transaction(tx);
        self.svm = std::mem::take(&mut self.svm).with_sigverify(true);
        self.svm.expire_blockhash();
        res
    }

    fn answer(&mut self, checkout: &Pubkey, round: u8) -> litesvm::types::TransactionMetadata {
        ok(self.answer_with(checkout, round, false).0)
    }

    fn finish_ix(&self, s: &Shopper, number: u64, round: u8, account: Pubkey) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::FinishDraw {
                config: pda(&[CONFIG_SEED]),
                customer: s.account(),
                checkout: s.checkout(number),
                randomness: account,
                randomness_payer: self.fee_payer.pubkey(),
                checkout_payer: self.fee_payer.pubkey(),
                event_authority: pda(&[b"__event_authority"]),
                program: luckout::ID,
            }
            .to_account_metas(None),
            data: luckout::instruction::FinishDraw { round }.data(),
        }
    }

    fn finish(&mut self, s: &Shopper, number: u64, round: u8) -> Sent {
        let ix = self.finish_ix(s, number, round, randomness(&s.checkout(number), round));
        self.send(&[budget(), ix], &[])
    }

    /// Anyone may clear MagicBlock's queue of requests over 120 s old.
    fn purge(&mut self) -> Sent {
        let ix = Instruction {
            program_id: VRF,
            accounts: vec![AccountMeta::new(ORACLE, false), AccountMeta::new(luckout::VRF_QUEUE, false)],
            data: vec![9, 0, 0, 0, 0, 0, 0, 0, 0],
        };
        self.send(&[ix], &[])
    }

    fn request_again(&mut self, s: &Shopper, number: u64, round: u8) -> Sent {
        let checkout = s.checkout(number);
        let next = self.read::<Checkout>(&checkout).rounds;
        let ix = Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::RequestAgain {
                payer: self.fee_payer.pubkey(),
                checkout,
                old_randomness: randomness(&checkout, round),
                old_payer: self.fee_payer.pubkey(),
                randomness: randomness(&checkout, next),
                vrf: VRF,
                program_identity: pda(&[b"identity"]),
                oracle_queue: luckout::VRF_QUEUE,
                slot_hashes: SLOT_HASHES,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: luckout::instruction::RequestAgain { round }.data(),
        };
        self.send(&[budget(), ix], &[])
    }

    fn reclaim(&mut self, s: &Shopper, number: u64, card: u8) -> Sent {
        let ix = Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::Reclaim {
                wallet: s.wallet(),
                config: pda(&[CONFIG_SEED]),
                customer: s.account(),
                checkout: s.checkout(number),
                checkout_payer: self.fee_payer.pubkey(),
            }
            .to_account_metas(None),
            data: luckout::instruction::Reclaim { card }.data(),
        };
        let kp = s.kp.insecure_clone();
        self.send(&[ix], &[&kp])
    }

    fn advance_ix(&self, s: &Shopper, number: u64, amount: u64) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::Advance {
                operator: self.operator.pubkey(),
                config: pda(&[CONFIG_SEED]),
                checkout: s.checkout(number),
                vault: pda(&[VAULT_SEED]),
                vault_authority: pda(&[VAULT_AUTHORITY_SEED]),
                pay_wallet: self.pay_wallet,
                token_program: TOKEN,
                verifier: None,
                verifier_signer: None,
                verifier_binding: None,
            }
            .to_account_metas(None),
            data: luckout::instruction::Advance { amount }.data(),
        }
    }

    fn advance(&mut self, s: &Shopper, number: u64, amount: u64) -> Sent {
        let ix = self.advance_ix(s, number, amount);
        let op = self.operator.insecure_clone();
        self.send(&[ix], &[&op])
    }

    fn pay_refund_ix(&self, s: &Shopper, number: u64, payer: Pubkey, from: Pubkey, amount: u64) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::PayRefund {
                payer,
                config: pda(&[CONFIG_SEED]),
                customer: s.account(),
                checkout: s.checkout(number),
                from,
                vault: pda(&[VAULT_SEED]),
                checkout_payer: self.fee_payer.pubkey(),
                token_program: TOKEN,
            }
            .to_account_metas(None),
            data: luckout::instruction::PayRefund { amount }.data(),
        }
    }

    /// The Pay Wallet pays (part of) a pending refund, as the server does.
    fn pay_refund(&mut self, s: &Shopper, number: u64, amount: u64) -> Sent {
        let ix = self.pay_refund_ix(s, number, self.pay_key.pubkey(), self.pay_wallet, amount);
        let key = self.pay_key.insecure_clone();
        self.send(&[ix], &[&key])
    }

    fn checkout(&self, s: &Shopper, number: u64) -> Checkout {
        self.read(&s.checkout(number))
    }

    fn closed(&self, s: &Shopper, number: u64) -> bool {
        self.svm.get_account(&s.checkout(number)).map_or(true, |a| a.data.is_empty())
    }

    fn set_repay_cap(&mut self, daily: u64) {
        let owner = self.owner.insecure_clone();
        let ix = self.owner_ix(&owner.pubkey(), luckout::instruction::SetRepayCap { daily }.data());
        ok(self.send(&[ix], &[&owner]));
    }

    fn set_paused(&mut self, paused: bool) {
        let owner = self.owner.insecure_clone();
        let ix = self.owner_ix(&owner.pubkey(), luckout::instruction::SetPaused { paused }.data());
        ok(self.send(&[ix], &[&owner]));
    }

    fn owner_ix(&self, signer: &Pubkey, data: Vec<u8>) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::OwnerOnly { owner: *signer, config: pda(&[CONFIG_SEED]) }
                .to_account_metas(None),
            data,
        }
    }

    /// Every USDC in the Vault is someone's: Vault = Balances + open cards' money - outstanding advances + the reserve
    /// (free and locked) + Proceeds. Pending refunds are owed from outside it. Config's totals are its Checkouts'.
    fn assert_conserved(&self, shoppers: &[&Shopper]) {
        let c = self.config();
        let balances: u64 = shoppers.iter().map(|s| self.customer(s).balance).sum();
        let (open, advanced, refunds) = self.in_flight(shoppers);
        assert_eq!((c.advanced, c.refunds_pending), (advanced, refunds), "Config's totals are its Checkouts'");
        assert_eq!(
            self.tokens(&pda(&[VAULT_SEED])) + advanced,
            balances + open + c.free_reserve + c.locked_reserve + c.proceeds,
            "the Vault holds exactly what is owed"
        );
        for s in shoppers {
            for n in 0..self.customer(s).checkouts {
                if !self.closed(s, n) {
                    let co = self.checkout(s, n);
                    assert!(co.advanced <= co.pending_value(), "an advance is always its Pending cards' money");
                }
            }
        }
    }

    /// Open Checkouts' money still in the Vault before advances: Pending and Drawing cards' Maximum Prices, less the
    /// Reference Prices of Drawing cards already repaid or held as Proceeds. And their advances and pending refunds.
    fn in_flight(&self, shoppers: &[&Shopper]) -> (u64, u64, u64) {
        let (mut open, mut advanced, mut refunds) = (0, 0, 0);
        for s in shoppers {
            for n in 0..self.customer(s).checkouts {
                if self.closed(s, n) {
                    continue;
                }
                let co = self.checkout(s, n);
                advanced += co.advanced;
                refunds += co.refund_pending;
                for card in co.cards {
                    open += match card.status {
                        Status::Pending => card.max_price,
                        Status::Drawing => card.max_price - card.reference_price,
                        _ => 0,
                    };
                }
            }
        }
        (open, advanced, refunds)
    }
}

/// The Randomness account of a Checkout's round.
fn randomness(checkout: &Pubkey, round: u8) -> Pubkey {
    pda(&[RANDOMNESS_SEED, checkout.as_ref(), &[round]])
}

/// MagicBlock's VRF (solana-vrf's vrf/src/vrf.rs): the output for `input` under the key `sk`, and its proof (two
/// commitments and a response). Only the nonce is made differently, which the proof doesn't depend on.
fn prove(sk: Scalar, input: &[u8; 32]) -> [[u8; 32]; 4] {
    let sha = |parts: &[&[u8]]| hashv(parts).to_bytes();
    let h = (0u16..512)
        .find_map(|i| {
            CompressedRistretto(sha(&[b"VRF-Ephem-v2-HashToRistretto", &i.to_le_bytes(), input])).decompress()
        })
        .unwrap();
    let (output, pk) = ((sk * h).compress(), (sk * G).compress());
    let k = Scalar::from_bytes_mod_order(sha(&[b"test nonce", sk.as_bytes(), input]));
    let (base, hash) = ((k * G).compress(), (k * h).compress());
    let challenge =
        sha(&[b"VRF-Ephem-Challenge", output.as_bytes(), base.as_bytes(), hash.as_bytes(), pk.as_bytes(), input]);
    let c = Scalar::from_bytes_mod_order(sha(&[b"VRF-Ephem-HashToScalar", &challenge]));
    [output.to_bytes(), base.to_bytes(), hash.to_bytes(), (k + c * sk).to_bytes()]
}

fn budget() -> Instruction {
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data: [&[2u8][..], &1_400_000u32.to_le_bytes()].concat(),
    }
}

fn base64_decode(s: &str) -> Vec<u8> {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = vec![];
    let (mut buf, mut bits) = (0u32, 0);
    for c in s.bytes().filter(|&c| c != b'=') {
        buf = buf << 6 | T.iter().position(|&t| t == c).unwrap() as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    out
}

fn card(price: u64, mode: Mode) -> CardOrder {
    CardOrder { reference_price: price, mode: Some(mode), max_debit: u64::MAX, lucky_amount: None }
}

// ---------- deposits ----------

#[test]
fn a_deposit_moves_everything_approved_into_that_customers_balance() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 25 * USDC);
    assert_eq!(e.customer(&alice).balance, 25 * USDC);
    assert_eq!(e.tokens(&alice.usdc), 0);
    assert_eq!(e.tokens(&pda(&[VAULT_SEED])), 25 * USDC);
}

#[test]
fn a_deposit_goes_only_to_the_approving_customer() {
    let mut e = Env::new();
    let (alice, mallory) = (e.shopper(Mode::Normal), e.shopper(Mode::Normal));
    e.give(&alice.usdc, 10 * USDC);
    // Mallory names her own account with Alice's money: refused, the account isn't hers.
    let ix = e.deposit_ix(mallory.account(), alice.usdc);
    assert_fails(e.send(&[ix], &[]), LuckoutError::WrongTokenAccount);
    // An account that never approved the Vault can't be moved at all.
    let stranger = e.token_account(&mallory.wallet(), 10 * USDC);
    let ix = e.deposit_ix(mallory.account(), stranger);
    assert_fails(e.send(&[ix], &[]), LuckoutError::WrongTokenAccount);
    assert_eq!(e.customer(&mallory).balance, 0);
}

#[test]
fn deposits_start_at_1_usdc() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.give(&alice.usdc, 999_999);
    let ix = e.deposit_ix(alice.account(), alice.usdc);
    assert_fails(e.send(&[ix], &[]), LuckoutError::DepositTooSmall);
}

#[test]
fn withdrawals_go_where_the_customer_says_and_only_from_their_balance() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 10 * USDC);
    let to = e.token_account(&Pubkey::new_unique(), 0);
    let ix = |amount| Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::Withdraw {
            wallet: alice.wallet(),
            config: pda(&[CONFIG_SEED]),
            customer: alice.account(),
            vault: pda(&[VAULT_SEED]),
            vault_authority: pda(&[VAULT_AUTHORITY_SEED]),
            to,
            token_program: TOKEN,
        }
        .to_account_metas(None),
        data: luckout::instruction::Withdraw { amount }.data(),
    };
    let kp = alice.kp.insecure_clone();
    assert_fails(e.send(&[ix(11 * USDC)], &[&kp]), LuckoutError::InsufficientBalance);
    ok(e.send(&[ix(4 * USDC)], &[&kp]));
    assert_eq!((e.customer(&alice).balance, e.tokens(&to)), (6 * USDC, 4 * USDC));
}

// ---------- Checkouts ----------

#[test]
fn a_full_cart_is_admitted_card_by_card_settled_and_drawn() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Lucky(1));
    e.deposit(&alice, 500 * USDC);
    let limits = Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::CustomerSetting {
            wallet: alice.wallet(),
            config: pda(&[CONFIG_SEED]),
            customer: alice.account(),
        }
        .to_account_metas(None),
        data: luckout::instruction::SetLimits { per_purchase: u64::MAX, daily: u64::MAX }.data(),
    };
    let kp = alice.kp.insecure_clone();
    ok(e.send(&[limits], &[&kp]));

    // 15 cards, the Default Mode (Classic) on each but one Normal.
    let mut cards: Vec<CardOrder> = (0..15).map(|_| CardOrder { mode: None, ..card(6 * USDC, Mode::Normal) }).collect();
    cards[14].mode = Some(Mode::Normal);
    let admitted = ok(e.admit(&alice, 0, cards.clone()));
    let co: Checkout = e.read(&alice.checkout(0));
    assert_eq!(co.cards.len(), 15);
    assert_eq!(co.cards[0].max_price, 7_200_000);
    assert_eq!(co.cards[14].max_price, 6 * USDC);
    assert_eq!(e.customer(&alice).balance, 500 * USDC - 14 * 7_200_000 - 6 * USDC);
    // Each card's lock came from what the cards before it left.
    assert_eq!(e.config().locked_reserve, co.cards.iter().map(|c| c.locked).sum::<u64>());
    e.assert_conserved(&[&alice]);

    // Delivered 13, failed 2: the Pay Wallet gets the 13 Reference Prices, the 2 come back in full.
    let settled = ok(e.settle(&alice, 0, (0..13).collect(), vec![13, 14]));
    assert_eq!(e.tokens(&e.pay_wallet), 13 * 6 * USDC);
    let co: Checkout = e.read(&alice.checkout(0));
    assert!(co.cards[..13].iter().all(|c| c.status == Status::Drawing && c.round == 0));
    assert_eq!(co.rounds, 1);
    // One request to MagicBlock, its id kept in the round's Randomness account, which our fee payer paid for.
    let r = e.randomness(&alice.checkout(0), 0).expect("the round's Randomness account");
    assert_eq!((r.filled, r.payer), (false, e.fee_payer.pubkey()));
    assert_eq!(
        luckout::queued_in(&e.svm.get_account(&luckout::VRF_QUEUE).unwrap().data, &randomness(&alice.checkout(0), 0)),
        Some(r.input)
    );
    assert!(settled.logs.iter().any(|l| l == "Program log: Idx: 16"), "MagicBlock's program queued it");
    e.assert_conserved(&[&alice]);

    // Not answered yet: nothing to finish.
    assert_fails(e.finish(&alice, 0, 0), LuckoutError::RandomnessNotFilled);
    // MagicBlock's program checks the oracle's proof for that input, takes the request off its queue, and calls back.
    let fee_payer_before = e.svm.get_account(&e.fee_payer.pubkey()).unwrap().lamports;
    let (answered, output) = e.answer_with(&alice.checkout(0), 0, false);
    let answered = ok(answered);
    let value = e.randomness(&alice.checkout(0), 0).unwrap().value;
    assert_eq!(value, hashv(&[&output]).to_bytes(), "the stored value is sha256 of the VRF output");
    assert_eq!(
        luckout::queued_in(&e.svm.get_account(&luckout::VRF_QUEUE).unwrap().data, &randomness(&alice.checkout(0), 0)),
        None
    );
    let finished = ok(e.finish(&alice, 0, 0));
    assert!(e.closed(&alice, 0), "the Checkout closed");
    assert!(e.randomness(&alice.checkout(0), 0).is_none(), "and so did the Randomness account");
    let back = e.svm.get_account(&e.fee_payer.pubkey()).unwrap().lamports - fee_payer_before;
    assert!(back > 1_500_000, "the fee payer got both accounts' rent back: {back}");
    let c = e.config();
    assert_eq!((c.locked_reserve, c.lucky_settled), (0, 13));
    e.assert_conserved(&[&alice]);
    // Recompute every card's Draw from the stored value, the way the Draw Proof page does.
    let classic = &luckout::game::default_game_versions()[1].outcomes;
    let expected: u64 = (0..13u8)
        .map(|i| {
            let roll = luckout::game::roll_from_random(&luckout::game::card_random(&value, i));
            7_200_000
                - luckout::game::final_price(
                    6 * USDC,
                    6 * USDC,
                    7_200_000,
                    luckout::game::final_bps_for_roll(classic, roll),
                )
        })
        .sum();
    assert_eq!(e.customer(&alice).cashback_received, expected);

    // Finishing again can't re-run anything: the Checkout is gone.
    assert!(e.finish(&alice, 0, 0).is_err());

    println!(
        "15-card admit: {} bytes, {} CU; settle with MagicBlock's request: {} bytes, {} CU; MagicBlock's answer: {} CU of \
         its 300,000; finish 13 Draws: {} CU",
        tx_size(&e, &[budget(), e.admit_ix(&alice, 1, cards)]),
        admitted.compute_units_consumed,
        tx_size(&e, &[budget(), e.settle_ix(&alice, 0, (0..13).collect(), vec![13, 14], true)]),
        settled.compute_units_consumed,
        answered.compute_units_consumed,
        finished.compute_units_consumed
    );
    assert!(answered.compute_units_consumed < 200_000, "the answer fits the oracle's budget with room to spare");
}

fn tx_size(e: &Env, ixs: &[Instruction]) -> usize {
    let msg = Message::new_with_blockhash(ixs, Some(&e.fee_payer.pubkey()), &e.svm.latest_blockhash());
    let sigs = msg.header.num_required_signatures as usize;
    1 + sigs * 64 + VersionedMessage::Legacy(msg).serialize().len()
}

#[test]
fn a_checkout_number_is_used_once_even_after_its_account_closed() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    assert_fails(e.admit(&alice, 1, vec![card(5 * USDC, Mode::Normal)]), LuckoutError::WrongCheckoutNumber);
    ok(e.admit(&alice, 0, vec![card(5 * USDC, Mode::Normal)]));
    // A retry while it's open: its address is taken.
    assert!(e.admit(&alice, 0, vec![card(5 * USDC, Mode::Normal)]).is_err());
    ok(e.settle(&alice, 0, vec![0], vec![]));
    assert!(
        e.svm.get_account(&alice.checkout(0)).map_or(true, |a| a.data.is_empty()),
        "a Normal Checkout closes at settle"
    );
    // A retry after it closed: the address is free, but the number is spent.
    assert_fails(e.admit(&alice, 0, vec![card(5 * USDC, Mode::Normal)]), LuckoutError::WrongCheckoutNumber);
    assert_eq!(e.customer(&alice).balance, 45 * USDC);
}

#[test]
fn admission_checks_price_limits_balance_pause_and_the_operator() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 300 * USDC);
    let one = |m| vec![card(10 * USDC, m)];
    assert_fails(
        e.admit(&alice, 0, vec![CardOrder { max_debit: 11 * USDC, ..card(10 * USDC, Mode::Lucky(1)) }]),
        LuckoutError::PriceChanged,
    );
    assert_fails(e.admit(&alice, 0, vec![card(250 * USDC, Mode::Normal)]), LuckoutError::OverPerPurchaseLimit);
    assert_fails(
        e.admit(
            &alice,
            0,
            vec![card(100 * USDC, Mode::Normal), card(200 * USDC, Mode::Normal), card(100 * USDC, Mode::Normal)],
        ),
        LuckoutError::InsufficientBalance,
    );
    // Any Lucky card can be bought (0.5 USDC is the smallest card) until the owner sets a higher floor.
    assert_eq!(e.config().min_lucky_checkout, 500_000);
    let owner = e.owner.insecure_clone();
    let floor = |amount| e.owner_ix(&owner.pubkey(), luckout::instruction::SetMinLuckyCheckout { amount }.data());
    let (high, low) = (floor(2_500_000), floor(500_000));
    ok(e.send(&[high], &[&owner]));
    assert_fails(e.admit(&alice, 0, vec![card(USDC, Mode::Lucky(0))]), LuckoutError::LuckyCheckoutTooSmall);
    ok(e.send(&[low], &[&owner]));
    assert_fails(e.admit(&alice, 0, vec![card(499_999, Mode::Normal)]), LuckoutError::BelowMinimumPrice);

    // Only the operator admits.
    let mut ix = e.admit_ix(&alice, 0, one(Mode::Normal));
    let stranger = Keypair::new();
    ix.accounts[0].pubkey = stranger.pubkey();
    assert_fails(e.send(&[ix], &[&stranger]), LuckoutError::NotOperator);

    // Pause stops new Checkouts only.
    let owner = e.owner.insecure_clone();
    let pause = e.owner_ix(&owner.pubkey(), luckout::instruction::SetPaused { paused: true }.data());
    ok(e.send(&[pause], &[&owner]));
    assert_fails(e.admit(&alice, 0, one(Mode::Normal)), LuckoutError::Paused);
    let unpause = e.owner_ix(&owner.pubkey(), luckout::instruction::SetPaused { paused: false }.data());
    ok(e.send(&[unpause], &[&owner]));
    ok(e.admit(&alice, 0, one(Mode::Lucky(2))));
    // Nothing was debited by the refusals.
    assert_eq!(e.customer(&alice).balance, 300 * USDC - 15 * USDC);
}

#[test]
fn the_daily_limit_resets_the_next_day() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 2_000 * USDC);
    for n in 0..5 {
        ok(e.admit(&alice, n, vec![card(200 * USDC, Mode::Normal)]));
    }
    assert_fails(e.admit(&alice, 5, vec![card(USDC, Mode::Normal)]), LuckoutError::OverDailyLimit);
    e.warp(luckout::DAY);
    ok(e.admit(&alice, 5, vec![card(USDC, Mode::Normal)]));
}

#[test]
fn past_the_daily_repay_cap_prices_wait_as_proceeds() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 1_000 * USDC);
    let owner = e.owner.insecure_clone();
    let cap = e.owner_ix(&owner.pubkey(), luckout::instruction::SetRepayCap { daily: 15 * USDC }.data());
    ok(e.send(&[cap], &[&owner]));
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    ok(e.settle(&alice, 0, vec![0, 1], vec![]));
    assert_eq!((e.tokens(&e.pay_wallet), e.config().proceeds), (15 * USDC, 5 * USDC));
    e.warp(luckout::DAY);
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Normal)]));
    ok(e.settle(&alice, 1, vec![0], vec![]));
    assert_eq!(e.tokens(&e.pay_wallet), 25 * USDC);
    e.assert_conserved(&[&alice]);
}

#[test]
fn reclaim_opens_24_hours_after_admission() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(1)), card(5 * USDC, Mode::Normal)]));
    assert_fails(e.reclaim(&alice, 0, 0), LuckoutError::TooEarlyToReclaim);
    e.warp(luckout::RECLAIM_AFTER);
    ok(e.reclaim(&alice, 0, 0));
    assert_fails(e.reclaim(&alice, 0, 0), LuckoutError::NotPending);
    assert_eq!(e.config().locked_reserve, 0);
    ok(e.reclaim(&alice, 0, 1));
    assert_eq!(e.customer(&alice).balance, 50 * USDC);
    assert!(e.svm.get_account(&alice.checkout(0)).map_or(true, |a| a.data.is_empty()));
    // Someone else can't reclaim Alice's cards: the Checkout's address is derived from the signer.
    e.assert_conserved(&[&alice]);
}

// ---------- the Draw can't be re-rolled ----------

#[test]
fn only_magicblocks_program_answers_with_a_proof_that_checks_and_only_once() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(2))]));
    ok(e.settle(&alice, 0, vec![0], vec![]));
    let checkout = alice.checkout(0);

    // Anyone else calling back is refused: only MagicBlock's program can sign as our VRF identity.
    let stranger = Keypair::new();
    let store = |signer: Pubkey| Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::StoreRandomness { vrf_identity: signer, randomness: randomness(&checkout, 0) }
            .to_account_metas(None),
        data: luckout::instruction::StoreRandomness { randomness: [9; 32] }.data(),
    };
    assert_fails(e.send(&[store(stranger.pubkey())], &[&stranger]), LuckoutError::NotVrf);
    // A value that isn't the VRF's output for the request's input fails MagicBlock's proof check: nothing is stored.
    assert_code(e.answer_with(&checkout, 0, true).0, INVALID_PROOF);
    assert!(!e.randomness(&checkout, 0).unwrap().filled);
    // The real answer is stored, once: MagicBlock's program took the request off its queue, so it can't answer again.
    e.answer(&checkout, 0);
    let value = e.randomness(&checkout, 0).unwrap().value;
    assert_code(e.answer_with(&checkout, 0, false).0, REQUEST_NOT_FOUND);
    // And our program would refuse a second value anyway, even signed as MagicBlock's program signs.
    assert_fails(e.send_unchecked(&[store(luckout::VRF_IDENTITY)], ORACLE), LuckoutError::RandomnessFilled);
    assert_eq!(e.randomness(&checkout, 0).unwrap().value, value);
    // Another Checkout's or round's Randomness account doesn't finish this one's Draws.
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Lucky(2))]));
    ok(e.settle(&alice, 1, vec![0], vec![]));
    e.answer(&alice.checkout(1), 0);
    let ix = e.finish_ix(&alice, 0, 0, randomness(&alice.checkout(1), 0));
    assert_code(e.send(&[ix], &[]), 2006);
    ok(e.finish(&alice, 0, 0));
    ok(e.finish(&alice, 1, 0));
    e.assert_conserved(&[&alice]);
}

#[test]
fn an_answer_lands_whatever_changed_since_the_request() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    ok(e.admit(
        &alice,
        0,
        vec![card(10 * USDC, Mode::Lucky(1)), card(10 * USDC, Mode::Lucky(0)), card(10 * USDC, Mode::Normal)],
    ));
    ok(e.settle(&alice, 0, vec![0], vec![]));
    // Before MagicBlock answers: the program is paused, another card is delivered (a new round), one fails, a day goes
    // by, and the owner changes the operator and the Cashback Cap.
    e.set_paused(true);
    ok(e.settle(&alice, 0, vec![1], vec![2]));
    e.warp(luckout::DAY);
    let owner = e.owner.insecure_clone();
    let cap = e
        .owner_ix(&owner.pubkey(), luckout::instruction::SetCashbackCap { fixed: Some(USDC), reserve_bps: 100 }.data());
    let operator =
        e.owner_ix(&owner.pubkey(), luckout::instruction::SetOperator { operator: Pubkey::new_unique() }.data());
    ok(e.send(&[cap, operator], &[&owner]));
    // Both answers land, in either order, and both rounds finish.
    e.answer(&alice.checkout(0), 1);
    e.answer(&alice.checkout(0), 0);
    ok(e.finish(&alice, 0, 0));
    assert!(!e.closed(&alice, 0), "card 1 still draws");
    ok(e.finish(&alice, 0, 1));
    assert!(e.closed(&alice, 0));
    e.assert_conserved(&[&alice]);
}

#[test]
fn a_request_is_made_again_only_once_magicblock_can_no_longer_answer_it() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(1))]));
    ok(e.settle(&alice, 0, vec![0], vec![]));
    let checkout = alice.checkout(0);
    // While the request waits in MagicBlock's queue, it may still be answered: no new one.
    assert_fails(e.request_again(&alice, 0, 0), LuckoutError::StillQueued);
    // MagicBlock's program purges a request only once it is over 120 s old.
    e.warp(120);
    ok(e.purge());
    assert_fails(e.request_again(&alice, 0, 0), LuckoutError::StillQueued);
    e.warp(8);
    ok(e.purge());
    // Gone unanswered: nobody can answer it now, so the card moves to a new request, and the old account closes.
    let fee_payer_before = e.svm.get_account(&e.fee_payer.pubkey()).unwrap().lamports;
    ok(e.request_again(&alice, 0, 0));
    let co = e.checkout(&alice, 0);
    assert_eq!((co.rounds, co.cards[0].round), (2, 1));
    assert!(e.randomness(&checkout, 0).is_none());
    let spent = fee_payer_before - e.svm.get_account(&e.fee_payer.pubkey()).unwrap().lamports;
    assert!(
        spent < 600_000,
        "a new request costs MagicBlock's fee and the fee: the old account's rent paid for the new one ({spent})"
    );
    assert_code(e.answer_with(&checkout, 0, false).0, REQUEST_NOT_FOUND);
    // Once the new one is answered, it can't be replaced, only finished.
    e.answer(&checkout, 1);
    e.warp(300);
    ok(e.purge());
    assert_fails(e.request_again(&alice, 0, 1), LuckoutError::RandomnessFilled);
    ok(e.finish(&alice, 0, 1));
    e.assert_conserved(&[&alice]);
}

#[test]
fn a_slow_card_settled_later_draws_from_its_own_request() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Lucky(1));
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, (0..3).map(|_| CardOrder { mode: None, ..card(5 * USDC, Mode::Normal) }).collect()));
    ok(e.settle(&alice, 0, vec![0, 1], vec![]));
    ok(e.settle(&alice, 0, vec![2], vec![]));
    let co = e.checkout(&alice, 0);
    assert_eq!((co.rounds, co.cards[0].round, co.cards[1].round, co.cards[2].round), (2, 0, 0, 1));
    let checkout = alice.checkout(0);
    let (first, second) = (e.randomness(&checkout, 0).unwrap().input, e.randomness(&checkout, 1).unwrap().input);
    assert_ne!(first, second, "each request has its own input");
    // The later round can finish first.
    e.answer(&checkout, 1);
    ok(e.finish(&alice, 0, 1));
    let co = e.checkout(&alice, 0);
    assert_eq!((co.cards[1].status, co.cards[2].status), (Status::Drawing, Status::Delivered));
    e.answer(&checkout, 0);
    ok(e.finish(&alice, 0, 0));
    assert!(e.closed(&alice, 0));
    assert_eq!(e.config().lucky_settled, 3);
    e.assert_conserved(&[&alice]);
}

#[test]
fn a_settle_passes_the_randomness_accounts_exactly_when_a_lucky_card_is_delivered() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(0)), card(5 * USDC, Mode::Normal)]));
    let op = e.operator.insecure_clone();
    let ix = e.settle_ix(&alice, 0, vec![0], vec![], false);
    assert_fails(e.send(&[ix], &[&op]), LuckoutError::MissingRandomnessAccounts);
    // An account opened for no request would hold up the round's address.
    let ix = e.settle_ix(&alice, 0, vec![1], vec![], true);
    assert_fails(e.send(&[budget(), ix], &[&op]), LuckoutError::MissingRandomnessAccounts);
    assert_fails(e.settle(&alice, 0, vec![0, 0], vec![]), LuckoutError::DuplicateCard);
    assert_fails(e.settle(&alice, 0, vec![2], vec![]), LuckoutError::UnknownCard);
    // A wrong queue is refused before MagicBlock sees it.
    let mut ix = e.settle_ix(&alice, 0, vec![0], vec![], true);
    ix.accounts.iter_mut().find(|m| m.pubkey == luckout::VRF_QUEUE).unwrap().pubkey = Pubkey::new_unique();
    assert_code(e.send(&[budget(), ix], &[&op]), 2012);
    ok(e.settle(&alice, 0, vec![0, 1], vec![]));
}

/// A Checkout drawing from ORAO when the program was upgraded: a Drawing card in a round with no Randomness account.
#[test]
fn a_draw_left_from_orao_is_refused_not_misread() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(1))]));
    let mut co = e.checkout(&alice, 0);
    co.cards[0].status = Status::Drawing;
    co.rounds = 1;
    let mut a = e.svm.get_account(&alice.checkout(0)).unwrap();
    let mut data = vec![];
    co.try_serialize(&mut data).unwrap();
    a.data[..data.len()].copy_from_slice(&data);
    e.svm.set_account(alice.checkout(0), a).unwrap();
    // Anchor's AccountNotInitialized: there is no value to read and no request to replace.
    assert_code(e.finish(&alice, 0, 0), 3012);
    assert_code(e.request_again(&alice, 0, 0), 3012);
}

// ---------- advances (ADR-0016) ----------

#[test]
fn an_advance_is_the_operators_to_the_pay_wallet_and_never_more_than_the_pending_cards_prices() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(20 * USDC, Mode::Normal)]));
    assert_fails(e.advance(&alice, 0, 0), LuckoutError::BadAdvance);
    assert_fails(e.advance(&alice, 0, 30 * USDC + 1), LuckoutError::BadAdvance);

    let stranger = Keypair::new();
    let mut ix = e.advance_ix(&alice, 0, USDC);
    ix.accounts[0].pubkey = stranger.pubkey();
    assert_fails(e.send(&[ix], &[&stranger]), LuckoutError::NotOperator);
    let theirs = e.token_account(&stranger.pubkey(), 0);
    let mut ix = e.advance_ix(&alice, 0, USDC);
    ix.accounts[5].pubkey = theirs;
    let op = e.operator.insecure_clone();
    assert_code(e.send(&[ix], &[&op]), 2012);

    ok(e.advance(&alice, 0, 25 * USDC));
    assert_eq!(e.tokens(&e.pay_wallet), 25 * USDC);
    assert_fails(e.advance(&alice, 0, 5 * USDC + 1), LuckoutError::BadAdvance);
    ok(e.advance(&alice, 0, 5 * USDC));
    let co = e.checkout(&alice, 0);
    assert_eq!(
        (co.advanced, co.layout, e.config().advanced, e.config().repaid_today),
        (30 * USDC, LAYOUT, 30 * USDC, 30 * USDC)
    );
    e.assert_conserved(&[&alice]);

    // A delivered card takes its price from the advance, and the room shrinks with the Pending cards.
    ok(e.settle(&alice, 0, vec![1], vec![]));
    assert_eq!((e.tokens(&e.pay_wallet), e.checkout(&alice, 0).advanced), (30 * USDC, 10 * USDC), "nothing paid twice");
    assert_fails(e.advance(&alice, 0, 1), LuckoutError::BadAdvance);
    e.assert_conserved(&[&alice]);
}

#[test]
fn advances_share_the_daily_repay_cap_with_settle_and_are_refused_past_it() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    e.set_repay_cap(25 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 0, 15 * USDC));
    ok(e.settle(&alice, 1, vec![0], vec![]));
    assert_eq!(e.config().repaid_today, 25 * USDC);
    assert_fails(e.advance(&alice, 0, 1), LuckoutError::OverRepayCap);
    // Settle past the cap still goes through: what the advance didn't cover waits as Proceeds.
    ok(e.settle(&alice, 0, vec![0, 1], vec![]));
    assert_eq!(
        (e.tokens(&e.pay_wallet), e.config().proceeds, e.config().repaid_today),
        (25 * USDC, 5 * USDC, 25 * USDC)
    );
    e.assert_conserved(&[&alice]);
    // A new day, new room.
    ok(e.admit(&alice, 2, vec![card(10 * USDC, Mode::Normal)]));
    assert_fails(e.advance(&alice, 2, 10 * USDC), LuckoutError::OverRepayCap);
    e.warp(luckout::DAY);
    ok(e.advance(&alice, 2, 10 * USDC));
    assert_eq!(e.config().repaid_today, 10 * USDC);
    e.assert_conserved(&[&alice]);
}

#[test]
fn an_advance_is_refused_while_paused_and_settling_goes_on() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 0, 5 * USDC));
    e.set_paused(true);
    assert_fails(e.advance(&alice, 0, 5 * USDC), LuckoutError::Paused);
    ok(e.settle(&alice, 0, vec![0], vec![]));
    e.set_paused(false);
    ok(e.advance(&alice, 0, 5 * USDC));
    e.assert_conserved(&[&alice]);
}

#[test]
fn settle_takes_delivered_cards_prices_from_the_advance_first_and_repays_only_the_rest() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    // Fully advanced: settle pays the Pay Wallet nothing more, and the Checkout closes.
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 0, 20 * USDC));
    ok(e.settle(&alice, 0, vec![0, 1], vec![]));
    assert_eq!((e.tokens(&e.pay_wallet), e.config().repaid_today, e.config().advanced), (20 * USDC, 20 * USDC, 0));
    assert!(e.closed(&alice, 0));
    // Partly advanced: the rest is repaid as before.
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 1, 5 * USDC));
    ok(e.settle(&alice, 1, vec![0, 1], vec![]));
    assert_eq!((e.tokens(&e.pay_wallet), e.config().repaid_today), (40 * USDC, 40 * USDC));
    assert_eq!(e.customer(&alice).balance, 60 * USDC);
    e.assert_conserved(&[&alice]);
}

#[test]
fn a_failed_card_comes_back_from_the_vault_while_the_cards_still_pending_back_the_advance() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    ok(e.admit(&alice, 0, (0..3).map(|_| card(10 * USDC, Mode::Normal)).collect()));
    ok(e.advance(&alice, 0, 15 * USDC));
    // Delivered 0 takes 10 of the advance; the 5 left is card 2's, still Pending: card 1 comes back in full.
    ok(e.settle(&alice, 0, vec![0], vec![1]));
    let co = e.checkout(&alice, 0);
    assert_eq!((co.advanced, co.refund_pending), (5 * USDC, 0));
    assert_eq!(e.customer(&alice).balance, 80 * USDC);
    e.assert_conserved(&[&alice]);
}

#[test]
fn advanced_money_of_failed_cards_is_owed_as_a_pending_refund_and_paid_in_part_or_in_full() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    // Normal, Lucky (Classic: 12 debited), Normal; the whole invoice advanced.
    ok(e.admit(
        &alice,
        0,
        vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Lucky(1)), card(10 * USDC, Mode::Normal)],
    ));
    assert!(e.config().locked_reserve > 0);
    ok(e.advance(&alice, 0, 30 * USDC));
    e.assert_conserved(&[&alice]);
    // Delivered 0 takes 10 of the advance, card 2 still backs 10, and card 1's 10 has left the Vault: of its 12, 2 come
    // back now and 10 are owed. Its lock goes back to the reserve as before.
    let settled = ok(e.settle(&alice, 0, vec![0], vec![1]));
    let co = e.checkout(&alice, 0);
    assert_eq!((co.advanced, co.refund_pending, e.config().refunds_pending), (10 * USDC, 10 * USDC, 10 * USDC));
    assert_eq!((e.customer(&alice).balance, e.config().locked_reserve), (100 * USDC - 32 * USDC + 2 * USDC, 0));
    assert!(settled.logs.iter().any(|l| l.starts_with("Program data: ")), "the Settled event records it");
    e.assert_conserved(&[&alice]);

    assert_fails(e.pay_refund(&alice, 0, 0), LuckoutError::BadRefund);
    assert_fails(e.pay_refund(&alice, 0, 10 * USDC + 1), LuckoutError::BadRefund);
    ok(e.pay_refund(&alice, 0, 4 * USDC));
    assert_eq!((e.checkout(&alice, 0).refund_pending, e.customer(&alice).balance), (6 * USDC, 74 * USDC));
    e.assert_conserved(&[&alice]);
    ok(e.pay_refund(&alice, 0, 6 * USDC));
    assert_eq!((e.config().refunds_pending, e.customer(&alice).balance), (0, 80 * USDC));
    assert_eq!(e.tokens(&e.pay_wallet), 20 * USDC, "the Pay Wallet paid it back");
    assert!(!e.closed(&alice, 0), "card 2 is still on its way");
    e.assert_conserved(&[&alice]);

    // The last card fails too: its 10 were advanced, so all 10 are owed, and the Checkout stays open until paid.
    ok(e.settle(&alice, 0, vec![], vec![2]));
    assert_eq!((e.checkout(&alice, 0).refund_pending, e.customer(&alice).balance), (10 * USDC, 80 * USDC));
    assert!(!e.closed(&alice, 0));
    e.assert_conserved(&[&alice]);
    ok(e.pay_refund(&alice, 0, 10 * USDC));
    assert!(e.closed(&alice, 0), "closes once nothing is owed");
    assert_eq!(e.customer(&alice).balance, 90 * USDC, "paid 10 for the one delivered card");
    e.assert_conserved(&[&alice]);
}

#[test]
fn reclaiming_an_advanced_card_owes_its_advanced_part_until_it_is_paid() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(1)), card(10 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 0, 15 * USDC));
    e.warp(luckout::RECLAIM_AFTER);
    // Card 1 still backs 10 of the 15: of card 0's 12, 7 come back now and 5 are owed.
    ok(e.reclaim(&alice, 0, 0));
    let co = e.checkout(&alice, 0);
    assert_eq!((co.advanced, co.refund_pending), (10 * USDC, 5 * USDC));
    assert_eq!((e.customer(&alice).balance, e.config().locked_reserve), (50 * USDC - 22 * USDC + 7 * USDC, 0));
    e.assert_conserved(&[&alice]);
    // Card 1's 10 were all advanced.
    ok(e.reclaim(&alice, 0, 1));
    assert_eq!((e.checkout(&alice, 0).advanced, e.checkout(&alice, 0).refund_pending), (0, 15 * USDC));
    assert_eq!(e.customer(&alice).balance, 35 * USDC);
    assert!(!e.closed(&alice, 0), "open while a refund is owed");
    e.assert_conserved(&[&alice]);
    ok(e.pay_refund(&alice, 0, 15 * USDC));
    assert_eq!(e.customer(&alice).balance, 50 * USDC, "the full amount, in the end");
    assert!(e.closed(&alice, 0));
    e.assert_conserved(&[&alice]);
}

#[test]
fn lucky_cards_with_an_advance_still_lock_and_draw_as_before() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(2)), card(10 * USDC, Mode::Lucky(0))]));
    ok(e.advance(&alice, 0, 20 * USDC));
    ok(e.settle(&alice, 0, vec![0, 1], vec![]));
    assert_eq!((e.tokens(&e.pay_wallet), e.checkout(&alice, 0).advanced), (20 * USDC, 0));
    e.assert_conserved(&[&alice]);
    e.answer(&alice.checkout(0), 0);
    ok(e.finish(&alice, 0, 0));
    assert!(e.closed(&alice, 0));
    assert_eq!(e.config().locked_reserve, 0);
    e.assert_conserved(&[&alice]);
}

#[test]
fn a_pending_refund_is_paid_only_into_its_own_customers_balance_from_real_money() {
    let mut e = Env::new();
    let (alice, bob) = (e.shopper(Mode::Normal), e.shopper(Mode::Normal));
    e.deposit(&alice, 50 * USDC);
    e.deposit(&bob, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal)]));
    ok(e.admit(&bob, 0, vec![card(10 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 0, 10 * USDC));
    ok(e.settle(&alice, 0, vec![], vec![0]));
    assert_eq!(e.checkout(&alice, 0).refund_pending, 10 * USDC);

    let (owner, pay) = (e.owner.insecure_clone(), e.pay_key.insecure_clone());
    // Not from the Vault, which would pay it with everyone else's money: Anchor refuses the Vault twice.
    let ix = e.pay_refund_ix(&alice, 0, pay.pubkey(), pda(&[VAULT_SEED]), USDC);
    assert_code(e.send(&[ix], &[&pay]), 2040);
    // Only from an account its signer may spend.
    let ix = e.pay_refund_ix(&alice, 0, pay.pubkey(), e.owner_usdc, USDC);
    assert!(e.send(&[ix], &[&pay]).is_err());
    // Into the Checkout's own customer only, and its rent back to its own payer.
    let mut ix = e.pay_refund_ix(&alice, 0, pay.pubkey(), e.pay_wallet, USDC);
    ix.accounts[2].pubkey = bob.account();
    assert_code(e.send(&[ix], &[&pay]), 2006);
    let mut ix = e.pay_refund_ix(&alice, 0, pay.pubkey(), e.pay_wallet, USDC);
    ix.accounts[6].pubkey = Pubkey::new_unique();
    assert_code(e.send(&[ix], &[&pay]), 2012);
    // Bob has nothing pending.
    assert_fails(e.pay_refund(&bob, 0, USDC), LuckoutError::BadRefund);
    // The owner may pay it too, from their own USDC.
    let ix = e.pay_refund_ix(&alice, 0, owner.pubkey(), e.owner_usdc, 10 * USDC);
    ok(e.send(&[ix], &[&owner]));
    assert_eq!((e.customer(&alice).balance, e.customer(&bob).balance), (50 * USDC, 40 * USDC));
    assert!(e.closed(&alice, 0));
    e.assert_conserved(&[&alice, &bob]);
}

/// Config and Checkout as layout 1 wrote them: spare bytes where layout 2 keeps advances and pending refunds.
#[derive(AnchorSerialize)]
struct ConfigV1 {
    layout: u8,
    bump: u8,
    vault_authority_bump: u8,
    owner: Pubkey,
    pending_owner: Option<Pubkey>,
    operator: Pubkey,
    usdc_mint: Pubkey,
    vault: Pubkey,
    pay_wallet: Pubkey,
    paused: bool,
    cashback_cap: CashbackCap,
    min_lucky_checkout: u64,
    free_reserve: u64,
    locked_reserve: u64,
    proceeds: u64,
    repay_daily_cap: u64,
    repay_day: i64,
    repaid_today: u64,
    lucky_settled: u64,
    lucky_amount_total: u64,
    lucky_paid_total: u64,
    guardian: Pubkey,
    spare: [u8; 32],
    versions: Vec<GameVersion>,
}

#[derive(AnchorSerialize)]
struct CheckoutV1 {
    layout: u8,
    bump: u8,
    customer: Pubkey,
    number: u64,
    payer: Pubkey,
    created_at: i64,
    rounds: u8,
    requested_at: i64,
    spare: [u8; 16],
    cards: Vec<Card>,
}

impl Env {
    /// Overwrites an account's data with `old` as layout 1 serialized it. Layout 2 serializes `new`, the same account,
    /// to just as many bytes: no account changes size.
    fn rewrite(&mut self, k: &Pubkey, discriminator: &[u8], old: impl AnchorSerialize, new: impl AnchorSerialize) {
        let mut a = self.svm.get_account(k).unwrap();
        let bytes = [discriminator, &borsh_bytes(old)].concat();
        assert_eq!(bytes.len(), 8 + borsh_bytes(new).len(), "layout 2 kept the account's size");
        a.data[..bytes.len()].copy_from_slice(&bytes);
        self.svm.set_account(*k, a).unwrap();
    }
}

fn borsh_bytes(value: impl AnchorSerialize) -> Vec<u8> {
    let mut out = vec![];
    value.serialize(&mut out).unwrap();
    out
}

#[test]
fn accounts_written_by_layout_1_load_and_work_and_an_advance_marks_its_checkout_layout_2() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    // The upgrade finds a Config, a Customer and an open Checkout that layout 1 wrote.
    let c = e.config();
    e.rewrite(
        &pda(&[CONFIG_SEED]),
        Config::DISCRIMINATOR,
        ConfigV1 {
            layout: 1,
            bump: c.bump,
            vault_authority_bump: c.vault_authority_bump,
            owner: c.owner,
            pending_owner: c.pending_owner,
            operator: c.operator,
            usdc_mint: c.usdc_mint,
            vault: c.vault,
            pay_wallet: c.pay_wallet,
            paused: c.paused,
            cashback_cap: c.cashback_cap,
            min_lucky_checkout: c.min_lucky_checkout,
            free_reserve: c.free_reserve,
            locked_reserve: c.locked_reserve,
            proceeds: c.proceeds,
            repay_daily_cap: c.repay_daily_cap,
            repay_day: c.repay_day,
            repaid_today: c.repaid_today,
            lucky_settled: c.lucky_settled,
            lucky_amount_total: c.lucky_amount_total,
            lucky_paid_total: c.lucky_paid_total,
            guardian: c.guardian,
            spare: [0; 32],
            versions: c.versions.clone(),
        },
        c,
    );
    let mut a = e.svm.get_account(&alice.account()).unwrap();
    a.data[8] = 1;
    e.svm.set_account(alice.account(), a).unwrap();
    let co = e.checkout(&alice, 0);
    e.rewrite(
        &alice.checkout(0),
        Checkout::DISCRIMINATOR,
        CheckoutV1 {
            layout: 1,
            bump: co.bump,
            customer: co.customer,
            number: co.number,
            payer: co.payer,
            created_at: co.created_at,
            rounds: co.rounds,
            requested_at: co.requested_at,
            spare: [0; 16],
            cards: co.cards.clone(),
        },
        co,
    );
    let (c, co) = (e.config(), e.checkout(&alice, 0));
    assert_eq!(
        (c.layout, c.advanced, c.refunds_pending, co.layout, co.advanced, co.refund_pending),
        (1, 0, 0, 1, 0, 0)
    );
    e.assert_conserved(&[&alice]);

    // Everything works on them: a deposit, a new Checkout, an advance (which marks the old Checkout layout 2, so a
    // rolled-back build refuses it rather than misread it), settling and a pending refund.
    e.deposit(&alice, 10 * USDC);
    ok(e.admit(&alice, 1, vec![card(5 * USDC, Mode::Normal)]));
    ok(e.advance(&alice, 0, 20 * USDC));
    // A Checkout that never advances, and a Customer opened now, stay as layout 1 wrote them.
    assert_eq!((e.checkout(&alice, 0).layout, e.checkout(&alice, 1).layout, e.config().layout), (2, 1, 1));
    let bob = e.shopper(Mode::Normal);
    assert_eq!(e.customer(&bob).layout, 1);
    ok(e.settle(&alice, 0, vec![0], vec![1]));
    ok(e.pay_refund(&alice, 0, 10 * USDC));
    ok(e.settle(&alice, 1, vec![0], vec![]));
    assert_eq!(e.customer(&alice).balance, 60 * USDC - 15 * USDC);
    e.assert_conserved(&[&alice]);
}

// ---------- the verifier (ADR-0018) ----------

impl Env {
    fn set_verifier_ix(&self, signer: &Pubkey, verifier: Option<Pubkey>) -> Instruction {
        Instruction {
            program_id: luckout::ID,
            accounts: luckout::accounts::SetVerifier {
                owner: *signer,
                config: pda(&[CONFIG_SEED]),
                verifier: pda(&[VERIFIER_SEED]),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: luckout::instruction::SetVerifier { verifier }.data(),
        }
    }

    fn set_verifier(&mut self, verifier: Option<Pubkey>) -> litesvm::types::TransactionMetadata {
        let owner = self.owner.insecure_clone();
        let ix = self.set_verifier_ix(&owner.pubkey(), verifier);
        ok(self.send(&[ix], &[&owner]))
    }

    fn verifier(&self) -> (bool, Pubkey) {
        (self.config().verifier_set, self.read::<Verifier>(&pda(&[VERIFIER_SEED])).key)
    }

    /// What the verifier checks a settle of `number` against, as it stands now.
    fn settled_as(&self, s: &Shopper, number: u64) -> Pubkey {
        settle_binding(&s.checkout(number), &self.checkout(s, number))
    }

    fn next_advance(&self) -> Pubkey {
        advance_binding(self.config().verified_advances)
    }
}

/// A settle or an advance with the verifier's account, `by`'s signature and `binding` in its last three places.
fn signed_by(mut ix: Instruction, by: &Pubkey, binding: Pubkey) -> Instruction {
    let n = ix.accounts.len();
    ix.accounts[n - 3] = AccountMeta::new_readonly(pda(&[VERIFIER_SEED]), false);
    ix.accounts[n - 2] = AccountMeta::new_readonly(*by, true);
    ix.accounts[n - 1] = AccountMeta::new_readonly(binding, false);
    ix
}

/// A settle or an advance as a server from before ADR-0018 sends it: without the verifier's three accounts at all.
fn as_before(mut ix: Instruction) -> Instruction {
    ix.accounts.truncate(ix.accounts.len() - 3);
    ix
}

#[test]
fn without_a_verifier_settle_and_advance_work_as_before_even_from_an_older_server() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    let op = e.operator.insecure_clone();
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)]));
    ok(e.send(&[as_before(e.advance_ix(&alice, 0, 5 * USDC))], &[&op]));
    ok(e.send(&[budget(), as_before(e.settle_ix(&alice, 0, vec![0], vec![1], false))], &[&op]));
    // A verifier named and removed again is none.
    let v = Keypair::new();
    e.set_verifier(Some(v.pubkey()));
    e.set_verifier(None);
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Normal)]));
    ok(e.send(&[as_before(e.advance_ix(&alice, 1, USDC))], &[&op]));
    ok(e.settle(&alice, 1, vec![0], vec![]));
    e.assert_conserved(&[&alice]);
}

#[test]
fn with_a_verifier_confirming_a_card_and_advancing_need_its_signature_and_failing_one_does_not() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    let (v, stranger, op) = (Keypair::new(), Keypair::new(), e.operator.insecure_clone());
    ok(e.admit(
        &alice,
        0,
        vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)],
    ));
    e.set_verifier(Some(v.pubkey()));
    assert_eq!(e.verifier(), (true, v.pubkey()));

    // An advance: refused without the verifier, and with any other key in its place.
    assert_fails(e.advance(&alice, 0, 5 * USDC), LuckoutError::NotVerified);
    assert_fails(e.send(&[as_before(e.advance_ix(&alice, 0, 5 * USDC))], &[&op]), LuckoutError::NotVerified);
    let theirs = signed_by(e.advance_ix(&alice, 0, 5 * USDC), &stranger.pubkey(), e.next_advance());
    assert_fails(e.send(&[theirs], &[&op, &stranger]), LuckoutError::NotVerified);
    let elsewhere = signed_by(e.advance_ix(&alice, 0, 5 * USDC), &v.pubkey(), Pubkey::new_unique());
    assert_fails(e.send(&[elsewhere], &[&op, &v]), LuckoutError::NotVerified);
    let ours = signed_by(e.advance_ix(&alice, 0, 5 * USDC), &v.pubkey(), e.next_advance());
    let mut alone = ours.clone();
    alone.accounts[0] = AccountMeta::new_readonly(v.pubkey(), true);
    assert_fails(e.send(&[alone], &[&v]), LuckoutError::NotOperator);
    ok(e.send(&[ours], &[&op, &v]));

    // Confirming a card: the same.
    assert_fails(e.settle(&alice, 0, vec![0], vec![]), LuckoutError::NotVerified);
    assert_fails(
        e.send(&[budget(), as_before(e.settle_ix(&alice, 0, vec![0], vec![1], false))], &[&op]),
        LuckoutError::NotVerified,
    );
    let theirs = signed_by(e.settle_ix(&alice, 0, vec![0], vec![], false), &stranger.pubkey(), e.settled_as(&alice, 0));
    assert_fails(e.send(&[budget(), theirs], &[&op, &stranger]), LuckoutError::NotVerified);
    let elsewhere = signed_by(e.settle_ix(&alice, 0, vec![0], vec![], false), &v.pubkey(), Pubkey::new_unique());
    assert_fails(e.send(&[budget(), elsewhere], &[&op, &v]), LuckoutError::NotVerified);
    ok(e.send(
        &[budget(), signed_by(e.settle_ix(&alice, 0, vec![0], vec![], false), &v.pubkey(), e.settled_as(&alice, 0))],
        &[&op, &v],
    ));
    assert_eq!(e.tokens(&e.pay_wallet), 10 * USDC, "the advance and the rest of the card's price");

    // Failing a card repays nothing, so it needs no verifier; nor does a Reclaim.
    ok(e.settle(&alice, 0, vec![], vec![1]));
    e.warp(luckout::RECLAIM_AFTER);
    ok(e.reclaim(&alice, 0, 2));
    assert!(e.closed(&alice, 0));

    // A Lucky card: the randomness accounts and the verifier's go together, and the Draw needs no verifier.
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Lucky(1))]));
    let lucky = signed_by(e.settle_ix(&alice, 1, vec![0], vec![], true), &v.pubkey(), e.settled_as(&alice, 1));
    ok(e.send(&[budget(), lucky], &[&op, &v]));
    e.answer(&alice.checkout(1), 0);
    ok(e.finish(&alice, 1, 0));
    e.assert_conserved(&[&alice]);
}

#[test]
fn a_verified_settle_or_advance_lands_only_on_the_state_the_verifier_checked_so_none_is_spent_twice() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 100 * USDC);
    let (v, op) = (Keypair::new(), e.operator.insecure_clone());
    ok(e.admit(
        &alice,
        0,
        vec![card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal), card(10 * USDC, Mode::Normal)],
    ));
    ok(e.admit(&alice, 1, vec![card(10 * USDC, Mode::Normal)]));
    e.set_verifier(Some(v.pubkey()));

    // Settles of two different cards, both checked against the Checkout with none delivered: only the first lands.
    let state = e.settled_as(&alice, 0);
    let (first, second) =
        (e.settle_ix(&alice, 0, vec![0], vec![], false), e.settle_ix(&alice, 0, vec![1], vec![], false));
    ok(e.send(&[budget(), signed_by(first, &v.pubkey(), state)], &[&op, &v]));
    assert_fails(
        e.send(&[budget(), signed_by(second.clone(), &v.pubkey(), state)], &[&op, &v]),
        LuckoutError::NotVerified,
    );
    ok(e.send(&[budget(), signed_by(second, &v.pubkey(), e.settled_as(&alice, 0))], &[&op, &v]));
    // An advance, or a refund paid, changes it too.
    let state = e.settled_as(&alice, 0);
    ok(e.send(&[signed_by(e.advance_ix(&alice, 0, USDC), &v.pubkey(), e.next_advance())], &[&op, &v]));
    let stale = signed_by(e.settle_ix(&alice, 0, vec![2], vec![], false), &v.pubkey(), state);
    assert_fails(e.send(&[budget(), stale], &[&op, &v]), LuckoutError::NotVerified);

    // Advances signed together, even for different Checkouts: only the first lands.
    let next = e.next_advance();
    ok(e.send(&[signed_by(e.advance_ix(&alice, 0, USDC), &v.pubkey(), next)], &[&op, &v]));
    assert_fails(
        e.send(&[signed_by(e.advance_ix(&alice, 1, USDC), &v.pubkey(), next)], &[&op, &v]),
        LuckoutError::NotVerified,
    );
    assert_eq!(e.config().verified_advances, 2);
    ok(e.send(&[signed_by(e.advance_ix(&alice, 1, USDC), &v.pubkey(), e.next_advance())], &[&op, &v]));
    // Without a verifier, advances aren't counted.
    e.set_verifier(None);
    ok(e.advance(&alice, 0, USDC));
    assert_eq!(e.config().verified_advances, 3);
    e.assert_conserved(&[&alice]);
}

#[test]
fn the_owner_alone_names_changes_or_removes_the_verifier_and_never_a_key_with_another_role() {
    let mut e = Env::new();
    let (owner, stranger) = (e.owner.insecure_clone(), Keypair::new());
    e.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    assert!(!e.config().verifier_set, "none until the owner names one");
    let theirs = e.set_verifier_ix(&stranger.pubkey(), Some(stranger.pubkey()));
    assert_fails(e.send(&[theirs], &[&stranger]), LuckoutError::NotOwner);
    for k in [owner.pubkey(), e.operator.pubkey(), Pubkey::default(), luckout::ID] {
        let ix = e.set_verifier_ix(&owner.pubkey(), Some(k));
        assert_fails(e.send(&[ix], &[&owner]), LuckoutError::BadRole);
    }
    let (v, w) = (Keypair::new(), Keypair::new());
    let named = e.set_verifier(Some(v.pubkey()));
    let event = named.logs.iter().find_map(|l| l.strip_prefix("Program data: ")).map(base64_decode).unwrap();
    assert_eq!(&event[..8], luckout::VerifierSet::DISCRIMINATOR);
    assert_eq!(luckout::VerifierSet::try_from_slice(&event[8..]).unwrap().verifier, Some(v.pubkey()));
    // Changing it keeps the account it has.
    e.set_verifier(Some(w.pubkey()));
    assert_eq!(e.verifier(), (true, w.pubkey()));
    let theirs = e.set_verifier_ix(&stranger.pubkey(), None);
    assert_fails(e.send(&[theirs], &[&stranger]), LuckoutError::NotOwner);
    e.set_verifier(None);
    assert_eq!(e.verifier(), (false, Pubkey::default()));
}

// ---------- owner ----------

#[test]
fn ownership_moves_only_when_the_new_owner_accepts() {
    let mut e = Env::new();
    let (owner, heir, stranger) = (e.owner.insecure_clone(), Keypair::new(), Keypair::new());
    let accept = |who: &Keypair| Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::AcceptOwner { new_owner: who.pubkey(), config: pda(&[CONFIG_SEED]) }
            .to_account_metas(None),
        data: luckout::instruction::AcceptOwner {}.data(),
    };
    let propose = |to| e.owner_ix(&owner.pubkey(), luckout::instruction::ProposeOwner { new_owner: to }.data());
    let (p_heir, p_op) = (propose(Some(heir.pubkey())), propose(Some(e.operator.pubkey())));
    assert_fails(e.send(&[p_op], &[&owner]), LuckoutError::BadRole);
    ok(e.send(&[p_heir], &[&owner]));
    assert_fails(e.send(&[accept(&stranger)], &[&stranger]), LuckoutError::NotProposedOwner);
    assert_eq!(e.config().owner, owner.pubkey());
    ok(e.send(&[accept(&heir)], &[&heir]));
    assert_eq!(e.config().owner, heir.pubkey());
    // The old owner can no longer pause.
    let pause = e.owner_ix(&owner.pubkey(), luckout::instruction::SetPaused { paused: true }.data());
    assert_fails(e.send(&[pause], &[&owner]), LuckoutError::NotOwner);
}

#[test]
fn the_guardian_can_only_pause() {
    let mut e = Env::new();
    let (owner, guardian, stranger) = (e.owner.insecure_clone(), Keypair::new(), Keypair::new());
    let pause = |who: &Keypair| Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::Pause { guardian: who.pubkey(), config: pda(&[CONFIG_SEED]) }
            .to_account_metas(None),
        data: luckout::instruction::Pause {}.data(),
    };
    let set = |to| e.owner_ix(&owner.pubkey(), luckout::instruction::SetGuardian { guardian: to }.data());
    let (appoint, remove) = (set(Some(guardian.pubkey())), set(None));
    assert_eq!(e.config().guardian, Pubkey::default(), "none until the owner appoints one");
    assert_fails(e.send(&[pause(&guardian)], &[&guardian]), LuckoutError::NotGuardian);
    let by_guardian =
        e.owner_ix(&guardian.pubkey(), luckout::instruction::SetGuardian { guardian: Some(guardian.pubkey()) }.data());
    assert_fails(e.send(&[by_guardian], &[&guardian]), LuckoutError::NotOwner);
    ok(e.send(&[appoint], &[&owner]));
    assert_fails(e.send(&[pause(&stranger)], &[&stranger]), LuckoutError::NotGuardian);
    ok(e.send(&[pause(&guardian)], &[&guardian]));
    assert!(e.config().paused);
    // Only the owner starts Checkouts again.
    let unpause = |who: &Keypair| e.owner_ix(&who.pubkey(), luckout::instruction::SetPaused { paused: false }.data());
    let (unpause_g, unpause_o) = (unpause(&guardian), unpause(&owner));
    assert_fails(e.send(&[unpause_g], &[&guardian]), LuckoutError::NotOwner);
    ok(e.send(&[unpause_o.clone()], &[&owner]));
    assert!(!e.config().paused);
    // The owner can pause the same way, and removing the guardian takes the power away.
    ok(e.send(&[pause(&owner)], &[&owner]));
    ok(e.send(&[unpause_o], &[&owner]));
    ok(e.send(&[remove], &[&owner]));
    assert_fails(e.send(&[pause(&guardian)], &[&guardian]), LuckoutError::NotGuardian);
}

#[test]
fn only_the_owner_moves_the_reserve_and_never_the_locked_part() {
    let mut e = Env::new();
    e.fund_reserve(100 * USDC);
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 50 * USDC);
    ok(e.admit(&alice, 0, vec![card(10 * USDC, Mode::Lucky(2))]));
    let locked = e.config().locked_reserve;
    let ix = |signer: Pubkey, to: Pubkey, amount| Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::OwnerPayout {
            owner: signer,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_authority: pda(&[VAULT_AUTHORITY_SEED]),
            to,
            token_program: TOKEN,
        }
        .to_account_metas(None),
        data: luckout::instruction::WithdrawReserve { amount }.data(),
    };
    let (owner, stranger) = (e.owner.insecure_clone(), Keypair::new());
    let theirs = e.token_account(&stranger.pubkey(), 0);
    assert_fails(e.send(&[ix(stranger.pubkey(), theirs, USDC)], &[&stranger]), LuckoutError::NotOwner);
    assert_fails(e.send(&[ix(owner.pubkey(), theirs, USDC)], &[&owner]), LuckoutError::WrongTokenAccount);
    assert_fails(
        e.send(&[ix(owner.pubkey(), e.owner_usdc, 100 * USDC - locked + 1)], &[&owner]),
        LuckoutError::ExceedsFreeReserve,
    );
    ok(e.send(&[ix(owner.pubkey(), e.owner_usdc, 100 * USDC - locked)], &[&owner]));
    e.assert_conserved(&[&alice]);
}

// ---------- upgrades ----------

#[test]
fn an_account_written_by_a_newer_build_is_refused() {
    let mut e = Env::new();
    let alice = e.shopper(Mode::Normal);
    e.deposit(&alice, 5 * USDC);
    let mut a = e.svm.get_account(&alice.account()).unwrap();
    a.data[8] = LAYOUT + 1;
    e.svm.set_account(alice.account(), a).unwrap();
    e.give(&alice.usdc, 5 * USDC);
    let ix = e.deposit_ix(alice.account(), alice.usdc);
    assert_fails(e.send(&[ix], &[]), LuckoutError::NewerLayout);
}

// ---------- quotes ----------

#[test]
fn quote_many_prices_a_full_cart_as_admit_would() {
    let mut e = Env::new();
    e.fund_reserve(1_000 * USDC);
    let items: Vec<QuoteItem> = (0..15)
        .map(|i| QuoteItem {
            reference_price: (i + 1) * 10 * USDC,
            mode: Mode::Lucky((i % 3) as u32),
            lucky_amount: None,
        })
        .collect();
    let ix = Instruction {
        program_id: luckout::ID,
        accounts: luckout::accounts::ReadConfig { config: pda(&[CONFIG_SEED]) }.to_account_metas(None),
        data: luckout::instruction::QuoteMany { items }.data(),
    };
    let res = ok(e.send(&[ix], &[]));
    let quotes: Vec<Quote> = Vec::<Quote>::deserialize(&mut &res.return_data.data[..]).unwrap();
    assert_eq!(quotes.len(), 15);
    assert!(quotes.iter().all(|q| q.lucky_amount > 0));
    println!("quote_many for 15 cards returns {} of 1,024 bytes", res.return_data.data.len());
}
