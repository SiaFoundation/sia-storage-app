import { afterAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

// Set before the imports: the logger fixes its file path when it loads, and
// without this it would write into a real library directory.
const inheritedDataDir = process.env.SIA_DATA_DIR
const dir = mkdtempSync(join(tmpdir(), 'desktop-squirrel-'))
process.env.SIA_DATA_DIR = dir

mock.module('electron', () => ({
  app: { getName: () => 'sia.storage.desktop.dev', isPackaged: false },
}))

const {
  copyRemover,
  FOLDER_TEARDOWN_RECORD,
  psQuoted,
  removePackageLaterScript,
  runOutlivingRun,
  runSquirrelEvent,
  squirrelEvent,
  squirrelInstall,
} = await import('./squirrel')
const { log } = await import('./log')
const { TEARDOWN_RECORD } = await import('../../native/windows/provider/folder')

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  if (inheritedDataDir === undefined) delete process.env.SIA_DATA_DIR
  else process.env.SIA_DATA_DIR = inheritedDataDir
})

// Windows paths, joined by hand so the tests read the same on macOS.
const ROOT = 'C:\\Users\\pat\\AppData\\Local\\SiaStorage'
const APP_EXE = `${ROOT}\\app-1.2.0\\SiaStorage.exe`
const install = {
  root: ROOT,
  updateExe: `${ROOT}\\Update.exe`,
  exeName: 'SiaStorage.exe',
  launcher: `${ROOT}\\SiaStorage.exe`,
}

/** Steps that record the order they ran in. */
function recordingSteps() {
  const ran: string[] = []
  return {
    ran,
    steps: {
      update: async (args: string[]) => {
        ran.push(`update ${args.join(' ')}`)
      },
      removeLoginItem: () => {
        ran.push('removeLoginItem')
      },
      removeFolder: async () => {
        ran.push('removeFolder')
        return 'done' as const
      },
      removePackageLater: async () => {
        ran.push('removePackageLater')
      },
      copyRemover: async () => {
        ran.push('copyRemover')
      },
    },
  }
}

describe('where Squirrel installed the app', () => {
  // Built with node:path, as `squirrelInstall` splits them, so they hold on
  // Windows and on the Mac running the suite alike.
  const root = join(sep, 'Users', 'pat', 'AppData', 'Local', 'SiaStorage')
  const exe = join(root, 'app-1.2.0', 'SiaStorage.exe')

  it('finds Update.exe in the folder above the version folder', () => {
    const found = squirrelInstall(exe, (path) => path.endsWith('Update.exe'))
    expect(found).toEqual({
      root,
      updateExe: join(root, 'Update.exe'),
      exeName: 'SiaStorage.exe',
      launcher: join(root, 'SiaStorage.exe'),
    })
  })

  it('finds none for a copy outside a version folder, such as a build folder', () => {
    expect(
      squirrelInstall(join(sep, 'build', 'Sia Storage', 'SiaStorage.exe'), () => true),
    ).toBeNull()
  })

  it('finds none when the folder above has no Update.exe', () => {
    expect(squirrelInstall(exe, () => false)).toBeNull()
  })
})

describe('the event Squirrel started the app for', () => {
  it('reads the event from the first argument, ahead of the version', () => {
    expect(squirrelEvent([APP_EXE, '--squirrel-install', '1.2.0'])).toBe('install')
    expect(squirrelEvent([APP_EXE, '--squirrel-updated', '1.2.1'])).toBe('updated')
    expect(squirrelEvent([APP_EXE, '--squirrel-uninstall', '1.2.1'])).toBe('uninstall')
    expect(squirrelEvent([APP_EXE, '--squirrel-obsolete', '1.2.0'])).toBe('obsolete')
  })

  it('reads an ordinary launch, the first run after install among them, as none', () => {
    expect(squirrelEvent([APP_EXE])).toBeNull()
    expect(squirrelEvent([APP_EXE, '--squirrel-firstrun'])).toBeNull()
    expect(squirrelEvent([APP_EXE, '--opened-at-login'])).toBeNull()
  })
})

describe('what each event does', () => {
  it('puts the shortcut in the Start menu on install and on every update', async () => {
    for (const event of ['install', 'updated'] as const) {
      const { ran, steps } = recordingSteps()
      await runSquirrelEvent(event, install, steps)
      expect(ran).toEqual(['update --createShortcut=SiaStorage.exe --shortcut-locations=StartMenu'])
    }
  })

  it('on uninstall removes the login item, starts the cleanup, the copy and the shortcut removal, and takes the File Explorer folder down last', async () => {
    const { ran, steps } = recordingSteps()
    await runSquirrelEvent('uninstall', install, steps)
    expect(ran).toEqual([
      'removeLoginItem',
      'removePackageLater',
      'copyRemover',
      'update --removeShortcut=SiaStorage.exe',
      'removeFolder',
    ])
  })

  it('logs each step that fails and still lets the cleanup start', async () => {
    // The uninstall run exits as soon as runSquirrelEvent resolves, which
    // ends the PowerShell still starting the cleanup.
    let started = false
    const { steps } = recordingSteps()
    const failed: unknown[] = []
    const error = spyOn(log, 'error').mockImplementation((_scope, event, fields) => {
      if (event === 'step_failed') failed.push(fields?.step)
    })
    const uninstalled: unknown[] = []
    const info = spyOn(log, 'info').mockImplementation((_scope, event, fields) => {
      if (event === 'uninstalled') uninstalled.push(fields)
    })
    try {
      await runSquirrelEvent('uninstall', install, {
        ...steps,
        removeLoginItem: () => {
          throw new Error('registry refused')
        },
        removeFolder: async () => {
          throw new Error("ENOENT: no such file or directory, open 'provider.log'")
        },
        copyRemover: async () => {
          throw new Error('disk full')
        },
        update: async () => {
          throw new Error('Update.exe would not start')
        },
        removePackageLater: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
          started = true
        },
      })
    } finally {
      error.mockRestore()
      info.mockRestore()
    }
    expect(started).toBe(true)
    expect(failed.sort()).toEqual([
      'copy_remover',
      'remove_folder',
      'remove_login_item',
      'remove_shortcut',
    ])
    expect(uninstalled).toEqual([{ folder: 'failed' }])
  })

  it('runs the cleanup start, the copy and the shortcut removal alongside the teardown, so none shortens it', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const ran: string[] = []
    // Each holds until the teardown starts, which a run that waited on them
    // first would never reach.
    await runSquirrelEvent('uninstall', install, {
      update: async () => {
        ran.push('update')
        await held
      },
      removeLoginItem: () => {},
      removePackageLater: async () => {
        ran.push('removePackageLater')
        await held
      },
      copyRemover: async () => {
        ran.push('copyRemover')
        await held
      },
      removeFolder: async () => {
        ran.push('removeFolder')
        release()
        return 'done' as const
      },
    })
    expect(ran).toEqual(['removePackageLater', 'copyRemover', 'update', 'removeFolder'])
  })

  it('does nothing for a version Squirrel replaced', async () => {
    const { ran, steps } = recordingSteps()
    await runSquirrelEvent('obsolete', install, steps)
    expect(ran).toEqual([])
  })
})

describe('copying the provider out of the package folder', () => {
  it('empties the folder, then copies the runtime, the shim and the script last', async () => {
    const ran: string[] = []
    await copyRemover(
      join(sep, 'app', 'bun.exe'),
      join(sep, 'app', 'provider.js'),
      join(sep, 'tmp', 'copy'),
      {
        rm: async (path) => {
          ran.push(`rm ${path}`)
        },
        mkdir: async (path) => {
          ran.push(`mkdir ${path}`)
          return undefined
        },
        copyFile: async (from, to) => {
          ran.push(`copy ${from} ${to}`)
        },
      },
    )
    const p = (...parts: string[]) => join(sep, ...parts)
    expect(ran).toEqual([
      `rm ${p('tmp', 'copy')}`,
      `mkdir ${p('tmp', 'copy')}`,
      `copy ${p('app', 'bun.exe')} ${p('tmp', 'copy', 'bun.exe')}`,
      `copy ${p('app', 'shim.c')} ${p('tmp', 'copy', 'shim.c')}`,
      `copy ${p('app', 'provider.js')} ${p('tmp', 'copy', 'provider.js')}`,
    ])
  })
})

describe('quoting for PowerShell', () => {
  it('doubles every single quote PowerShell ends a string at, typographic ones too', () => {
    expect(psQuoted("o'neil")).toBe("'o''neil'")
    expect(psQuoted('a\u2018b\u2019c\u201ad\u201be')).toBe(
      "'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'",
    )
  })
})

describe('removing what Squirrel leaves behind', () => {
  it('has WMI start a hidden command that waits, then deletes the folders once Squirrel marked the package dead', () => {
    const settings = 'C:\\Users\\pat\\AppData\\Roaming\\sia.storage.desktop'
    const script = removePackageLaterScript(`${ROOT}\\`, { alsoRemove: [settings] })

    expect(script).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create')
    expect(script).toContain('ShowWindow = [uint16]0')
    expect(script).toContain(
      `CommandLine = 'cmd.exe /d /c ping -n 21 127.0.0.1 >nul & (if exist "${ROOT}\\.dead" (rd /s /q "${ROOT}" & rd /s /q "${settings}"))'`,
    )
  })

  it('deletes the File Explorer folder only if it is empty', () => {
    const folder = 'C:\\Users\\pat\\Sia Storage'
    const script = removePackageLaterScript(ROOT, { removeIfEmpty: [folder] })
    expect(script).toContain(`rd /s /q "${ROOT}" & rd "${folder}"))'`)
  })

  it('deletes the library only if no live process holds its lock and the File Explorer folder is gone or being torn down', () => {
    const library = 'C:\\Users\\pat\\.sia'
    const folder = 'C:\\Users\\pat\\Sia Storage'
    const script = removePackageLaterScript(ROOT, {
      removeIfEmpty: [folder],
      library: { path: library, folder },
    })!
    const encoded =
      /rd "C:\\Users\\pat\\Sia Storage" & \(powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+) && rd \/s \/q "C:\\Users\\pat\\\.sia"\)/.exec(
        script,
      )
    expect(encoded).not.toBeNull()
    const check = Buffer.from(encoded![1]!, 'base64').toString('utf16le')
    expect(check).toContain("Get-Content -LiteralPath 'C:\\Users\\pat\\.sia\\daemon.lock'")
    expect(check).toContain(
      'if ($owner -and (Get-Process -Id $owner -ErrorAction SilentlyContinue)) { exit 1 }',
    )
    expect(check).toContain(
      "if ((Test-Path -LiteralPath 'C:\\Users\\pat\\Sia Storage') -and -not (Test-Path -LiteralPath 'C:\\Users\\pat\\Sia Storage\\.sia-storage-teardown')) { exit 1 }",
    )
  })

  it('first finishes the folder teardown from the copied provider, checks the package is still uninstalled, and deletes the copy last either way', () => {
    const copy = 'C:\\Users\\pat\\AppData\\Local\\Temp\\SiaStorage-remover'
    const folder = 'C:\\Users\\pat\\Sia Storage'
    const script = removePackageLaterScript(ROOT, {
      removeIfEmpty: [folder],
      remover: {
        dir: copy,
        runtime: `${copy}\\Sia Storage Sync.exe`,
        script: `${copy}\\provider.js`,
        folder,
        mountId: 'sia',
        dataDir: "C:\\Users\\o'neil\\.sia\\",
      },
    })!
    const shape =
      /ping -n 21 127\.0\.0\.1 >nul & \(if exist "(.+?)\\\.dead" \(powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)\)\) & \(if exist "(.+?)\\\.dead" \(rd \/s \/q "(.+?)" & rd "(.+?)"\)\) & \(for \/l %i in \(1,1,10\) do if exist "(.+?)" \(rd \/s \/q "\6" 2>nul & if exist "\6" ping -n 3 127\.0\.0\.1 >nul\)\)'; ProcessStartupInformation/.exec(
        script,
      )
    expect(shape).not.toBeNull()
    expect([shape![1], shape![3], shape![4], shape![5], shape![6]]).toEqual([
      ROOT,
      ROOT,
      ROOT,
      folder,
      copy,
    ])
    const remover = Buffer.from(shape![2]!, 'base64').toString('utf16le')
    expect(remover.split('\n')).toEqual([
      `if (-not (Test-Path -LiteralPath '${copy}\\provider.js')) { exit 0 }`,
      "$env:SIA_DATA_DIR = 'C:\\Users\\o''neil\\.sia'",
      `$p = Start-Process -FilePath '${copy}\\Sia Storage Sync.exe' -ArgumentList '"${copy}\\provider.js" remove "${folder}" "sia"' -WindowStyle Hidden -RedirectStandardOutput '${copy}\\remove.out' -PassThru`,
      '$size = -1',
      '$quiet = [Diagnostics.Stopwatch]::StartNew()',
      'while (-not $p.WaitForExit(1000)) {',
      `  if (-not (Test-Path -LiteralPath '${ROOT}\\.dead')) { break }`,
      `  $now = (Get-Item -LiteralPath '${copy}\\remove.out' -ErrorAction SilentlyContinue).Length`,
      '  if ($now -ne $size) { $size = $now; $quiet.Restart() } elseif ($quiet.ElapsedMilliseconds -ge 120000) { break }',
      '}',
      'if (-not $p.HasExited) { taskkill.exe /t /f /pid $p.Id | Out-Null }',
    ])
  })

  it('names the record the provider writes before its teardown', () => {
    expect(FOLDER_TEARDOWN_RECORD).toBe(TEARDOWN_RECORD)
  })

  it('starts nothing for a folder with a % in its name, which cmd would expand', () => {
    expect(removePackageLaterScript('C:\\Users\\100%\\AppData\\Local\\SiaStorage')).toBeNull()
    expect(
      removePackageLaterScript(ROOT, {
        library: { path: 'C:\\Users\\100%\\.sia', folder: 'C:\\Users\\pat\\Sia Storage' },
      }),
    ).toBeNull()
    const copy = 'C:\\Users\\100%\\AppData\\Local\\Temp\\SiaStorage-remover'
    expect(
      removePackageLaterScript(ROOT, {
        remover: {
          dir: copy,
          runtime: `${copy}\\bun.exe`,
          script: `${copy}\\provider.js`,
          folder: 'C:\\Users\\pat\\Sia Storage',
          mountId: 'sia',
          dataDir: 'C:\\Users\\pat\\.sia',
        },
      }),
    ).toBeNull()
  })

  it('quotes a profile folder with an apostrophe in its name', () => {
    expect(removePackageLaterScript("C:\\Users\\o'neil\\AppData\\Local\\SiaStorage")).toContain(
      `rd /s /q "C:\\Users\\o''neil\\AppData\\Local\\SiaStorage"))'`,
    )
  })
})

describe('running a program that outlives the uninstall run', () => {
  it('runs it from a second, detached instance of the executable, in the process group that instance leads, and waits for it', async () => {
    const marker = join(dir, 'ran-from-detached-copy')
    // The instance is detached, so it leads a process group of its own,
    // which the program it starts joins.
    await runOutlivingRun([
      'sh',
      '-c',
      `[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$PPID" ] && touch '${marker}'`,
    ])
    expect(existsSync(marker)).toBe(true)
  })
})
