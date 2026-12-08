/*
 * A PC's screen drawn in markup: a wallpaper, the taskbar with the app's icon
 * in its notification area, and a File Explorer window open on the library.
 * The Windows counterpart of the Finder mock, shown in the same places.
 *
 * The navigation pane lists the folder under the name this build gives it,
 * with the app's icon, as Windows lists a cloud folder beside Home and
 * Gallery, so what is shown is what there will be to look for. The Status
 * column carries Windows' own marks for a file still in the cloud and one
 * on this PC.
 *
 * Laid out at File Explorer's own measurements, then scaled down as one
 * piece to the stage, at the Finder mock's size and scale.
 */

import { useState } from 'react'
import { ExplorerItemIcon } from '../itemIcons'
import { Glyph, SiaMark, useLightAppearance } from './drawing'
import { CLOCK, mockDate, modifiedStamp, shortDate, shortTime } from './explorerDates'
import { FILES, FOLDERS } from './library'

const SCREEN = { width: 800, height: 520 }
const SCALE = 0.58

type Palette = {
  /** The tab strip, which is the wallpaper seen through the window. */
  mica: string
  /** The selected tab and the address row under it. */
  bar: string
  /** The command bar, the navigation pane and the list. */
  body: string
  field: string
  fieldEdge: string
  edge: string
  rule: string
  hover: string
  selected: string
  label: string
  secondary: string
  glyph: string
  taskbar: string
  /** The cloud on a file still to be downloaded. */
  cloud: string
  /** The tick on a file whose bytes are on this PC. */
  tick: string
}

const DARK: Palette = {
  mica: '#1c1f26',
  bar: '#2b2b2b',
  body: '#191919',
  field: '#202020',
  fieldEdge: 'rgba(255,255,255,0.08)',
  edge: 'rgba(255,255,255,0.12)',
  rule: 'rgba(255,255,255,0.08)',
  hover: 'rgba(255,255,255,0.06)',
  selected: 'rgba(255,255,255,0.09)',
  label: 'rgba(255,255,255,0.92)',
  secondary: 'rgba(255,255,255,0.62)',
  glyph: 'rgba(255,255,255,0.86)',
  taskbar: 'rgba(28,28,30,0.88)',
  cloud: '#62b8ef',
  tick: '#6ccb5f',
}

const LIGHT: Palette = {
  mica: '#e6ebf2',
  bar: '#f9f9f9',
  body: '#ffffff',
  field: '#ffffff',
  fieldEdge: 'rgba(0,0,0,0.08)',
  edge: 'rgba(0,0,0,0.14)',
  rule: 'rgba(0,0,0,0.08)',
  hover: 'rgba(0,0,0,0.035)',
  selected: 'rgba(0,0,0,0.06)',
  label: 'rgba(0,0,0,0.9)',
  secondary: 'rgba(0,0,0,0.6)',
  glyph: 'rgba(0,0,0,0.78)',
  taskbar: 'rgba(238,241,246,0.88)',
  cloud: '#1a6fc4',
  tick: '#1f8a1f',
}

const FONT = "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"

const CLOUD = 'M5.2 13.4a3.1 3.1 0 0 1-.3-6.2 4.2 4.2 0 0 1 8 1.2 2.5 2.5 0 0 1 .1 5z'

function Taskbar({ palette, today }: { palette: Palette; today: Date }) {
  const clock = mockDate(CLOCK, today)
  const tile: React.CSSProperties = {
    position: 'relative',
    width: 40,
    height: 40,
    borderRadius: 5,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  }
  return (
    <div
      style={{
        position: 'absolute',
        inset: 'auto 0 0 0',
        height: 48,
        display: 'flex',
        alignItems: 'center',
        background: palette.taskbar,
        borderTop: `1px solid ${palette.rule}`,
      }}
    >
      {/* Search, then File Explorer, lit and marked as the open app. */}
      <div
        style={{
          position: 'absolute',
          left: '50%',
          transform: 'translateX(-50%)',
          display: 'flex',
          gap: 4,
        }}
      >
        <span style={tile}>
          <Glyph color={palette.glyph} size={20} width={1.5}>
            <circle cx="8" cy="8" r="5" />
            <path d="m11.8 11.8 3.4 3.4" />
          </Glyph>
        </span>
        <span style={{ ...tile, background: palette.selected }}>
          <ExplorerItemIcon folder size={26} />
          <span
            style={{
              position: 'absolute',
              bottom: 2,
              width: 16,
              height: 3,
              borderRadius: 2,
              background: palette.cloud,
            }}
          />
        </span>
      </div>

      <div
        style={{
          marginLeft: 'auto',
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          paddingRight: 10,
        }}
      >
        <Glyph color={palette.glyph} size={14} width={1.6}>
          <path d="m4.6 11.4 4.4-4.4 4.4 4.4" />
        </Glyph>
        {/* The app's icon, lit as it is while its popover is open: the one
            thing on the taskbar that is ours. */}
        <span
          style={{
            display: 'flex',
            padding: 7,
            margin: '0 2px',
            borderRadius: 5,
            background: palette.selected,
          }}
        >
          <SiaMark size={16} />
        </span>
        <span style={{ display: 'flex', gap: 8, padding: '0 8px' }}>
          <Glyph color={palette.glyph} size={16} width={1.5}>
            <path d="M2.4 7.2a9.4 9.4 0 0 1 13.2 0M4.8 9.8a6 6 0 0 1 8.4 0M7.2 12.4a2.6 2.6 0 0 1 3.6 0" />
          </Glyph>
          <Glyph color={palette.glyph} size={16} width={1.5}>
            <path d="M2.6 7v4h2.6l3.6 3V4L5.2 7zM11.6 6.6a3.4 3.4 0 0 1 0 4.8M13.6 4.6a6.2 6.2 0 0 1 0 8.8" />
          </Glyph>
          <Glyph color={palette.glyph} size={18} width={1.3}>
            <rect x="1.6" y="5.6" width="13" height="6.8" rx="1.6" />
            <rect
              x="3.2"
              y="7.2"
              width="7"
              height="3.6"
              rx="0.6"
              fill={palette.glyph}
              stroke="none"
            />
            <path d="M16.2 8v2" />
          </Glyph>
        </span>
        <span
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            fontSize: 12,
            lineHeight: '16px',
            color: palette.label,
            fontVariantNumeric: 'tabular-nums',
            padding: '0 4px',
          }}
        >
          <span>{shortTime(clock)}</span>
          <span>{shortDate(clock)}</span>
        </span>
      </div>
    </div>
  )
}

/** One of the window's buttons drawn as a bare glyph, as Windows 11 draws them until pointed at. */
const Tool = ({ children, wide }: { children: React.ReactNode; wide?: boolean }) => (
  <span
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      height: 32,
      minWidth: 32,
      padding: wide ? '0 8px' : 0,
      flexShrink: 0,
    }}
  >
    {children}
  </span>
)

function TitleBar({ palette, finderName }: { palette: Palette; finderName: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', height: 40, background: palette.mica }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          width: 236,
          height: 32,
          marginLeft: 8,
          padding: '0 8px 0 12px',
          borderRadius: '8px 8px 0 0',
          background: palette.bar,
          boxSizing: 'border-box',
        }}
      >
        <SiaMark size={14} />
        <span
          style={{
            flex: '1 1 auto',
            minWidth: 0,
            fontSize: 12,
            color: palette.label,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {finderName}
        </span>
        <Glyph color={palette.glyph} size={12} width={1.6}>
          <path d="m4.5 4.5 9 9M13.5 4.5l-9 9" />
        </Glyph>
      </div>
      <span style={{ display: 'flex', alignSelf: 'center', marginLeft: 10, marginTop: 6 }}>
        <Glyph color={palette.glyph} size={14} width={1.5}>
          <path d="M9 3.5v11M3.5 9h11" />
        </Glyph>
      </span>
      <span style={{ marginLeft: 'auto', display: 'flex', alignSelf: 'stretch' }}>
        {[
          <path key="min" d="M4 9h10" />,
          <rect key="max" x="4.5" y="4.5" width="9" height="9" rx="1.4" />,
          <path key="close" d="m4.5 4.5 9 9M13.5 4.5l-9 9" />,
        ].map((shape) => (
          <span
            key={shape.key}
            style={{ width: 46, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <Glyph color={palette.glyph} size={12} width={1.1}>
              {shape}
            </Glyph>
          </span>
        ))}
      </span>
    </div>
  )
}

function AddressRow({ palette, finderName }: { palette: Palette; finderName: string }) {
  const field: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    height: 32,
    padding: '0 10px',
    borderRadius: 4,
    background: palette.field,
    boxShadow: `inset 0 0 0 1px ${palette.fieldEdge}`,
    boxSizing: 'border-box',
    fontSize: 12,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
  }
  const chevron = (
    <Glyph color={palette.secondary} size={10} width={1.8}>
      <path d="m6.4 3.6 5.4 5.4-5.4 5.4" />
    </Glyph>
  )
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        height: 48,
        padding: '0 8px',
        background: palette.bar,
      }}
    >
      <Tool>
        <Glyph color={palette.glyph} size={16} width={1.4}>
          <path d="M15 9H3M8 4 3 9l5 5" />
        </Glyph>
      </Tool>
      <Tool>
        <Glyph color={palette.secondary} size={16} width={1.4}>
          <path d="M3 9h12M10 4l5 5-5 5" />
        </Glyph>
      </Tool>
      <Tool>
        <Glyph color={palette.glyph} size={16} width={1.4}>
          <path d="M9 15V3M4 8l5-5 5 5" />
        </Glyph>
      </Tool>
      <Tool>
        <Glyph color={palette.glyph} size={16} width={1.4}>
          <path d="M14.4 9a5.4 5.4 0 1 1-1.6-3.8M14.6 2.8v3.4h-3.4" />
        </Glyph>
      </Tool>
      <div style={{ ...field, flex: '1 1 auto', minWidth: 0, marginLeft: 4, color: palette.label }}>
        <SiaMark size={14} />
        {chevron}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{finderName}</span>
        {chevron}
      </div>
      <div style={{ ...field, width: 200, flexShrink: 0, color: palette.secondary }}>
        <span style={{ flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          Search {finderName}
        </span>
        <Glyph color={palette.secondary} size={14} width={1.6}>
          <circle cx="8" cy="8" r="5" />
          <path d="m11.8 11.8 3.4 3.4" />
        </Glyph>
      </div>
    </div>
  )
}

function CommandBar({ palette }: { palette: Palette }) {
  const divider = (
    <span style={{ width: 1, height: 22, margin: '0 6px', background: palette.rule }} />
  )
  const word: React.CSSProperties = { fontSize: 12, color: palette.label }
  const drop = (
    <Glyph color={palette.secondary} size={10} width={1.8}>
      <path d="m5 7 4 4 4-4" />
    </Glyph>
  )
  // Cut, copy, paste, rename, share and delete, greyed as File Explorer greys
  // them with nothing selected and nothing to paste.
  const icons: [string, React.ReactNode][] = [
    [
      'cut',
      <>
        <circle cx="5.4" cy="13" r="2.2" />
        <circle cx="12.6" cy="13" r="2.2" />
        <path d="M6.8 11.2 12.8 3M11.2 11.2 5.2 3" />
      </>,
    ],
    [
      'copy',
      <>
        <rect x="6" y="6" width="9" height="10" rx="1.6" />
        <path d="M12 3.6A1.6 1.6 0 0 0 10.4 2H4.6A1.6 1.6 0 0 0 3 3.6v7.8A1.6 1.6 0 0 0 4.6 13" />
      </>,
    ],
    [
      'paste',
      <>
        <rect x="3.4" y="3.2" width="11.2" height="12.8" rx="1.6" />
        <path d="M6.6 2.2h4.8v2.4H6.6z" />
      </>,
    ],
    [
      'rename',
      <>
        <rect x="2" y="5.2" width="14" height="7.6" rx="1.4" />
        <path d="M11.6 3v12M10.2 3h2.8M10.2 15h2.8" />
      </>,
    ],
    ['share', <path d="M10.4 3.4 15 7.6l-4.6 4.2V9.4C6.6 9.4 4.4 10.8 3 14c.6-4.4 3-7 7.4-7.6z" />],
    [
      'delete',
      <path d="M3 4.6h12M7 4.6V3h4v1.6M4.6 4.6l.8 10.4a1.2 1.2 0 0 0 1.2 1.1h4.8a1.2 1.2 0 0 0 1.2-1.1l.8-10.4" />,
    ],
  ]
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        height: 46,
        padding: '0 10px',
        background: palette.body,
        borderBottom: `1px solid ${palette.rule}`,
      }}
    >
      <Tool wide>
        <Glyph color={palette.glyph} size={16} width={1.5}>
          <circle cx="9" cy="9" r="6.6" />
          <path d="M9 5.8v6.4M5.8 9h6.4" />
        </Glyph>
        <span style={word}>New</span>
        {drop}
      </Tool>
      {divider}
      {icons.map(([name, icon]) => (
        // The list has nothing selected, so these stay greyed.
        <Tool key={name}>
          <Glyph color={palette.secondary} size={16} width={1.2}>
            {icon}
          </Glyph>
        </Tool>
      ))}
      {divider}
      <Tool wide>
        <Glyph color={palette.glyph} size={16} width={1.3}>
          <path d="M5.4 3v12M2.8 12.4l2.6 2.6 2.6-2.6M12.6 15V3M10 5.6 12.6 3l2.6 2.6" />
        </Glyph>
        <span style={word}>Sort</span>
        {drop}
      </Tool>
      <Tool wide>
        <Glyph color={palette.glyph} size={16} width={1.3}>
          <path d="M6.4 4.6H15M6.4 9H15M6.4 13.4H15M3 4.6h.6M3 9h.6M3 13.4h.6" />
        </Glyph>
        <span style={word}>View</span>
        {drop}
      </Tool>
      {divider}
      <Tool>
        <Glyph color={palette.glyph} size={16} width={2}>
          <path d="M4 9h.2M9 9h.2M14 9h.2" />
        </Glyph>
      </Tool>
      <span style={{ marginLeft: 'auto' }}>
        <Tool wide>
          <Glyph color={palette.glyph} size={16} width={1.3}>
            <rect x="2.4" y="3" width="13.2" height="12" rx="1.6" />
            <path d="M10.8 3v12" />
          </Glyph>
          <span style={word}>Details</span>
        </Tool>
      </span>
    </div>
  )
}

function NavItem({
  palette,
  icon,
  label,
  selected,
  chevron,
  testId,
}: {
  palette: Palette
  icon: React.ReactNode
  label: string
  selected?: boolean
  /** Whether it has an expand arrow, as the top-level entries do. */
  chevron?: boolean
  testId?: string
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        height: 28,
        padding: '0 8px 0 4px',
        borderRadius: 4,
        background: selected ? palette.selected : 'transparent',
      }}
    >
      <span style={{ width: 14, display: 'flex', flexShrink: 0 }}>
        {chevron ? (
          <Glyph color={palette.secondary} size={10} width={1.8}>
            <path d="m6.4 3.6 5.4 5.4-5.4 5.4" />
          </Glyph>
        ) : null}
      </span>
      {icon}
      <span
        data-testid={testId}
        style={{
          fontSize: 12,
          color: palette.label,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {label}
      </span>
    </div>
  )
}

/** The pin Windows puts beside a folder pinned to the top of the navigation pane. */
const Pinned = ({ palette }: { palette: Palette }) => (
  <span style={{ marginLeft: 'auto', display: 'flex' }}>
    <Glyph color={palette.secondary} size={12} width={1.4}>
      <path d="M10.6 2.6 15.4 7.4M11.8 3.8 8 7.2l-3.4.2 6 6 .2-3.4 3.4-3.8M7.2 10.8 3 15" />
    </Glyph>
  </span>
)

function NavigationPane({ palette, finderName }: { palette: Palette; finderName: string }) {
  const rule = <div style={{ height: 1, margin: '6px 8px', background: palette.rule }} />
  const glyph = (shape: React.ReactNode) => (
    <Glyph color={palette.glyph} size={16} width={1.3}>
      {shape}
    </Glyph>
  )
  const pinned: [string, React.ReactNode][] = [
    ['Desktop', glyph(<rect x="2.4" y="3.6" width="13.2" height="9" rx="1.4" />)],
    ['Downloads', glyph(<path d="M9 2.6v9M5.4 8 9 11.6 12.6 8M3.4 15h11.2" />)],
    ['Documents', <ExplorerItemIcon key="documents" folder={false} size={16} />],
    [
      'Pictures',
      glyph(
        <>
          <rect x="2.4" y="3.4" width="13.2" height="11.2" rx="1.6" />
          <path d="m2.8 13 4-4 3.4 3.4 2-2 3 3" />
          <circle cx="11.6" cy="6.8" r="1.1" />
        </>,
      ),
    ],
  ]
  return (
    <div
      style={{
        width: 190,
        flexShrink: 0,
        padding: '6px 6px',
        boxSizing: 'border-box',
        borderRight: `1px solid ${palette.rule}`,
      }}
    >
      <NavItem
        palette={palette}
        label="Home"
        icon={glyph(<path d="M3 8 9 3l6 5v6.6a1 1 0 0 1-1 1h-3v-4.2H7v4.2H4a1 1 0 0 1-1-1z" />)}
      />
      <NavItem
        palette={palette}
        label="Gallery"
        icon={glyph(
          <>
            <rect x="2.4" y="4.6" width="11" height="10" rx="1.6" />
            <path d="M5 2.6h9a1.6 1.6 0 0 1 1.6 1.6V12" />
          </>,
        )}
      />
      <NavItem
        palette={palette}
        label={finderName}
        icon={<SiaMark size={16} />}
        chevron
        selected
        testId="explorer-mock-location"
      />
      {rule}
      {pinned.map(([label, icon]) => (
        <div key={label} style={{ position: 'relative' }}>
          <NavItem palette={palette} label={label} icon={icon} />
          <span style={{ position: 'absolute', right: 8, top: 8 }}>
            <Pinned palette={palette} />
          </span>
        </div>
      ))}
      {rule}
      <NavItem
        palette={palette}
        label="This PC"
        chevron
        icon={glyph(
          <>
            <rect x="2.4" y="3" width="13.2" height="9" rx="1.4" />
            <path d="M6.4 15h5.2M9 12v3" />
          </>,
        )}
      />
      <NavItem
        palette={palette}
        label="Network"
        chevron
        icon={glyph(
          <>
            <circle cx="9" cy="9" r="6.6" />
            <path d="M2.4 9h13.2M9 2.4c-2.2 2.4-2.2 10.8 0 13.2M9 2.4c2.2 2.4 2.2 10.8 0 13.2" />
          </>,
        )}
      />
    </div>
  )
}

const COLUMN = { status: 58, date: 132, type: 84, size: 78 }

function Row({
  palette,
  index,
  folder,
  name,
  stamp,
  type,
  kb,
  cloud,
}: {
  palette: Palette
  index: number
  folder: boolean
  name: string
  stamp: string
  type: string
  /** Blank for a folder, as File Explorer leaves it. */
  kb: number | null
  cloud: boolean
}) {
  const cell: React.CSSProperties = {
    fontSize: 12,
    color: palette.secondary,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flexShrink: 0,
    boxSizing: 'border-box',
  }
  return (
    <div
      // Rows arrive in order, as they do when the first sync fills the folder.
      className="animate-rise"
      style={{
        display: 'flex',
        alignItems: 'center',
        height: 28,
        padding: '0 8px',
        animationDelay: `${200 + index * 55}ms`,
      }}
    >
      <ExplorerItemIcon folder={folder} size={16} />
      <span style={{ ...cell, flex: '1 1 auto', minWidth: 0, marginLeft: 8, color: palette.label }}>
        {name}
      </span>
      <span style={{ ...cell, width: COLUMN.status, paddingLeft: 10, display: 'flex' }}>
        {cloud ? (
          <Glyph color={palette.cloud} size={16} width={1.2}>
            <path d={CLOUD} />
          </Glyph>
        ) : (
          <Glyph color={palette.tick} size={16} width={1.2}>
            <circle cx="9" cy="9" r="6.2" />
            <path d="m6.2 9.2 2 2 3.8-4" />
          </Glyph>
        )}
      </span>
      <span
        style={{ ...cell, width: COLUMN.date, paddingLeft: 10, fontVariantNumeric: 'tabular-nums' }}
      >
        {stamp}
      </span>
      <span style={{ ...cell, width: COLUMN.type, paddingLeft: 10 }}>{type}</span>
      <span
        style={{
          ...cell,
          width: COLUMN.size,
          paddingRight: 6,
          textAlign: 'right',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {kb === null ? '' : `${kb.toLocaleString()} KB`}
      </span>
    </div>
  )
}

function Listing({ palette, today }: { palette: Palette; today: Date }) {
  const header: React.CSSProperties = {
    fontSize: 12,
    color: palette.secondary,
    flexShrink: 0,
    boxSizing: 'border-box',
    paddingLeft: 10,
    borderLeft: `1px solid ${palette.rule}`,
    whiteSpace: 'nowrap',
  }
  const items = FOLDERS.length + FILES.length
  return (
    <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          height: 30,
          margin: '4px 0 2px',
          padding: '0 8px',
        }}
      >
        <span style={{ ...header, flex: '1 1 auto', paddingLeft: 24, borderLeft: 'none' }}>
          Name
        </span>
        <span style={{ ...header, width: COLUMN.status }}>Status</span>
        <span style={{ ...header, width: COLUMN.date }}>Date modified</span>
        <span style={{ ...header, width: COLUMN.type }}>Type</span>
        <span style={{ ...header, width: COLUMN.size }}>Size</span>
      </div>
      {FOLDERS.map((folder, index) => (
        <Row
          key={folder.name}
          palette={palette}
          index={index}
          folder
          name={folder.name}
          stamp={modifiedStamp(folder.at, today)}
          type="File folder"
          kb={null}
          cloud
        />
      ))}
      {FILES.map((file, index) => (
        <Row
          key={file.name}
          palette={palette}
          index={FOLDERS.length + index}
          folder={false}
          name={file.name}
          stamp={modifiedStamp(file.at, today)}
          type={file.type}
          kb={file.kb}
          cloud={!file.downloaded}
        />
      ))}
      <div
        style={{
          marginTop: 'auto',
          height: 24,
          display: 'flex',
          alignItems: 'center',
          padding: '0 12px',
          fontSize: 12,
          color: palette.secondary,
        }}
      >
        {items} items
      </div>
    </div>
  )
}

function ExplorerWindow({
  palette,
  finderName,
  today,
}: {
  palette: Palette
  finderName: string
  today: Date
}) {
  return (
    <div
      style={{
        position: 'absolute',
        left: 36,
        top: 22,
        width: 728,
        height: 432,
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 8,
        background: palette.body,
        boxShadow: `0 0 0 1px ${palette.edge}, 0 26px 64px rgba(0,0,0,0.45)`,
        overflow: 'hidden',
        fontFamily: FONT,
      }}
    >
      <TitleBar palette={palette} finderName={finderName} />
      <AddressRow palette={palette} finderName={finderName} />
      <CommandBar palette={palette} />
      <div style={{ flex: '1 1 auto', minHeight: 0, display: 'flex' }}>
        <NavigationPane palette={palette} finderName={finderName} />
        <Listing palette={palette} today={today} />
      </div>
    </div>
  )
}

export function ExplorerMock({ finderName }: { finderName: string }) {
  // File Explorer follows the system's appearance, so the mock of it does too.
  const palette = useLightAppearance() ? LIGHT : DARK
  // The library's entries are dated today and yesterday, whenever this is shown.
  const [today] = useState(() => new Date())
  return (
    <div
      data-testid="explorer-mock"
      role="img"
      aria-label={`A PC's screen: the Sia Storage icon in the notification area, and a File Explorer window open on ${finderName}`}
      style={{
        width: SCREEN.width * SCALE,
        height: SCREEN.height * SCALE,
        borderRadius: 10,
        overflow: 'hidden',
        boxShadow: '0 0 0 1px rgba(255,255,255,0.10), 0 16px 40px rgba(0,0,0,0.35)',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: SCREEN.width,
          height: SCREEN.height,
          transform: `scale(${SCALE})`,
          transformOrigin: 'top left',
          fontFamily: FONT,
          // A wallpaper in the manner of Windows 11's: a soft bloom of light
          // over deep blue.
          background: [
            'radial-gradient(55% 60% at 50% 62%, rgba(140,200,255,0.75) 0%, rgba(140,200,255,0) 70%)',
            'radial-gradient(90% 80% at 50% 100%, #2f6fd0 0%, rgba(47,111,208,0) 70%)',
            'linear-gradient(180deg, #0d2a66 0%, #123d8e 55%, #1b56b5 100%)',
          ].join(', '),
        }}
      >
        <ExplorerWindow palette={palette} finderName={finderName} today={today} />
        <Taskbar palette={palette} today={today} />
      </div>
    </div>
  )
}
