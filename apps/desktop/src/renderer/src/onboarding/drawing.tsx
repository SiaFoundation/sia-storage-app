/*
 * What the Finder and File Explorer drawings share: the system's light or
 * dark appearance, which both file managers follow, and the stroked glyph
 * their toolbars and sidebars are drawn with.
 */

import { useEffect, useState } from 'react'

/** Whether the system is in its light appearance, kept current as it changes. */
export function useLightAppearance(): boolean {
  const [light, setLight] = useState(
    () => window.matchMedia('(prefers-color-scheme: light)').matches,
  )
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = () => setLight(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return light
}

/** An 18-unit stroked glyph, the weight both file managers' sidebars and toolbars draw in. */
export function Glyph({
  children,
  size = 18,
  color,
  width = 1.4,
}: {
  children: React.ReactNode
  size?: number
  color: string
  width?: number
}) {
  return (
    <svg
      viewBox="0 0 18 18"
      width={size}
      height={size}
      fill="none"
      stroke={color}
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {children}
    </svg>
  )
}

/** The app's mark: three of the Sia logo's four squares, in its colours. */
export function SiaMark({ size }: { size: number }) {
  return (
    <svg
      viewBox="0 0 12 12"
      width={size}
      height={size}
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M0 0h6v6H0z" fill="#e50aae" />
      <path d="M6 0h6v6H6z" fill="#c3e500" />
      <path d="M6 6h6v6H6z" fill="#36d955" />
    </svg>
  )
}
