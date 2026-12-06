"use client"

import { ValueSheet } from "@/components/admin/controls"
import { useOverview } from "@/components/admin/data"
import { LoginsCards } from "@/components/admin/logins"
import { Loading } from "@/components/admin/overview"
import { type Owner, OwnerBanner, useOwner } from "@/components/admin/owner"
import { AddressLink, AdminPage, CopyButton, LastFigures, Section } from "@/components/admin/shared"
import { UpgradeSheet } from "@/components/admin/upgrade"
import { shortAccount } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { errorMessage } from "@/lib/api"
import type { AdminOverview } from "@luckout/api"
import { type ReactNode, useState } from "react"

// Settings: how the server reaches Bitrefill (its logins), and the program's keys. The rare, risky changes (operator,
// Pay Wallet, owner, upgrade) sit apart in the danger zone; each signs in the owner's wallet.

type Open = "operator" | "pay-wallet" | "owner" | "guardian" | "verifier" | "upgrade"

export function AdminSettings() {
  const { o, error } = useOverview()
  if (!o) {
    return error
      ? (
        <AdminPage title="Settings">
          <p role="alert" className="font-medium text-bad">{errorMessage(error)}</p>
          <Section title="Bitrefill logins">
            <LoginsCards />
          </Section>
        </AdminPage>
      )
      : <Loading />
  }
  return (
    <>
      {!!error && <LastFigures error={error} className="mb-4" />}
      <SettingsPage o={o} />
    </>
  )
}

function SettingsPage({ o }: { o: AdminOverview }) {
  const owner = useOwner(o)
  const [open, setOpen] = useState<Open>()
  const close = () => setOpen(undefined)
  const show = (what: Open) => owner.asOwner(() => setOpen(what))
  const p = o.program

  return (
    <AdminPage title="Settings">
      <OwnerBanner o={o} owner={owner} />

      <Section
        id="logins"
        title="Bitrefill logins"
        body="Each visitor and customer gets their own, so no one waits behind anyone else's limit."
      >
        <LoginsCards />
      </Section>

      <Section id="program" title="Program" body={p.paused ? "Paused: no new Checkouts." : "Running."}>
        <div className="card flex flex-col p-2 sm:p-3">
          <Row label="Program" address={p.id} />
          <Row label="Owner" address={p.owner} />
          {p.pendingOwner && <Row label="Proposed owner" address={p.pendingOwner} />}
          <Row label="Operator" hint="Admits and settles" address={p.operator} />
          <Row label="Guardian" hint="Can only pause" address={p.guardian}>
            <Button size="sm" variant="light" onClick={show("guardian")}>{p.guardian ? "Change" : "Name one"}</Button>
            {p.guardian && <Remove owner={owner} what="guardian" />}
          </Row>
          <Row label="Verifier" hint="Co-signs repayments" address={p.verifier}>
            <Button size="sm" variant="light" onClick={show("verifier")}>{p.verifier ? "Change" : "Name one"}</Button>
            {p.verifier && <Remove owner={owner} what="verifier" />}
          </Row>
          <Row label="Pay Wallet's USDC" address={p.payWallet} />
          <Row label="Vault" address={p.vault} />
          <Row label="USDC" address={p.usdcMint} />
        </div>
      </Section>

      <Section id="danger" title="Danger zone" body="Rare changes. Each one signs in the owner's wallet.">
        <div className="card flex flex-col divide-y divide-line p-2 shadow-[inset_0_0_0_1.5px_var(--color-bad-soft),var(--shadow-card)] sm:p-3">
          <Danger
            title="Change the operator"
            action="Change"
            body="Nothing is admitted or settled until the server has the new key."
            onClick={show("operator")}
          />
          <Danger
            title="Change the Pay Wallet"
            action="Change"
            body="Bitrefill must tag the new address first. No card is paid until the server has its key."
            onClick={show("pay-wallet")}
          />
          <Danger
            title="Transfer ownership"
            action="Transfer"
            body="Nothing changes until the new owner accepts from its own wallet."
            onClick={show("owner")}
          />
          <Danger
            title="Upgrade the program"
            action="Upgrade"
            body="Replaces the program with a build uploaded to a buffer."
            onClick={show("upgrade")}
          />
        </div>
      </Section>

      <ValueSheet
        kind="address"
        open={open === "operator"}
        onClose={close}
        title="Change the operator"
        description="Then set SOLANA_OPERATOR_SECRET_KEY on the server right away: nothing is admitted or settled until you do."
        label="New operator's address"
        problem={(v) =>
          v === p.owner || v === p.pendingOwner
            ? "The owner can't be the operator"
            : v === p.operator
            ? "That's the operator now"
            : undefined}
        save={(v) => `Make ${shortAccount(v)} the operator`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_operator", operator: v },
            "Changing the operator",
            `${shortAccount(v)} is the operator now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "pay-wallet"}
        onClose={close}
        title="Change the Pay Wallet"
        description="Bitrefill must tag the address first. Then set SOLANA_PAY_WALLET_SECRET_KEY on the server: no card is paid until you do."
        label="New Pay Wallet's address"
        save={(v) => `Make ${shortAccount(v)} the Pay Wallet`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_pay_wallet", payWallet: v },
            "Changing the Pay Wallet",
            `${shortAccount(v)} is the Pay Wallet now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "guardian"}
        onClose={close}
        title={p.guardian ? "Change the guardian" : "Name a guardian"}
        description="Can only pause; only the owner resumes. Keep its key off the server."
        label="Guardian's address"
        problem={(v) => v === p.guardian ? "That's the guardian now" : undefined}
        save={(v) => `Make ${shortAccount(v)} the guardian`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_guardian", guardian: v },
            "Naming the guardian",
            `${shortAccount(v)} can pause the program now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "verifier"}
        onClose={close}
        title={p.verifier ? "Change the verifier" : "Name a verifier"}
        description="It must also sign every settle that repays the Pay Wallet, and every advance. Set it up on Cloudflare first (deploy/README.md)."
        label="Verifier's address"
        problem={(v) => v === p.verifier ? "That's the verifier now" : undefined}
        save={(v) => `Make ${shortAccount(v)} the verifier`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_verifier", verifier: v },
            "Naming the verifier",
            `${shortAccount(v)} co-signs repayments now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "owner"}
        onClose={close}
        title="Transfer ownership"
        description="Nothing changes until the new owner accepts here from its own wallet."
        label="New owner's address"
        problem={(v) =>
          v === p.owner
            ? "That's the owner now"
            : v === p.operator
            ? "The operator can't own the program"
            : undefined}
        save={(v) => `Propose ${shortAccount(v)}`}
        onSave={(v) =>
          owner.sign(
            { _tag: "propose_owner", newOwner: v },
            `Proposing ${shortAccount(v)}`,
            `${shortAccount(v)} can now accept ownership`
          )}
      />
      <UpgradeSheet open={open === "upgrade"} onClose={close} owner={owner} />
    </AdminPage>
  )
}

/** One of the program's keys or accounts: what it is, its address linked to Solana Explorer, and what can change it. */
function Row({ label, hint, address, children }: {
  label: string
  hint?: string
  address: string | undefined
  children?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[1.25rem] px-4 py-3 hover:bg-soft/70">
      <div className="w-full sm:w-52">
        <p className="font-semibold">{label}</p>
        {hint && <p className="text-sm text-muted">{hint}</p>}
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-1 text-sm">
        {address
          ? (
            <>
              <span className="font-mono">
                <AddressLink address={address} />
              </span>
              <CopyButton text={address} />
            </>
          )
          : <span className="text-muted">None</span>}
      </div>
      {children && <div className="flex flex-wrap gap-2">{children}</div>}
    </div>
  )
}

function Remove({ owner, what }: { owner: Owner; what: "guardian" | "verifier" }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={owner.asOwner(() =>
        void (what === "guardian"
          ? owner.sign(
            { _tag: "set_guardian", guardian: null },
            "Removing the guardian",
            "The guardian can no longer pause"
          )
          : owner.sign(
            { _tag: "set_verifier", verifier: null },
            "Removing the verifier",
            "Settles and advances no longer need it"
          ))
      )}
    >
      Remove
    </Button>
  )
}

function Danger({ title, body, action, onClick }: {
  title: string
  body: string
  action: string
  onClick: () => void
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center">
      <div className="flex-1">
        <p className="font-semibold">{title}</p>
        <p className="text-sm text-muted">{body}</p>
      </div>
      <Button size="sm" variant="danger" className="self-start sm:self-auto" onClick={onClick}>
        {action}
      </Button>
    </div>
  )
}
