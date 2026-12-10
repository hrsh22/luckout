import { VoucherPage } from "@/components/voucher-page"
import type { Metadata } from "next"
import { Suspense } from "react"

type Props = { params: Promise<{ id: string }> }

// The amount and mode in the URL are the same card's page. The card's name is only known in the browser, which
// puts it in the title (components/voucher-page.tsx).
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: "Gift card", alternates: { canonical: `/shop/${(await params).id}` } }
}

export default function Page() {
  return (
    <Suspense>
      <VoucherPage />
    </Suspense>
  )
}
