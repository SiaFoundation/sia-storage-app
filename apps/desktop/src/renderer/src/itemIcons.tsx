/*
 * A folder's and a plain file's icons, drawn small, in the style of the
 * platform's file manager: Finder's blue folder on a Mac, File Explorer's
 * yellow one on Windows. Used wherever the app names files the way the file
 * manager shows them.
 */

import { terms } from './terms'

export const FOLDER_PATH =
  'M2 5.2A1.6 1.6 0 0 1 3.6 3.6h3l1.5 1.6h6.3A1.6 1.6 0 0 1 16 6.8v6.6a1.6 1.6 0 0 1-1.6 1.6H3.6A1.6 1.6 0 0 1 2 13.4z'

function Icon({ size, children }: { size: number; children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 18 18"
      width={size}
      height={size}
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {children}
    </svg>
  )
}

export function FinderItemIcon({ folder, size = 17 }: { folder: boolean; size?: number }) {
  return (
    <Icon size={size}>
      {folder ? (
        <>
          <path d={FOLDER_PATH} fill="#3d9bf3" />
          <path d="M2 7.2h14v6.2a1.6 1.6 0 0 1-1.6 1.6H3.6A1.6 1.6 0 0 1 2 13.4z" fill="#62b3ff" />
        </>
      ) : (
        <path
          d="M4.6 2.2h5.6l3.2 3.2v10.4H4.6zM10.2 2.2v3.2h3.2"
          fill="#f2f2f4"
          stroke="rgba(0,0,0,0.28)"
          strokeWidth="0.7"
          strokeLinejoin="round"
        />
      )}
    </Icon>
  )
}

export function ExplorerItemIcon({ folder, size = 17 }: { folder: boolean; size?: number }) {
  return (
    <Icon size={size}>
      {folder ? (
        <>
          <path
            d="M1.6 4.4a1.2 1.2 0 0 1 1.2-1.2h3.7l1.7 1.7h6.9a1.2 1.2 0 0 1 1.2 1.2v8.3a1.2 1.2 0 0 1-1.2 1.2H2.8a1.2 1.2 0 0 1-1.2-1.2z"
            fill="#e0a12e"
          />
          <path
            d="M1.6 7.5a1.2 1.2 0 0 1 1.2-1.2h12.4a1.2 1.2 0 0 1 1.2 1.2v6.9a1.2 1.2 0 0 1-1.2 1.2H2.8a1.2 1.2 0 0 1-1.2-1.2z"
            fill="#ffc83d"
          />
        </>
      ) : (
        <>
          <path
            d="M4.6 1.8h5.6l3.6 3.6v10.2a.6.6 0 0 1-.6.6H4.6a.6.6 0 0 1-.6-.6V2.4a.6.6 0 0 1 .6-.6z"
            fill="#ffffff"
            stroke="rgba(0,0,0,0.34)"
            strokeWidth="0.7"
            strokeLinejoin="round"
          />
          <path
            d="M10.2 1.8v3a.6.6 0 0 0 .6.6h3"
            fill="none"
            stroke="rgba(0,0,0,0.34)"
            strokeWidth="0.7"
            strokeLinejoin="round"
          />
        </>
      )}
    </Icon>
  )
}

/** The icon this platform's file manager would draw, Explorer's on Windows and Finder's elsewhere. */
export function ItemIcon(props: { folder: boolean; size?: number }) {
  return terms.folderArt === 'explorer' ? (
    <ExplorerItemIcon {...props} />
  ) : (
    <FinderItemIcon {...props} />
  )
}
