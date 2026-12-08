import { describe, expect, it, mock } from 'bun:test'

/*
 * Which icon files the Windows and Linux chrome hands Electron, which loads
 * .ico files only on Windows. The package's test script runs this file in a
 * bun process of its own, for the reason `updates.test.ts` gives.
 */

const loaded: string[] = []
const menus: unknown[] = []
mock.module('electron', () => ({
  Menu: { setApplicationMenu: (menu: unknown) => menus.push(menu) },
  nativeImage: {
    createFromPath: (path: string) => {
      loaded.push(path)
      return {}
    },
  },
  nativeTheme: { shouldUseDarkColors: false },
}))
let variant = 'beta'
mock.module('../paths', () => ({ buildVariant: () => variant }))

const { standardChrome } = await import('./standardChrome')

function on(platform: NodeJS.Platform, run: () => void): void {
  const real = process.platform
  Object.defineProperty(process, 'platform', { value: platform })
  try {
    run()
  } finally {
    Object.defineProperty(process, 'platform', { value: real })
  }
}

describe('the Windows and Linux icons', () => {
  it("are the build's .ico files on Windows", () => {
    on('win32', () => {
      expect(standardChrome.mainWindow().icon).toEndWith('/assets/icons/windows-beta.ico')
      expect(standardChrome.popover().icon).toEndWith('/assets/icons/windows-beta.ico')
      standardChrome.trayImage()
      expect(loaded.at(-1)).toEndWith('/assets/icons/windows-tray-beta.ico')
    })
  })

  it('leave the windows no icon and give the tray the PNG on Linux', () => {
    on('linux', () => {
      expect(standardChrome.mainWindow().icon).toBeUndefined()
      expect(standardChrome.popover().icon).toBeUndefined()
      standardChrome.trayImage()
      expect(loaded.at(-1)).toEndWith('/assets/tray-Template.png')
    })
  })
})

describe('the app menu', () => {
  it('is removed on Windows, so Alt no longer opens Reload and Toggle Developer Tools', () => {
    on('win32', () => standardChrome.applicationMenu())
    expect(menus).toEqual([null])
  })

  it('is kept in dev and test builds on Windows, for its Developer Tools shortcut', () => {
    menus.length = 0
    variant = 'dev'
    try {
      on('win32', () => standardChrome.applicationMenu())
    } finally {
      variant = 'beta'
    }
    expect(menus).toEqual([])
  })

  it("keeps Electron's on Linux", () => {
    menus.length = 0
    on('linux', () => standardChrome.applicationMenu())
    expect(menus).toEqual([])
  })
})

describe('the tray icon press', () => {
  it('takes the focus from the popover on Windows only', () => {
    on('win32', () => expect(standardChrome.trayPressBlursPopover).toBe(true))
    on('linux', () => expect(standardChrome.trayPressBlursPopover).toBe(false))
  })
})
