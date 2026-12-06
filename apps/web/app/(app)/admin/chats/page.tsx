"use client"

import { AdminChats } from "@/components/admin/chats"
import { Suspense } from "react"

export default function AdminChatsPage() {
  return (
    <Suspense>
      <AdminChats />
    </Suspense>
  )
}
