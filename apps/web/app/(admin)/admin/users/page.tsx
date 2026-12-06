import { AdminUsers } from "@/components/admin/lists"
import type { Metadata } from "next"

export const metadata: Metadata = { title: "Users" }

export default function Page() {
  return <AdminUsers />
}
