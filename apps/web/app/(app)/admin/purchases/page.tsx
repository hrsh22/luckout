"use client"

import { AdminPurchases } from "@/components/admin/lists"
import { Suspense } from "react"

export default function AdminPurchasesPage() {
  return (
    <Suspense>
      <AdminPurchases />
    </Suspense>
  )
}
