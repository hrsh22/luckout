import { AdminChats } from "@/components/admin/chats"
import type { Metadata } from "next"
import { Suspense } from "react"

export const metadata: Metadata = { title: "Chats" }

export default function Page() {
  return (
    <Suspense>
      <AdminChats />
    </Suspense>
  )
}
