import { AdminMoney } from "@/components/admin/money"
import type { Metadata } from "next"

export const metadata: Metadata = { title: "Money" }

export default function Page() {
  return <AdminMoney />
}
