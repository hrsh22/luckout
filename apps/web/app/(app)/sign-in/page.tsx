import type { Metadata } from "next"
import { SignInReturn } from "@/components/sign-in-return"

export const metadata: Metadata = { title: "Sign in", robots: { index: false } }

/** Where Google and Telegram sign-ins come back to (lib/sign-in-return.ts), and a plain sign-in page otherwise. */
export default function SignInPage() {
  return <SignInReturn />
}
