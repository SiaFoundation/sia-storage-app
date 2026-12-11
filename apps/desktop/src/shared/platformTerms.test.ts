import { describe, expect, it } from 'bun:test'
import { platformTerms } from './platformTerms'

describe('platform terms', () => {
  it('puts the Windows icon in the notification area and says where Windows 11 hides it', () => {
    const terms = platformTerms('win32')
    expect(terms.iconArea).toBe('notification area')
    expect(terms.iconHint).toContain('^ arrow')
  })

  it('gives the Mac no hint, since its menu bar shows the icon', () => {
    expect(platformTerms('darwin').iconHint).toBeUndefined()
    expect(platformTerms('darwin').iconSettings).toBeUndefined()
  })

  it('names the Windows setting that brings the icon out from behind the ^ arrow', () => {
    const terms = platformTerms('win32')
    expect(terms.iconHint).toContain('taskbar settings')
    expect(terms.iconSettings).toBe('Open taskbar settings')
  })

  it("names each system's own settings page for login items", () => {
    expect(platformTerms('darwin').loginItemTurnedOff).toContain('General > Login Items')
    expect(platformTerms('win32').loginItemTurnedOff).toContain('Apps > Startup')
    expect(platformTerms('win32').loginItemRefused).not.toContain('macOS')
  })

  it('blames macOS for a folder it refused, and never blames Windows for the provider failing', () => {
    expect(platformTerms('darwin').folderFailed).toBe('macOS could not add the folder')
    const windows = platformTerms('win32')
    expect(windows.folderFailed).toBe('Sia Storage could not connect the folder')
    expect(`${windows.folderFailed} ${windows.folderFailedHelp}`).not.toContain('Windows')
    expect(windows.folderFailedHelp).toContain('Open Logs')
  })

  it("draws each platform's own file manager, and none where the app has no drawing of it", () => {
    expect(platformTerms('darwin').folderArt).toBe('finder')
    expect(platformTerms('win32').folderArt).toBe('explorer')
    expect(platformTerms('linux').folderArt).toBeNull()
  })
})
