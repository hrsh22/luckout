import { AdminOverviewPage } from "@/components/admin/overview"
import type { Metadata } from "next"

export const metadata: Metadata = { title: "Overview" }

export default function Page() {
  return <AdminOverviewPage />
}
