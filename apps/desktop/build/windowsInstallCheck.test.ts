import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  dataDirFor,
  errorLines,
  fatalLine,
  packageOf,
  refusal,
  reportEarlyExit,
  unmet,
  UP,
} from './windowsInstallCheck'
import { squirrelPackageName, windowsReleaseFiles } from './win32'

/**
 * One line as `formatPlainLog` in packages/logger writes it: a local date
 * and time with a space between them, the level padded to five characters,
 * `[device][account] ` when the entry carries a device, then the scope.
 */
function line(
  level: 'info' | 'error',
  scope: string,
  message: string,
  data: Record<string, string | number | boolean> = {},
  device?: string,
): string {
  const pairs = Object.entries(data).map(([key, value]) => `${key}=${value}`)
  const context = device ? `[${device}][--------] ` : ''
  const text = [message, ...pairs].join(' ')
  return `2026-12-11 10:00:00.000 ${level.toUpperCase().padEnd(5)} ${context}[${scope}] ${text}`
}

const logs = (desktop: string[] = [], provider: string[] = [], daemon: string[] = []) => ({
  'desktop.log': desktop.join('\n'),
  'provider.log': provider.join('\n'),
  'daemon.log': daemon.join('\n'),
})

const UP_DESKTOP = [
  line('info', 'app', 'tray_ready'),
  line('info', 'daemon', 'attached', { state: 'running', owned: true }),
  line('info', 'mount', 'state', { state: 'mounted' }),
  line('info', 'app', 'subscribed'),
]
const UP_PROVIDER = [
  line('info', 'provider', 'serving', {
    root: 'C:\\Users\\a\\Sia Storage Beta',
    mountId: 'sia-beta',
  }),
]
const UP_DAEMON = [line('info', 'daemon', 'started', { pid: 1, build: 'b', startedBy: 'desktop' })]

describe('the install check', () => {
  it('reads the package id from the full package the build names', () => {
    for (const version of ['0.0.3-rc.2', '1.2.0']) {
      const { nupkg } = windowsReleaseFiles('Sia Storage Beta', version)
      expect(packageOf(nupkg)).toBe(squirrelPackageName('Sia Storage Beta'))
    }
    expect(() => packageOf('Sia-Storage-Beta-0.0.3-x64-setup.exe')).toThrow()
  })

  it("puts the shipping app's library in .sia and the others' beside it", () => {
    expect(dataDirFor('C:\\h', 'sia.storage.desktop')).toBe(join('C:\\h', '.sia'))
    expect(dataDirFor('C:\\h', 'sia.storage.desktop.beta')).toBe(join('C:\\h', '.sia-beta'))
    expect(dataDirFor('C:\\h', 'something.else')).toBe(join('C:\\h', '.sia-dev'))
  })

  it('refuses a PC with a CLI library in .sia and no app installed', () => {
    const home = 'C:\\h'
    const has =
      (...paths: string[]) =>
      (path: string) =>
        paths.includes(path)
    const app = ['sia.storage.desktop', 'Sia Storage'] as const
    expect(refusal(home, ...app, has(join(home, '.sia')))).toContain('.sia')
    expect(refusal(home, ...app, has(join(home, 'Sia Storage')))).toContain('Sia Storage')
    expect(refusal(home, ...app, has(join(home, '.sia-beta')))).toBeNull()
    expect(
      refusal(home, 'sia.storage.desktop.beta', 'Sia Storage Beta', has(join(home, '.sia'))),
    ).toBeNull()
  })

  it('fails when the app exits after coming up, but not once the uninstall begins', () => {
    const failures: string[] = []
    const early = new EventEmitter()
    reportEarlyExit(early, (m) => failures.push(m))
    early.emit('exit', 1)
    expect(failures).toEqual(['The app exited with 1 before the uninstall'])

    const late = new EventEmitter()
    const stop = reportEarlyExit(late, (m) => failures.push(m))
    stop()
    late.emit('exit', 0)
    expect(failures).toHaveLength(1)
  })

  it('counts the app up only once every expected line is there', () => {
    expect(unmet(logs(UP_DESKTOP, UP_PROVIDER, UP_DAEMON))).toEqual([])
    expect(unmet(logs(UP_DESKTOP, [], UP_DAEMON)).map((e) => e.log)).toEqual(['provider.log'])
    expect(unmet(logs())).toHaveLength(UP.length)
  })

  it('stops waiting on a mount failure, but not on a folder still starting', () => {
    const exited = line('error', 'mount', 'provider_exited', { code: 1, startingAgainInMs: 1000 })
    expect(fatalLine(logs([...UP_DESKTOP, exited]))).toContain('provider_exited')
    const failed = line('info', 'mount', 'state', { state: 'error' })
    expect(fatalLine(logs([failed]))).toContain('state=error')
    const starting = line('info', 'mount', 'state', { state: 'starting' })
    expect(fatalLine(logs([starting]))).toBeNull()
    const late = UP_DESKTOP.map((l) => (l.includes('state=mounted') ? starting : l))
    expect(unmet(logs(late, UP_PROVIDER, UP_DAEMON))).toEqual([])
    expect(fatalLine(logs(UP_DESKTOP, UP_PROVIDER, UP_DAEMON))).toBeNull()
  })

  it('reports error lines from each of the three logs, but not a failed release check', () => {
    const errors = errorLines(
      logs(
        [
          ...UP_DESKTOP,
          line('error', 'app', 'stale_provider_socket', { socket: 'x' }),
          line('error', 'updates', 'check_failed', { error: 'Error: rate limited' }),
          line('error', 'updates', 'unordered_version', { version: '1.0' }),
        ],
        [...UP_PROVIDER, line('error', 'provider', 'pass_failed', { error: 'Error: no' })],
        [...UP_DAEMON, line('error', 'sync', 'failed', {}, 'd')],
      ),
    )
    expect(errors.map((e) => e.split(':')[0])).toEqual([
      'desktop.log',
      'desktop.log',
      'provider.log',
      'daemon.log',
    ])
    expect(errors.join('\n')).not.toContain('check_failed')
    expect(errorLines(logs(UP_DESKTOP, UP_PROVIDER, UP_DAEMON))).toEqual([])
  })

  // The workflow runs it with no packages installed.
  it('imports nothing but Node and Bun', () => {
    const source = readFileSync(join(import.meta.dir, 'windowsInstallCheck.ts'), 'utf8')
    const imports = [
      ...source.matchAll(/\bfrom\s+'([^']+)'/g),
      ...source.matchAll(/^import\s+'([^']+)'/gm),
      ...source.matchAll(/\bimport\(\s*'([^']+)'/g),
    ].map((m) => m[1])
    expect(imports.length).toBeGreaterThan(0)
    for (const name of imports) expect(name).toMatch(/^(node:|bun$)/)
  })
})
