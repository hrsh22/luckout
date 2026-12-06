"use client"

import { Button, buttonVariants } from "@/components/ui/button"
import { api, errorMessage, invalidate } from "@/lib/api"
import { dataOf, useTelegram } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { signsInWithout } from "@/lib/sign-ins"
import { rememberLinking, rememberReturn, takeLinking } from "@/lib/sign-in-return"
import { useLinkAccount, usePrivy, useUnlinkTelegram } from "@privy-io/react-auth"
import { Send } from "lucide-react"
import { useRef, useState } from "react"
import { toast } from "sonner"

/**
 * Linking Telegram happens in Privy (ADR-0015): the server reads the link from Privy's identity token at sign-in, so
 * after linking or unlinking here we sign in to the server again with Privy's fresh tokens. Privy won't unlink a
 * customer's last way to sign in, so someone who signed up with Telegram keeps it.
 */
const SIGNS_IN = "You sign in with this Telegram, so it stays connected."

export function TelegramLink() {
  const { token, resync } = useSession()
  const { user } = usePrivy()
  const status = useTelegram(token)
  const [busy, setBusy] = useState(false)
  const { unlink } = useUnlinkTelegram()

  /** After a change in Privy: the server reads it at sign-in, so sign in again, then ask what it sees now. */
  const synced = async () => {
    await resync()
    const s = await api((c) => c.telegram.status(), token)
    void invalidate({ telegram: [] })
    return s
  }
  /** Once Privy has the link (just made, or kept since sign-up): reading it again connects it here. */
  const reread = () =>
    synced().then(
      (s) =>
        s?.linked
          ? void toast.success(`Telegram connected${s.telegramName ? ` to ${s.telegramName}` : ""}`)
          : void toast.error("Telegram didn't connect. Try again."),
      (e) => void toast.error(errorMessage(e))
    ).finally(() => setBusy(false))
  // Privy tells every link handler on the page about every link (an email added under Ways to sign in too): answer
  // only for the one started here.
  const mine = useRef(false)
  const { linkTelegram } = useLinkAccount({
    onSuccess: () => {
      if (!mine.current) return
      mine.current = false
      takeLinking()
      void reread()
    },
    onError: (code) => {
      if (!mine.current) return
      mine.current = false
      takeLinking()
      // Privy holds one Telegram per account, and this one has it already.
      if (code === "cannot_link_more_of_type") return void reread()
      setBusy(false)
      if (code === "linked_to_another_user") toast.error("That Telegram is linked to another account.")
      else if (code !== "exited_link_flow") toast.error(`Telegram didn't connect (${code}). Try again.`)
    }
  })

  const connect = () => {
    setBusy(true)
    if (user?.telegram) void reread()
    else {
      // Telegram leaves the page and comes back to /sign-in, which sends the customer back here.
      rememberReturn()
      rememberLinking("telegram")
      mine.current = true
      linkTelegram()
    }
  }
  const disconnect = async () => {
    setBusy(true)
    try {
      // Privy first, so a refusal changes nothing; then the bot stops buying for them at once.
      const id = user?.telegram?.telegramUserId
      if (id) await unlink({ telegramUserId: id })
      await api((c) => c.telegram.unlink(), token)
      await synced()
      toast.success("Telegram disconnected")
    } catch (e) {
      const message = errorMessage(e)
      toast.error(/only one account/i.test(message) ? SIGNS_IN : message)
      await invalidate({ telegram: [] })
    }
    setBusy(false)
  }

  const s = dataOf(status)
  const canDisconnect = !!user && signsInWithout(user.linkedAccounts, "telegram")
  return (
    <div className="card relative flex flex-col gap-4 overflow-hidden p-6 sm:flex-row sm:items-center">
      <span className="grid size-14 shrink-0 place-items-center rounded-2xl bg-sky-soft text-[#2B7CC4]">
        <Send />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-display text-xl font-extrabold">
          {s?.linked ? `Connected to ${s.telegramName}` : "Buy from Telegram"}
        </p>
        <p className="text-[15px] text-ink-soft">
          {s?.linked
            ? `Buys only when you tap Buy, within your limits.${canDisconnect ? "" : ` ${SIGNS_IN}`}`
            : "Ask the bot for a card. Nothing's bought until you tap Buy."}
        </p>
      </div>
      {!s
        ? <span className="skeleton h-11 w-40 rounded-full" />
        : s.linked
        ? (
          <div className="flex shrink-0 items-center gap-1">
            {canDisconnect && <Button variant="ghost" loading={busy} onClick={disconnect}>Disconnect</Button>}
            {s.botUrl && (
              <a
                href={s.botUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: "light" })}
              >
                Open the bot
              </a>
            )}
          </div>
        )
        : (
          <Button loading={busy} onClick={connect} disabled={!s.botUrl}>
            {s.botUrl ? "Connect Telegram" : "Bot offline"}
          </Button>
        )}
    </div>
  )
}
