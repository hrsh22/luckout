import { AdminPurchases } from "@/components/admin/lists"
import type { Metadata } from "next"
import { Suspense } from "react"

export const metadata: Metadata = { title: "Purchases" }

export default function Page() {
  return (
    <Suspense>
      <AdminPurchases />
    </Suspense>
  )
}
