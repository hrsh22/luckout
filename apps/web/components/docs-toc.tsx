"use client"

import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"

/** "On this page": the sheet's sections (DocView), the one being read marked. Read from the page, so it needs no list. */
export function OnThisPage() {
  const path = usePathname()
  const [items, setItems] = useState<Array<{ id: string; text: string }>>([])
  const [active, setActive] = useState<string>()
  useEffect(() => {
    const headings = [...document.querySelectorAll<HTMLHeadingElement>(".doc-sheet h2[id]")]
    setItems(headings.map((h) => ({ id: h.id, text: h.textContent ?? "" })))
    // The last section whose heading has reached the top, under the header.
    const onScroll = () =>
      setActive(headings.filter((h) => h.getBoundingClientRect().top < 160).at(-1)?.id ?? headings[0]?.id)
    onScroll()
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => window.removeEventListener("scroll", onScroll)
  }, [path])
  if (items.length < 2) return null
  return (
    <nav aria-label="On this page" className="text-sm">
      <p className="mb-2 text-xs font-semibold tracking-wider text-muted uppercase">On this page</p>
      <ul className="flex flex-col">
        {items.map((h) => (
          <li key={h.id}>
            <a
              href={`#${h.id}`}
              aria-current={active === h.id ? "location" : undefined}
              className="block border-l-2 border-line py-1 pl-3 leading-snug text-muted transition-colors hover:text-ink aria-[current=location]:border-ink aria-[current=location]:font-semibold aria-[current=location]:text-ink"
            >
              {h.text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  )
}
