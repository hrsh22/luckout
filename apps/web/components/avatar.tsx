import { keyPalette, orbVars } from "@/lib/palette"
import { cn } from "cn"

/** A glossy orb in a colour that belongs to this account. */
export function Avatar({ id, size = 32, className }: { id: string; size?: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("orb inline-block", className)}
      style={{ ...orbVars(keyPalette(id)), width: size, height: size }}
    />
  )
}

/** A Solana address (base58) shortens to its ends. */
export const shortAccount = (id: string) =>
  /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id) ? `${id.slice(0, 6)}…${id.slice(-4)}` : id
