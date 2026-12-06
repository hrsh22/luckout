import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token"
import {
  AccountRole,
  address,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase64Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  type Instruction,
  partiallySignTransaction
} from "@solana/kit"
import { Effect, Layer, ManagedRuntime } from "effect"
import assert from "node:assert/strict"
import { test } from "node:test"
// The server's own builders, over the real program on LiteSVM: what the wallet signs must be what the server builds.
import { Alerts } from "../../server/src/Alerts.ts"
import { DbMemory } from "../../server/src/Db.ts"
import { Deposits, Watchlist } from "../../server/src/Deposits.ts"
import { Solana } from "../../server/src/Solana.ts"
import { JUPITER_PROGRAM, Swap, swapInstructions } from "../../server/src/Swap.ts"
import { solanaLayer, solanaWorld } from "../../server/src/testing.ts"
import { type CustomerAction, customerTxProblem, MAX_ACCOUNT_CHARGE } from "./customer-tx.ts"
import { decodeMessage, PROGRAM_ID, u64 } from "./owner-tx.ts"

const ORE = "oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp"
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
const MAX = 2n ** 64n - 1n

const setup = () => {
  const world = solanaWorld()
  assert.equal(world.program.id.toBase58(), PROGRAM_ID, "the server's test program is the one this site is built for")
  const alerts = Layer.succeed(Alerts, Alerts.of({ admin: () => Effect.void, customer: () => Effect.succeed(true) }))
  // SOL at $150, as in Deposits.test.ts: what opening a USDC account costs a withdrawal.
  const swap = Layer.succeed(
    Swap,
    Swap.of({
      tokens: Effect.succeed([]),
      transaction: () => Effect.die("not expected"),
      held: () => Effect.succeed([]),
      solPrice: Effect.succeed(150)
    })
  )
  // No deposit webhook here: the sweep's webhook list doesn't touch what a customer signs.
  const watchlist = Layer.succeed(Watchlist, Watchlist.of({ add: () => Effect.void }))
  const runtime = ManagedRuntime.make(
    Deposits.layer.pipe(Layer.provideMerge(Layer.mergeAll(solanaLayer(world), DbMemory, alerts, swap, watchlist)))
  )
  /** A prepared transaction's base64, from the server's Deposits or Solana. */
  const build = (
    f: (
      d: Deposits["Service"],
      s: Solana["Service"]
    ) => Effect.Effect<{ readonly transaction: string }, { readonly message: string }>
  ) =>
    runtime.runPromise(Effect.flatMap(Effect.all([Deposits, Solana]), ([d, s]) => f(d, s))).then((p) => p.transaction)
  const fee = (wallet: string, to: string) =>
    runtime.runPromise(Effect.flatMap(Deposits, (d) => d.withdrawalFee(wallet, to)))
  /** A new customer who made the one-time approval: signed by their wallet, landed by the server. */
  const approved = async () => {
    const wallet = await generateKeyPairSigner()
    const prepared = await runtime.runPromise(Effect.flatMap(Deposits, (d) => d.approval(wallet.address, "normal")))
    const signed = await partiallySignTransaction(
      [wallet.keyPair],
      getTransactionDecoder().decode(getBase64Encoder().encode(prepared.transaction))
    )
    await runtime.runPromise(
      Effect.flatMap(
        Solana,
        (s) =>
          s.cosign(getBase64Decoder().decode(getTransactionEncoder().encode(signed)), prepared.token, wallet.address)
      )
    )
    return wallet.address
  }

  const program = world.program
  // web3.js's PublicKey and TransactionInstruction, which the server's builders take, without the web depending on it.
  type Ix = ReturnType<typeof program.instruction>
  const Key = program.id.constructor as new(s: string) => typeof program.id
  const TxIx = program.instruction("deposit_for", {
    config: program.config,
    customer: program.config,
    source: program.config,
    vault: program.vault,
    vault_authority: program.vaultAuthority
  })
    .constructor as new(o: { programId: typeof program.id; keys: Ix["keys"]; data: Buffer }) => Ix
  const meta = (k: string, isSigner: boolean, isWritable: boolean) => ({ pubkey: new Key(k), isSigner, isWritable })

  /** A swap as Swap.ts prepares it, with Jupiter's answer shaped like Swap.test.ts's: open the wallet's USDC account, then the swap. */
  const swapTx = (wallet: string, usdc: string, source: string, pool: string) =>
    build((_, s) => {
      const setup = new TxIx({
        programId: new Key("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
        keys: [
          meta(world.feePayer.publicKey.toBase58(), true, true),
          meta(usdc, false, true),
          meta(wallet, false, false),
          meta(world.mint.toBase58(), false, false),
          meta("11111111111111111111111111111111", false, false),
          meta(TOKEN, false, false)
        ],
        data: Buffer.from([1])
      })
      const jupiter = new TxIx({
        programId: new Key(JUPITER_PROGRAM),
        keys: [meta(wallet, true, false), meta(source, false, true), meta(usdc, false, true), meta(pool, false, true)],
        data: Buffer.from([7, 7, 7])
      })
      return s.prepare(
        swapInstructions(program, { setup: [setup], swap: jupiter }, new Key(wallet), new Key(usdc)),
        new Key(wallet),
        { units: 310_000, lookupTables: [] }
      )
    })
  return { world, program, Key, build, fee, approved, swapTx, done: () => runtime.dispose() }
}

const ata = async (owner: string, mint: string) =>
  (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]
const raw = (
  programAddress: string,
  accounts: ReadonlyArray<[string, AccountRole]>,
  data: ReadonlyArray<number>
): Instruction => ({
  programAddress: address(programAddress),
  accounts: accounts.map(([a, r]) => ({ address: address(a), role: r })),
  data: Uint8Array.from(data)
})
const wire = (m: Parameters<typeof compileTransaction>[0]) =>
  getBase64Decoder().decode(getTransactionEncoder().encode(compileTransaction(m)))
/** The server's transaction with its instructions changed, or its fee paid by someone else. */
const retouch = (
  base64: string,
  f: (ixs: ReadonlyArray<Instruction>) => ReadonlyArray<Instruction>,
  feePayer?: string
) => {
  const m = decompileTransactionMessage(decodeMessage(base64))
  return wire({
    ...m,
    instructions: f(m.instructions),
    ...(feePayer ? { feePayer: { address: address(feePayer) } } : {})
  })
}
const someone = async () => (await generateKeyPairSigner()).address

test("every transaction the server builds for a customer's tap passes, byte for byte", async () => {
  const { world, program, Key, build, fee, approved, swapTx, done } = setup()
  const mint = world.mint.toBase58()
  const fresh = await someone()
  const me = await approved()
  // Another customer: their USDC account is open, so a withdrawal there pays nothing to open it.
  const friend = await approved()
  // A program's address, off the curve: its USDC account isn't open yet.
  const vaultAuthority = program.vaultAuthority.toBase58()
  const charge = await fee(me, vaultAuthority)
  assert.ok(charge > 0 && charge <= MAX_ACCOUNT_CHARGE, `opening a USDC account costs ${charge}`)
  assert.equal(await fee(me, friend), 0)
  const [usdc, source, pool] = [await ata(me, mint), await ata(me, ORE), await someone()]
  const swap = await swapTx(me, usdc, source, pool)
  const v0 = decompileTransactionMessage(decodeMessage(swap))
  if (v0.version !== 0) throw new Error("a swap is v0")
  const wallet = new Key(me)

  const cases: ReadonlyArray<[string, string, CustomerAction, string]> = [
    [
      "the first approval",
      fresh,
      { _tag: "approve", mode: { lucky: 1 } },
      await build((d) => d.approval(fresh, { lucky: 1 }))
    ],
    ["approving again", me, { _tag: "approve", mode: "normal" }, await build((d) => d.approval(me, "normal"))],
    [
      "a withdrawal",
      me,
      { _tag: "withdraw", amount: 25_000_000, to: friend, fee: 0 },
      await build((d) => d.withdrawal(me, 25_000_000, friend, 0))
    ],
    ["a withdrawal that opens a program's USDC account", me, {
      _tag: "withdraw",
      amount: 25_000_000,
      to: vaultAuthority,
      fee: charge
    }, await build((d) => d.withdrawal(me, 25_000_000, vaultAuthority, charge))],
    [
      "limits",
      me,
      { _tag: "set_limits", perPurchase: "100000000", daily: String(MAX) },
      await build((d) => d.limits(me, 100_000_000n, MAX))
    ],
    [
      "a Lucky default",
      me,
      { _tag: "set_default_mode", mode: { lucky: 2 } },
      await build((d) => d.defaultMode(me, { lucky: 2 }))
    ],
    [
      "a Normal default",
      me,
      { _tag: "set_default_mode", mode: "normal" },
      await build((d) => d.defaultMode(me, "normal"))
    ],
    // Deposits.reclaim's instruction, for a checkout read from the database and the chain.
    [
      "a reclaim",
      me,
      { _tag: "reclaim" },
      await build((_, s) =>
        s.prepare([
          program.instruction(
            "reclaim",
            {
              wallet,
              config: program.config,
              customer: program.customer(wallet),
              checkout: new Key(pool),
              checkout_payer: world.feePayer.publicKey
            },
            { card: 3 }
          )
        ], wallet)
      )
    ],
    ["a swap", me, { _tag: "swap", mint: ORE }, swap],
    // Jupiter's lookup tables hold its pools' accounts, never the wallet's.
    [
      "a swap whose pool is in a lookup table",
      me,
      { _tag: "swap", mint: ORE },
      wire(compressTransactionMessageUsingAddressLookupTables(v0, { [pool]: [address(pool)] }))
    ]
  ]
  for (const [what, signer, action, transaction] of cases) {
    assert.equal(await customerTxProblem(transaction, action, signer, mint), undefined, what)
  }
  await done()
})

test("a transaction that isn't exactly what the customer tapped is refused before their wallet signs it", async () => {
  const { world, program, Key, build, fee, approved, swapTx, done } = setup()
  const mint = world.mint.toBase58()
  const me = await approved()
  const friend = await approved()
  const other = await someone()
  const [usdc, otherUsdc] = [await ata(me, mint), await ata(other, mint)]
  const kit = (ix: ReturnType<typeof program.instruction>): Instruction => ({
    programAddress: address(ix.programId.toBase58()),
    accounts: ix.keys.map((k) => ({
      address: address(k.pubkey.toBase58()),
      role: k.isSigner ? AccountRole.READONLY_SIGNER : k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY
    })),
    data: new Uint8Array(ix.data)
  })
  const refuse = async (transaction: string, action: CustomerAction, match: RegExp, wallet = me) =>
    assert.match((await customerTxProblem(transaction, action, wallet, mint)) ?? "passed", match)

  // A settings tap that also takes the Balance, or the USDC waiting at the Deposit Address, or its approval.
  const limits = await build((d) => d.limits(me, 100_000_000n, MAX))
  const limitsTap = { _tag: "set_limits", perPurchase: "100000000", daily: String(MAX) } as const
  const takeBalance = kit(
    program.instruction(
      "withdraw",
      {
        wallet: new Key(me),
        config: program.config,
        customer: program.customer(new Key(me)),
        vault: program.vault,
        vault_authority: program.vaultAuthority,
        to: new Key(otherUsdc)
      },
      { amount: 750_000_000n }
    )
  )
  await refuse(retouch(limits, (ixs) => [...ixs, takeBalance]), limitsTap, /2 instructions for Luckout, not 1/)
  const mode = await build((d) => d.defaultMode(me, { lucky: 2 }))
  const modeTap = { _tag: "set_default_mode", mode: { lucky: 2 } } as const
  const delegate = raw(
    TOKEN,
    [[usdc, AccountRole.WRITABLE], [other, AccountRole.READONLY], [me, AccountRole.READONLY_SIGNER]],
    [4, ...u64(MAX)]
  )
  const transfer = raw(
    TOKEN,
    [[usdc, AccountRole.WRITABLE], [otherUsdc, AccountRole.WRITABLE], [me, AccountRole.READONLY_SIGNER]],
    [3, ...u64(40_000_000)]
  )
  await refuse(retouch(mode, (ixs) => [...ixs, delegate]), modeTap, /also calls Tokenkeg/)
  await refuse(retouch(mode, (ixs) => [...ixs, transfer]), modeTap, /also calls Tokenkeg/)
  await refuse(mode, { _tag: "set_default_mode", mode: "normal" }, /isn't the one you asked for/)
  await refuse(mode, limitsTap, /isn't the one you asked for/)
  // The program it's for, who pays its fee, and whose wallet it is.
  await refuse(
    retouch(
      limits,
      (ixs) => ixs.map((ix) => ix.programAddress === PROGRAM_ID ? { ...ix, programAddress: address(other) } : ix)
    ),
    limitsTap,
    new RegExp(`also calls ${other}`)
  )
  await refuse(retouch(limits, (ixs) => ixs, me), limitsTap, /your wallet pay its fee/)
  await refuse(await build((d) => d.limits(friend, 100_000_000n, MAX)), limitsTap, /for another wallet/)

  // A withdrawal elsewhere, or with a charge above the one shown, or above 1 USDC.
  const toFriend = await build((d) => d.withdrawal(me, 25_000_000, friend, 0))
  await refuse(toFriend, { _tag: "withdraw", amount: 25_000_000, to: other, fee: 0 }, /another address/)
  await refuse(toFriend, { _tag: "withdraw", amount: 20_000_000, to: friend, fee: 0 }, /isn't the one you asked for/)
  const charge = await fee(me, other)
  const charged = await build((d) => d.withdrawal(me, 25_000_000, other, charge))
  await refuse(
    charged,
    { _tag: "withdraw", amount: 25_000_000, to: other, fee: charge - 10_000 },
    /more than you were shown/
  )
  await refuse(charged, { _tag: "withdraw", amount: 25_000_000, to: other, fee: 0 }, /more than you were shown/)
  await refuse(charged, { _tag: "withdraw", amount: 25_000_000, to: friend, fee: charge }, /another address/)
  // Less than shown is fine, the rest arriving: SOL's price moved down a cent since, or the account opened meanwhile.
  assert.equal(
    await customerTxProblem(
      charged,
      { _tag: "withdraw", amount: 25_000_000, to: other, fee: charge + 10_000 },
      me,
      mint
    ),
    undefined
  )
  assert.equal(
    await customerTxProblem(toFriend, { _tag: "withdraw", amount: 25_000_000, to: friend, fee: charge }, me, mint),
    undefined
  )
  const big = retouch(charged, (ixs) =>
    ixs.map((ix) => {
      if (ix.programAddress !== PROGRAM_ID) return ix
      const amount = new DataView(ix.data!.buffer, ix.data!.byteOffset + 8).getBigUint64(0, true)
      return {
        ...ix,
        data: Uint8Array.from([
          ...ix.data!.subarray(0, 8),
          ...u64(amount === BigInt(charge) ? 1_500_000n : 23_500_000n)
        ])
      }
    }))
  await refuse(big, { _tag: "withdraw", amount: 25_000_000, to: other, fee: 1_500_000 }, /more than 1 USDC/)
  await refuse(big, { _tag: "withdraw", amount: 25_000_000, to: other, fee: charge }, /more than you were shown/)

  // An approval to anyone but the Vault's authority, or of another account, or opened on another mode.
  const approval = await build((d) => d.approval(other, "normal"))
  const approveTap = { _tag: "approve", mode: "normal" } as const
  const toOther = (ixs: ReadonlyArray<Instruction>) =>
    ixs.map((ix) =>
      ix.programAddress === TOKEN
        ? { ...ix, accounts: ix.accounts!.map((a, i) => i === 1 ? { ...a, address: address(me) } : a) }
        : ix
    )
  await refuse(retouch(approval, toOther), approveTap, /someone else your Deposit Address's delegate/, other)
  await refuse(retouch(approval, (ixs) => [...ixs, transfer]), approveTap, /also calls Tokenkeg/, other)
  await refuse(approval, { _tag: "approve", mode: { lucky: 1 } }, /isn't the one you asked for/, other)
  await refuse(
    retouch(approval, (ixs) => ixs.filter((ix) => ix.programAddress !== TOKEN)),
    approveTap,
    /isn't one approval/,
    other
  )
  // Someone else's approval, answering this customer's tap.
  await refuse(approval, approveTap, /also calls Tokenkeg/)

  // A swap that hands Jupiter the wallet's accounts out of sight, approves or moves a token, or deposits from elsewhere.
  const [source, pool] = [await ata(me, ORE), await someone()]
  const swap = await swapTx(me, usdc, source, pool)
  const swapTap = { _tag: "swap", mint: ORE } as const
  const m = decompileTransactionMessage(decodeMessage(swap))
  if (m.version !== 0) throw new Error("a swap is v0")
  await refuse(
    wire(compressTransactionMessageUsingAddressLookupTables(m, { [pool]: [source, address(pool)] })),
    swapTap,
    /swaps from or into another account/
  )
  await refuse(
    swap,
    { _tag: "swap", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
    /swaps from or into another account/
  )
  await refuse(retouch(swap, (ixs) => [...ixs, delegate]), swapTap, /also calls Tokenkeg/)
  await refuse(retouch(swap, (ixs) => [...ixs, transfer]), swapTap, /also calls Tokenkeg/)
  await refuse(retouch(swap, (ixs) => [...ixs, takeBalance]), swapTap, /2 instructions/)
  await refuse(await swapTx(me, usdc, await ata(me, mint), pool), swapTap, /another account/)
  await refuse(await swapTx(me, otherUsdc, source, pool), swapTap, /another account/)
  const elsewhere = (ixs: ReadonlyArray<Instruction>) =>
    ixs.map((ix) =>
      ix.programAddress === PROGRAM_ID
        ? { ...ix, accounts: ix.accounts!.map((a, i) => i === 2 ? { ...a, address: otherUsdc } : a) }
        : ix
    )
  await refuse(retouch(swap, elsewhere), swapTap, /deposits from another account/)
  await refuse(
    retouch(swap, (ixs) => ixs.filter((ix) => ix.programAddress !== JUPITER_PROGRAM)),
    swapTap,
    /0 swaps, not 1/
  )
  await refuse(limits, swapTap, /0 swaps/)
  await done()
})
