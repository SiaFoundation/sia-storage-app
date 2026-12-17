import { describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'node:events'

/*
 * Which windows open once a quit has begun, and where they open and at what
 * size, against a stand-in for Electron's BrowserWindow that records each one
 * built. The module keeps its windows between tests, so they run in order.
 *
 * The package's test script runs this file in a bun process of its own, for
 * the reason `updates.test.ts` gives: another file's Electron mock, linked
 * first, has no BrowserWindow.
 */

/**
 * How many pixels Electron adds to a window's size when it moves or sizes one.
 * On Windows at a fractional display scale it rounds a window up, so the size
 * read back is larger than the one set.
 */
let movingRoundsUp = 0
/** Electron rounds a window only at a fractional display scale. */
const scale = () => (movingRoundsUp > 0 ? 1.25 : 1)

class FakeWindow extends EventEmitter {
  destroyed = false
  visible = false
  /** The main window gets a title bar from the OS, the frameless popover none. */
  readonly titleBar: number
  content: { width: number; height: number }
  /** The top left corner of the window, title bar included. */
  position = { x: 0, y: 200 }
  constructor(options: { frame?: boolean; width?: number; height?: number }) {
    super()
    this.titleBar = options.frame === false ? 0 : 30
    this.content = { width: options.width ?? 320, height: options.height ?? 320 }
  }
  /** Electron throws on any call to a destroyed window. */
  private alive = () => {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
  }
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => {},
    send: () => {},
    isDevToolsOpened: () => false,
  })
  isDestroyed = () => this.destroyed
  isMinimized = () => (this.alive(), false)
  isVisible = () => (this.alive(), this.visible)
  isFocused = () => (this.alive(), this.visible)
  show = () => (this.alive(), (this.visible = true))
  hide = () => (this.alive(), (this.visible = false))
  focus = () => this.alive()
  close = () => this.alive()
  loadFile = async () => {}
  loadURL = async () => {}
  getSize = () => [this.content.width, this.content.height + this.titleBar]
  getContentSize = () => [this.content.width, this.content.height]
  getBounds = () => ({ ...this.position, width: this.content.width, height: this.getSize()[1] })
  getContentBounds = () => ({
    x: this.position.x,
    y: this.position.y + this.titleBar,
    ...this.content,
  })
  setContentSize = (width: number, height: number) => {
    this.content = { width, height }
  }
  setContentBounds = (bounds: { x: number; y: number; width: number; height: number }) => {
    this.position = { x: bounds.x, y: bounds.y - this.titleBar }
    this.content = {
      width: bounds.width + movingRoundsUp,
      height: bounds.height + movingRoundsUp,
    }
  }
  setPosition = (x: number, y: number) => {
    this.position = { x, y }
    this.content.width += movingRoundsUp
  }
  /** Electron emits 'closed' for a destroyed window, and runs no close handler. */
  destroy = () => {
    this.destroyed = true
    this.emit('closed')
  }
}

const built: FakeWindow[] = []
let workArea = { x: 0, y: 0, width: 1440, height: 900 }
/** Set where the window overlaps another display than the point asked about. */
let matchingArea: typeof workArea | null = null

mock.module('electron', () => ({
  app: { dock: { show: async () => {}, hide: () => {} } },
  BrowserWindow: class {
    constructor(options: { frame?: boolean; width?: number; height?: number }) {
      const window = new FakeWindow(options)
      built.push(window)
      return window
    }
    static getAllWindows = () => built.filter((window) => !window.destroyed)
    static fromWebContents = (contents: unknown) =>
      built.find((window) => window.webContents === contents) ?? null
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => ({ workArea, scaleFactor: scale() }),
    getDisplayMatching: () => ({ workArea: matchingArea ?? workArea, scaleFactor: scale() }),
  },
  shell: { openExternal: async () => {} },
}))
mock.module('./log', () => ({ log: { info: () => {}, error: () => {} } }))
/** Stands in for Windows, where pressing the tray icon blurs the popover. */
let trayPressBlurs = false
mock.module('./platform', () => ({
  windowChrome: () => ({
    mainWindow: () => ({}),
    popover: () => ({}),
    windowShown: () => {},
    windowsHidden: () => {},
    trayImage: () => ({}),
    get trayPressBlursPopover() {
      return trayPressBlurs
    },
  }),
}))

const {
  beginQuit,
  cancelQuit,
  destroyAllWindows,
  hideMainWindow,
  hidePopover,
  layoutMainWindow,
  resizeToContent,
  showMainWindow,
  togglePopover,
} = await import('./windows')

const TRAY = { x: 100, y: 0, width: 22, height: 22 }

describe('windows once a quit has begun', () => {
  it('opens the main window and the popover before any quit', () => {
    showMainWindow()
    togglePopover(TRAY)
    expect(built).toHaveLength(2)
  })

  it('opens no window after an update install has destroyed them all', async () => {
    // What Restart does before handing over to Squirrel.
    beginQuit()
    await destroyAllWindows()
    expect(built.every((window) => window.destroyed)).toBe(true)

    // The update notification's click also activates the app, which asks
    // for the main window, and the tray can still be clicked.
    showMainWindow()
    togglePopover(TRAY)
    expect(built).toHaveLength(2)
  })

  it('touches no destroyed window and opens new ones after an install fails', () => {
    cancelQuit()

    // What a right-click on the tray and a closed window call first.
    expect(() => hidePopover()).not.toThrow()
    expect(() => hideMainWindow()).not.toThrow()

    showMainWindow()
    togglePopover(TRAY)
    expect(built).toHaveLength(4)
    expect(built.slice(2).every((window) => !window.destroyed)).toBe(true)
  })
})

describe('the main window sized to its page', () => {
  it('is no taller than the work area leaves room for, title bar included, and moves up into it', () => {
    showMainWindow()
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    workArea = { x: 0, y: 0, width: 1024, height: 600 }

    resizeToContent(window.webContents as never, 700)

    expect(window.getContentSize()).toEqual([400, 570])
    expect(window.getBounds().y).toBe(0)
  })

  it('takes the height its page asked for once moved to a taller display', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    workArea = { x: 0, y: 0, width: 1440, height: 900 }

    window.emit('moved')

    expect(window.getContentSize()).toEqual([400, 700])
  })

  it('narrows onboarding to a screen narrower than it, and keeps it on that screen', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    // 1024 by 768 at 125%.
    workArea = { x: 0, y: 0, width: 820, height: 567 }
    try {
      layoutMainWindow(window.webContents as never, 'onboarding')

      const { x, width } = window.getBounds()
      expect(width).toBe(820)
      expect(x).toBe(0)
    } finally {
      layoutMainWindow(window.webContents as never, 'status')
      workArea = { x: 0, y: 0, width: 1440, height: 900 }
    }
  })

  it('fits inside a screen narrower and shorter than it when its size reads back larger', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    // 1024 by 768 at 125%.
    workArea = { x: 0, y: 0, width: 820, height: 567 }
    movingRoundsUp = 1
    try {
      layoutMainWindow(window.webContents as never, 'onboarding')
      resizeToContent(window.webContents as never, 720)

      const { x, y, width, height } = window.getBounds()
      expect(x).toBeGreaterThanOrEqual(0)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(x + width).toBeLessThanOrEqual(820)
      expect(y + height).toBeLessThanOrEqual(567)
    } finally {
      movingRoundsUp = 0
      layoutMainWindow(window.webContents as never, 'status')
      workArea = { x: 0, y: 0, width: 1440, height: 900 }
      resizeToContent(window.webContents as never, 700)
    }
  })

  it('stays where the user dragged it, partly off the screen, when its size reads back larger', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    movingRoundsUp = 1
    try {
      resizeToContent(window.webContents as never, 650)
      window.position = { x: 1300, y: 100 }

      window.emit('moved')

      expect(window.position).toEqual({ x: 1300, y: 100 })
    } finally {
      movingRoundsUp = 0
      resizeToContent(window.webContents as never, 700)
    }
  })

  it('opens inside the screen after the display it was on is gone', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    hideMainWindow()
    window.visible = false
    // On a second display, to the right of and below this one.
    window.position = { x: 2000, y: 1200 }

    showMainWindow()

    const { x, y, width, height } = window.getBounds()
    expect(x).toBeGreaterThanOrEqual(0)
    expect(y).toBeGreaterThanOrEqual(0)
    expect(x + width).toBeLessThanOrEqual(1440)
    expect(y + height).toBeLessThanOrEqual(900)
  })

  it('stays where the user dragged it when asked for again while it is showing', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    window.visible = true
    window.position = { x: 1300, y: 100 }

    showMainWindow()

    expect(window.position).toEqual({ x: 1300, y: 100 })
  })

  it('opens no taller than a display shorter than the one it was hidden on', () => {
    const window = built.find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    hideMainWindow()
    window.visible = false
    workArea = { x: 0, y: 0, width: 820, height: 567 }
    try {
      showMainWindow()

      const { y, height } = window.getBounds()
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y + height).toBeLessThanOrEqual(567)
    } finally {
      workArea = { x: 0, y: 0, width: 1440, height: 900 }
    }
  })
})

describe('the popover', () => {
  it('rests on a taskbar at the bottom when its icon is in the overflow panel above it', () => {
    hidePopover()
    workArea = { x: 0, y: 0, width: 1024, height: 720 }

    togglePopover({ x: 790, y: 665, width: 32, height: 32 })

    const popover = [...built].reverse().find((w) => !w.destroyed && w.titleBar === 0)
    if (!popover) throw new Error('no popover')
    expect(popover.getBounds().y + popover.getBounds().height).toBe(720 - 6)
  })

  it('opens at the height its page asked for on a display taller than the last one', () => {
    const popover = [...built].reverse().find((w) => !w.destroyed && w.titleBar === 0)
    if (!popover) throw new Error('no popover')
    workArea = { x: 0, y: 0, width: 1024, height: 400 }
    resizeToContent(popover.webContents as never, 600)
    // The 8px margin from the top and the 6px gap from the tray.
    expect(popover.getContentSize()[1]).toBe(386)
    const { y, height } = popover.getBounds()
    expect(y).toBeGreaterThanOrEqual(0)
    expect(y + height).toBeLessThanOrEqual(400)
    hidePopover()

    workArea = { x: 0, y: 0, width: 1440, height: 900 }
    togglePopover(TRAY)

    expect(popover.getContentSize()[1]).toBe(600)
  })

  it("is capped by the tray's display while it still overlaps the display below", () => {
    const popover = [...built].reverse().find((w) => !w.destroyed && w.titleBar === 0)
    if (!popover) throw new Error('no popover')
    hidePopover()
    workArea = { x: 0, y: 0, width: 1024, height: 360 }
    matchingArea = { x: 0, y: 360, width: 1024, height: 900 }
    try {
      togglePopover(TRAY)
    } finally {
      matchingArea = null
    }

    // The 8px margin from the top and the 6px gap from the tray.
    expect(popover.getContentSize()[1]).toBe(346)
    const { y, height } = popover.getBounds()
    expect(y + height).toBeLessThanOrEqual(360)
  })

  it('keeps its width and stays on the screen however often it opens, when its size reads back larger', () => {
    const popover = [...built].reverse().find((w) => !w.destroyed && w.titleBar === 0)
    if (!popover) throw new Error('no popover')
    workArea = { x: 0, y: 0, width: 820, height: 567 }
    movingRoundsUp = 2
    const widths: number[] = []
    try {
      for (let open = 0; open < 20; open++) {
        hidePopover()
        togglePopover({ x: 780, y: 520, width: 32, height: 40 })
        // The page reports its height again whenever its width changes.
        for (let report = 0; report < 3; report++) {
          resizeToContent(popover.webContents as never, 300 + ((open + report) % 2))
        }
        widths.push(popover.getContentSize()[0])
      }
    } finally {
      movingRoundsUp = 0
      workArea = { x: 0, y: 0, width: 1440, height: 900 }
    }

    // Its 300 plus one rounding, at every open.
    expect(new Set(widths)).toEqual(new Set([302]))
    const { x, width } = popover.getBounds()
    expect(x + width).toBeLessThanOrEqual(820)
  })
})

describe('a tray click while the popover is open', () => {
  const openPopover = () => {
    hidePopover()
    togglePopover(TRAY)
    const popover = [...built].reverse().find((w) => !w.destroyed && w.titleBar === 0)
    if (!popover?.visible) throw new Error('no open popover')
    return popover
  }

  it('closes it on Windows, where the press blurs it first', () => {
    trayPressBlurs = true
    try {
      const popover = openPopover()
      popover.emit('blur')
      togglePopover(TRAY)
      expect(popover.visible).toBe(false)

      togglePopover(TRAY)
      expect(popover.visible).toBe(true)
    } finally {
      trayPressBlurs = false
    }
  })

  it('closes it on Windows when the blur lands after the click, during the account check', () => {
    trayPressBlurs = true
    try {
      const popover = openPopover()
      const clickedAt = Date.now()
      popover.emit('blur')
      togglePopover(TRAY, clickedAt)
      expect(popover.visible).toBe(false)
    } finally {
      trayPressBlurs = false
    }
  })

  it('opens it on Windows for a click well after the popover lost focus elsewhere', () => {
    trayPressBlurs = true
    try {
      const popover = openPopover()
      popover.emit('blur')
      togglePopover(TRAY, Date.now() + 1_000)
      expect(popover.visible).toBe(true)
    } finally {
      trayPressBlurs = false
    }
  })

  it('opens it on macOS straight after a blur, since a tray press there does not blur it', () => {
    const popover = openPopover()
    popover.emit('blur')
    togglePopover(TRAY)
    expect(popover.visible).toBe(true)
  })
})

describe('a main window whose page never reported its height', () => {
  it('keeps its height each time it opens when its size reads back larger', async () => {
    await destroyAllWindows()
    showMainWindow()
    const window = [...built].reverse().find((w) => !w.destroyed && w.titleBar > 0)
    if (!window) throw new Error('no main window')
    // A page that failed to load never reports, so the window is shown once
    // the grace period for its first report runs out.
    window.emit('ready-to-show')
    await Bun.sleep(1_600)

    movingRoundsUp = 1
    const heights: number[] = []
    try {
      for (let open = 0; open < 5; open++) {
        hideMainWindow()
        window.visible = false
        showMainWindow()
        heights.push(window.getContentSize()[1])
      }
    } finally {
      movingRoundsUp = 0
    }

    expect(new Set(heights).size).toBe(1)
  })
})
