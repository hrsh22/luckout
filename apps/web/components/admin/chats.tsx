"use client"

import { Filter, matches, useAdminList } from "@/components/admin/lists"
import { AdminPage, ago, TONE } from "@/components/admin/shared"
import { shortAccount } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { api, errorMessage } from "@/lib/api"
import { readFamily } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { ADMIN_LIST_LIMIT, type AdminChat, type AdminChatEntry } from "@luckout/api"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { useState } from "react"

// The admin's Chats page (ADR-0019): every chat with the bot, both ways, with each call to the Agent's model and its
// proof. Read-only, and for admins only, like Purchases and Users.

const chats = readFamily((_token: string) => (c) => c.admin.chats(), { every: () => 30_000, keys: { admin: [] } })
/** The latest page is read again every 15 seconds; an earlier one doesn't change. */
const chatLog = readFamily(
  (k: { token: string; chatId: string; before?: string | undefined }) => (c) =>
    c.admin.chat({ params: { chatId: k.chatId }, query: k.before ? { before: k.before } : {} }),
  (k) => ({ keys: { admin: [] }, ...(k.before ? {} : { every: () => 15_000 }) })
)

export function AdminChats() {
  const params = useSearchParams()
  const chatId = params.get("chat")
  return chatId
    ? <ChatView chatId={chatId} before={params.get("before") ?? undefined} />
    : <ChatList initial={params.get("q") ?? ""} />
}

function ChatList({ initial }: { initial: string }) {
  const { data, gate, stale, refresh, refreshing } = useAdminList(chats)
  const [q, setQ] = useState(initial)
  const shown = data?.filter((c) => matches(q, c.chatId, c.name, c.accountId)) ?? []
  return (
    <AdminPage
      title="Chats"
      body={data && (
        <>
          {data.length >= ADMIN_LIST_LIMIT ? `Latest ${ADMIN_LIST_LIMIT}` : data.length}{" "}
          {data.length === 1 ? "chat" : "chats"} with the bot, newest first. Kept for a year.
        </>
      )}
    >
      {gate ?? (
        <>
          {stale}
          <div className="flex flex-wrap items-center gap-2">
            <Filter value={q} onChange={setQ} placeholder="Filter by name, wallet or chat id" />
            <Button variant="soft" loading={refreshing} onClick={refresh}>Refresh</Button>
          </div>
          <ul className="flex flex-col gap-2">
            {shown.map((c) => <ChatRow key={c.chatId} c={c} />)}
            {shown.length === 0 && <li className="text-muted">No chats{q ? " match" : " yet"}.</li>}
          </ul>
        </>
      )}
    </AdminPage>
  )
}

function ChatRow({ c }: { c: AdminChat }) {
  return (
    <li>
      <Link
        href={`/admin/chats?chat=${c.chatId}`}
        className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-[1.25rem] bg-white p-4 shadow-card transition-shadow hover:shadow-[0_0_0_1.5px_var(--color-line)]"
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-semibold">{c.name ?? `Chat ${c.chatId}`}</span>
          <span className="truncate text-sm text-muted">
            {c.accountId ? shortAccount(c.accountId) : "Not linked"} · {c.chatId}
          </span>
        </span>
        {c.failed > 0 && <span className={`pill ${TONE.bad}`}>{c.failed} not delivered</span>}
        <span className="text-sm text-ink-soft">{c.messages} {c.messages === 1 ? "message" : "messages"}</span>
        <span className="w-24 text-right text-sm text-muted">{ago(c.lastAt)}</span>
      </Link>
    </li>
  )
}

function ChatView({ chatId, before }: { chatId: string; before: string | undefined }) {
  const { data, gate, stale, refresh, refreshing } = useAdminList((token) => chatLog({ token, chatId, before }))
  return (
    <AdminPage
      title={data?.name ?? `Chat ${chatId}`}
      body={
        <>
          <Link href="/admin/chats" className="underline">All chats</Link>
          {data?.accountId && (
            <>
              {" · "}
              <Link href={`/admin/purchases?account=${encodeURIComponent(data.accountId)}`} className="underline">
                {shortAccount(data.accountId)}&rsquo;s purchases
              </Link>
            </>
          )}
          {" · "}Telegram chat {chatId}
        </>
      }
    >
      {gate ?? (data && (
        <>
          {stale}
          <div className="flex flex-wrap items-center gap-2">
            {data.older && (
              <Link href={`/admin/chats?chat=${chatId}&before=${data.older}`} className="pill bg-white! text-ink">
                Earlier
              </Link>
            )}
            {before
              ? <Link href={`/admin/chats?chat=${chatId}`} className="pill bg-white! text-ink">Latest</Link>
              : <Button variant="soft" loading={refreshing} onClick={refresh}>Refresh</Button>}
          </div>
          <ol className="flex flex-col gap-4">
            {data.entries.map((e) => <Entry key={e.key} e={e} />)}
          </ol>
        </>
      ))}
    </AdminPage>
  )
}

const WHO = { customer: "Customer", bot: "Bot", model: "Model" } as const
const BUBBLE = {
  customer: "bg-white",
  bot: "bg-lilac-soft",
  model: "bg-soft font-mono text-sm"
} as const

function Entry({ e }: { e: AdminChatEntry }) {
  return (
    <li className={`flex flex-col gap-1 ${e.from === "customer" ? "items-start" : "items-end"}`}>
      <span className="text-xs text-muted">
        {WHO[e.from]} · {e.what} · {new Date(e.at).toLocaleString()}
        {e.messageId !== undefined && ` · #${e.messageId}`}
      </span>
      {(e.text || e.buttons) && (
        <div className={`max-w-full rounded-[1.25rem] px-4 py-3 shadow-card sm:max-w-xl ${BUBBLE[e.from]}`}>
          {e.text && <p className="break-words whitespace-pre-wrap">{e.text}</p>}
          {e.buttons && (
            <div className="mt-2 flex flex-wrap gap-1">
              {e.buttons.map((b, i) => <span key={i} className="pill bg-white! text-ink">{b}</span>)}
            </div>
          )}
        </div>
      )}
      {e.from === "bot" && e.delivered === false && <span className="text-xs text-bad">Not delivered: {e.error}</span>}
      {e.from === "bot" && e.delivered === undefined && (
        <span className="text-xs text-warn">No answer from Telegram</span>
      )}
      {e.about && <span className="text-xs text-muted">About {e.about}</span>}
      {e.from === "model" && e.completionId && <Proof id={e.completionId} verified={e.verified === true} />}
    </li>
  )
}

/** Whether the TEE signed it, and its proof as a file: the exact bytes, the signature and NEAR AI's evidence. */
function Proof({ id, verified }: { id: string; verified: boolean }) {
  const { token } = useSession()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const download = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const proof = await api((c) => c.admin.proof({ params: { id } }), token)
      const url = URL.createObjectURL(new Blob([JSON.stringify(proof, null, 2)], { type: "application/json" }))
      const a = document.createElement("a")
      a.href = url
      a.download = `proof-${id}.json`
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="flex flex-wrap items-center justify-end gap-2 text-xs">
      <span className={`pill ${verified ? TONE.good : TONE.bad}`}>
        {verified ? "Signed in the TEE" : "Didn't verify, so not shown"}
      </span>
      <Button variant="soft" size="sm" loading={busy} onClick={download}>Proof</Button>
      {error && <span role="alert" className="text-bad">{error}</span>}
    </span>
  )
}
