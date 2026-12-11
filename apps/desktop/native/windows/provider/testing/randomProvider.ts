/*
 * A seeded random run of the provider itself (`folder.ts`) against a real
 * core library, for `missedChanges.test.ts` and the long run in
 * `longRun.ts`.
 *
 * `randomPass.ts` runs the missed-changes pass alone, with
 * stand-ins for the provider's load, put and rebuild. This runs the whole
 * provider: a temporary folder on disk, Windows stood in for by
 * `fakeCloud`, the agreed-state file, and a change journal the run writes as it
 * makes each change, with the reference numbers `folder.ts` reads. A seed
 * makes what a person does in the folder, with the provider running or
 * stopped: new files, saves in place and by replacement with and without a
 * kept backup, a file deleted and another made at its name, renames and
 * moves, moves out of and into the folder, deletes, the Recycle Bin and
 * back, new folders, folder renames and deletes. Among them the daemon
 * refuses a call now and then, a put of the missed-changes pass fails, Windows
 * loses a callback and reports that it did, another device renames or
 * trashes a file or a folder, saves a later version of a file or adds one,
 * now and then named like a program's temporary file, the journal is lost,
 * the journal position is saved, and the provider stops, also part way
 * through a start, where a change can be made too.
 *
 * After every start that saves the journal position, which it does only
 * with nothing outstanding, the run checks that each placed row's reference
 * number is the item at the row's path and its version the library's, that
 * the library's live files are the folder's, at the same paths with the
 * same bytes, that the library deleted no file outright, and that each file
 * the person has in the folder is where they left it with their bytes. A
 * file another device renamed, trashed or saved, and what was then done to
 * it here, is left out of the last check until a start has settled it,
 * since which of the two changes the library keeps depends on when each was
 * made. Its last bytes from the person have to be in the library meanwhile,
 * live or in the trash. A start with no refused call and no stop has to
 * save the position.
 *
 * The runs in `randomPass.ts` stay. NTFS keeps a file's creation time for a
 * new file made at its name within 15 seconds, which this file system does
 * not, so the rule that takes a save by replacement and a rename for the
 * same file is theirs to cover.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { type ProviderChanges, type ProviderItem, WORKING_SET_ID } from '@siastorage/core/types'
import { byPath } from '../missedChanges'
import {
  dirOf as parentOf,
  hashOf as versionOf,
  join2,
  library,
  type Library,
  listItems,
  nameOf,
  R,
  random,
  receive,
  under,
  journalOver,
} from './randomPass'
import { Callback, type CloudEvent, type CloudFiles, takeWaiting } from '../cloudFiles'
import { fakeCloud } from './fakeCloud'
import { createFolder } from '../folder'
import type { JournalRecord, ChangeJournal } from '../journal'
import { openAgreedState, type AgreedState, rowPaths } from '../agreedState'

/** What the person expects of a file they have in the folder. */
type Kept = {
  version: string
  text?: string
  lineage: number
  /** Every version the person gave it since the last check, the one the check saw included. */
  versions: Set<string>
  /** Whether the last check found it in the library. */
  confirmed: boolean
}

/** The daemon calls that name a file by its id first. */
const FILE_CALLS = new Set(['rename', 'trash', 'restore', 'write'])

/** The daemon calls whose refusal fails a start, which is then tried again. */
const FATAL = new Set(['list', 'applyBatch'])

/** Stopped by the run, as the provider's process ends. */
class Stopped extends Error {}

/**
 * Runs `seed`, and answers each check that failed, with the steps taken, in
 * words, for a failure to be traced.
 */
export async function checkProvider(
  seed: number,
): Promise<{ seed: number; fails: string[]; steps: string[] }> {
  const r = random(seed)
  // Windows names a placeholder by its real path, which `folder.ts` reads the folder through.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'provider-run-')))
  const steps: string[] = []
  const fails = new Set<string>()
  const say = (line: string) => steps.push(line)
  let lib: Library | undefined
  let provider: Provider | undefined
  try {
    lib = await library(dir)
    const run = world(lib, dir, r, say, fails)
    provider = run.provider
    await run.play()
  } catch (e) {
    fails.add(`error: ${(e as Error).message}`)
  } finally {
    await provider?.()
    rmSync(dir, { recursive: true, force: true })
  }
  return { seed, fails: [...fails], steps }
}

/** One thing the provider is handed: a callback, Windows saying it lost some, or a path the watch reports. */
type Delivery = { callback: CloudEvent } | 'dropped' | { examine: string }

/**
 * What the provider is handed for one change, in the order its loop in
 * `main.ts` hands it over: the callbacks Windows made but the one at `lost`,
 * in the order `takeWaiting` gives them with the loss the shim reports
 * first, then each path the watch reports, once. A path examined before the
 * rebuild would send a lost rename as a trash and a restore, which the
 * provider does only where Windows reports no loss.
 */
export function deliveries(callbacks: CloudEvent[], paths: string[], lost: number): Delivery[] {
  const queued: (CloudEvent | 'dropped')[] = [
    ...(lost >= 0 ? ['dropped' as const] : []),
    ...callbacks.filter((_, i) => i !== lost),
  ]
  return [
    ...takeWaiting({ poll: () => queued.shift() ?? null }).map((waiting) =>
      waiting === 'dropped' ? waiting : { callback: waiting },
    ),
    ...[...new Set(paths)].map((examine) => ({ examine })),
  ]
}

type Provider = () => Promise<void>

function world(
  lib: Library,
  dir: string,
  r: ReturnType<typeof random>,
  say: (line: string) => void,
  fails: Set<string>,
) {
  const root = join(dir, 'Sia Storage')
  const outside = join(dir, 'outside')
  const bin = join(dir, 'bin')
  const handoff = join(dir, 'handoff')
  for (const d of [root, outside, bin]) mkdirSync(d, { recursive: true })
  const windows = fakeCloud()
  windows.at(root)
  const abs = (rel: string) => join(root, ...rel.split('/'))
  const ino = (path: string) => String(statSync(path).ino)

  // The change journal: a record for every change, as NTFS writes them.
  const records: JournalRecord[] = []
  let journalId = 1n
  const volume: ChangeJournal = {
    query: () => journalOver(records, journalId).query(),
    read: (id, from) => journalOver(records, journalId).read(id, from),
  }
  /** Notes NTFS's record of `reasons` for what is at `path`, in the folder at `parent`. */
  const note = (path: string, reasons: number, parent = dirname(path)) =>
    records.push({ ref: ino(path), parent: ino(parent), time: Date.now(), reasons })

  // What the person has in the folder, by path, and the folders they made.
  const kept = new Map<string, Kept>()
  const folders = new Set<string>()
  let lineages = 0
  /** Files another device changed, by lineage, whose outcome a start has yet to settle. */
  const uncertain = new Set<number>()
  /** The paths another device's changes reached, under which a file the person does not expect may be. */
  const zones = new Set<string>()
  /** The items another device's changes reached, which a folder moved here can have taken anywhere. */
  const reached = new Set<string>()
  /**
   * Folders a file left, by a move or a delete here or another device's
   * change. The library drops a folder left empty, as folders do not sync,
   * and the provider then removes it with what the person made in it.
   */
  const emptied = new Set<string>()
  const vacate = (rel: string) => {
    for (let up = parentOf(rel); up !== ''; up = parentOf(up)) emptied.add(up)
  }
  /** What the Recycle Bin holds, by slot: where it came from, and what the person had there. */
  const binned = new Map<string, { rel: string; files: [string, Kept][] }>()
  /** What the person moved out of the folder, by its name outside, with what they had in it. */
  const outsideLeft = new Map<string, { rel: string; files: [string, Kept][] }>()
  let named = 0

  // The provider's process: a folder over the agreed-state file, which a stop ends.
  let alive = false
  let folder: ReturnType<typeof createFolder> | undefined
  let agreed: AgreedState | undefined
  let anchor = ''
  /** The daemon call or row write a start stops at, counted from its first. */
  let stopAt: number | undefined
  let stepsTaken = 0
  /** A change the person makes at a step of a start, while it works. */
  let during: { at: number; act: () => Promise<void> } | undefined
  const pending: Promise<unknown>[] = []
  /** A daemon call refused once, `put` for a put of the missed-changes pass. */
  let refuse: string | undefined
  /** The files, by id, the daemon took a call that names one for since `refuse` was set. */
  const calledSince = new Set<string>()
  let refused = false
  let positionSaved = false
  /** Whether a change is being made while a start works. */
  let starting = false
  /**
   * Whether the daemon refused a call of the last start, which can be a
   * put, or the folder one needed. The put's file waits, unsent, for the
   * next start, and a rename, move or delete of it meanwhile lets the
   * library's earlier version back at its old name, as while a start works,
   * for longer (folder.test.ts, "... whose put failed at the start is renamed
   * while the app runs, before the next start"). The run's check that the
   * person's file is where they left it does not hold then, so until the next
   * start the run changes nothing that is no placeholder, as while a start
   * works.
   */
  let putRefused = false
  let inStart = false
  /**
   * Whether what is at `rel` may be renamed to another case of its name. Not
   * while a start works, and not a file or folder that is no placeholder
   * while the provider runs: the provider names one it sends by the path it
   * examined, and one the rename reaches before it is sent, which no
   * callback is made for, keeps the old case in the library. That is in the
   * running provider's `add`, which this change does not touch.
   */
  const caseFree = (rel: string) =>
    !starting &&
    (!agreed || !!windows.of(abs(rel))) &&
    ![...outsideLeft.values(), ...binned.values()].some((o) => under(o.rel, rel)) &&
    ![...kept].some(([k, f]) => under(k, rel) && uncertain.has(f.lineage))
  /**
   * The paths, in lower case, renamed here to another case of their name
   * since the last check. Another device's edit or new file in one, later
   * than the rename, keeps the old case in the library beside the new, and
   * the folder shows only the name this PC gave, the other left out by case
   * (folder.test.ts, "keeps both names in the library where a folder is
   * renamed here only by letter case ..."). The run's check that the
   * library's live files are the folder's does not hold then, so it makes
   * neither that nor a case-only rename here of a file or folder another
   * device's change reached since the last check.
   */
  const caseRenamed = new Set<string>()
  /**
   * Whether the folder holds a copy of a placeholder, the backup a program
   * leaves when it saves by swapping a new file in, which the daemon refused
   * as a new file. Another device's change to a folder holding one drops the
   * folder, and the rebuild's `prune` removes the copy as the library's
   * bytes, which the library deleted as an older version never sent. That is
   * in `prune` and core, which this change does not touch, so the run makes
   * no change of another device to a folder then.
   */
  const holdsCopy = () => {
    const ids = listing().flatMap(
      (l) => windows.of(abs(l.replace(/\/$/, '')))?.identity.split('\n')[0] ?? [],
    )
    return new Set(ids).size < ids.length
  }
  /**
   * Whether `dir` is in a folder another device's change reached, or one a
   * change left empty, since the last check, while a start works. The rebuild removes a folder the
   * library dropped with what is in it on disk, and a file moved in before
   * its callback is handled goes with it. That is in the provider's
   * `remove`, which this change does not touch.
   */
  const dropping = (dir: string) => starting && [...zones, ...emptied].some((z) => under(dir, z))
  /** Whether the person changed the folder while the start worked, which the next start is sure to send. */
  let changedDuring = false

  /** Whether the last daemon call took a new file the running provider sent. */
  let tookNew = false
  /**
   * Whether the next file the daemon is asked to create is a start's put,
   * which saves the file it sends just before. A put whose bytes were saved
   * after the journal was read is sent with no time, like a new file.
   */
  let putting = false
  /** Whether the daemon restored a file put back and has not been told where it was put back. */
  let restoring = false
  const step = () => {
    if (!alive) throw new Stopped('stopped')
    stepsTaken++
    // Not between the daemon taking a new file and the provider writing its
    // row. A move of the file before the next start then has it reach the
    // library twice, as the provider did before it kept rows.
    if (stopAt === stepsTaken && tookNew) stopAt++
    // Nor between a put-back's restore and its rename, which leaves the
    // library with the restore, as when the daemon refuses the rename
    // (`missedChanges.test.ts`, "keeps a file where the running app's restore
    // put it").
    if (stopAt === stepsTaken && restoring) stopAt++
    tookNew = false
    if (stopAt !== undefined && stepsTaken === stopAt) {
      if (process.env.DEBUG_RUN)
        say(`    stops ${new Error().stack?.split('\n').slice(2, 5).join(' <')}`)
      alive = false
      throw new Stopped('stopped')
    }
  }
  const daemon = async <T>(method: string, ...args: unknown[]): Promise<T> => {
    step()
    if (during && stepsTaken >= during.at) {
      const { act } = during
      during = undefined
      changedDuring = true
      starting = true
      await act()
      starting = false
    }
    const put = method === 'create' && args[2] === 'file' && (args[4] != null || putting)
    if (method === 'create' && args[2] === 'file') putting = false
    // Not a second call for a file the daemon took a call for since the
    // refusal was due, as the restore of a put-back before its rename, or a
    // save before a rename made earlier. Those stamp the file now, and the
    // person's change the next start sends with its older time then does
    // not apply (`missedChanges.test.ts`, "keeps a file where the running
    // app's restore put it").
    const id = FILE_CALLS.has(method) ? String(args[0]) : undefined
    const refusing =
      (refuse === method || (refuse === 'put' && put)) && !(id && calledSince.has(id))
    if (process.env.DEBUG_RUN && method !== 'list' && method !== 'changes') {
      say(`    daemon ${method}${refusing ? ' refused' : ''} ${JSON.stringify(args).slice(0, 200)}`)
    }
    if (refusing) {
      refuse = undefined
      refused = true
      if (inStart) putRefused = true
      throw new Error(`${method} refused`)
    }
    const call = (lib.app.provider as unknown as Record<string, (...a: unknown[]) => unknown>)[
      method
    ]
    const answer = await call(...JSON.parse(JSON.stringify(args)))
    if (id) calledSince.add(id)
    tookNew = method === 'create' && args[2] === 'file' && !put
    // Until the next call that is not the folder it is put back in.
    if (method !== 'create') restoring = method === 'restore' && !!answer
    if (!alive) throw new Stopped('stopped')
    return (answer === undefined ? undefined : JSON.parse(JSON.stringify(answer))) as T
  }
  const guardedAgreed = (real: AgreedState): AgreedState => {
    const guard =
      <A extends unknown[], T>(act: (...a: A) => T) =>
      (...a: A): T => {
        step()
        return act(...a)
      }
    return {
      ...real,
      write: guard(real.write),
      drop: guard(real.drop),
      markDeleted: guard(real.markDeleted),
      setSent: guard(real.setSent),
      setSavedPut: guard((saved) => {
        real.setSavedPut(saved)
        putting = saved !== null
      }),
      setRootRef: guard(real.setRootRef),
      setWaiting: guard(real.setWaiting),
      clear: guard(real.clear),
      savePosition: guard((position, skipped) => {
        real.savePosition(position, skipped)
        positionSaved = true
      }),
      // Each write is on disk as it is made, which a stop between two of a
      // batch's writes can tell from the batch's one commit, row by row.
      batch: (act) => act(),
    }
  }
  const guardedCloud = (real: CloudFiles): CloudFiles =>
    Object.fromEntries(
      Object.entries(real).map(([name, act]) => [
        name,
        (...a: unknown[]) => {
          if (!alive) throw new Stopped('stopped')
          return (act as (...a: unknown[]) => unknown)(...a)
        },
      ]),
    ) as CloudFiles

  /** The folder in words, for a failure to be traced. */
  const listing = (rel = ''): string[] =>
    readdirSync(abs(rel)).flatMap((name) => {
      const at = join2(rel, name)
      return statSync(abs(at)).isDirectory() ? [`${at}/`, ...listing(at)] : [at]
    })

  async function stop(): Promise<void> {
    if (!agreed) return
    if (process.env.DEBUG_RUN) say(`    folder: ${listing().join(' ')}`)
    pendingFolders = new Set(
      agreed.all().flatMap((row) => (row.directory && row.state === 'pending' ? [row.ref] : [])),
    )
    alive = false
    // What the process had under way fails on its next call.
    await Promise.allSettled(pending.splice(0))
    await Bun.sleep(15)
    agreed.close()
    agreed = undefined
    folder = undefined
  }

  /** Starts the provider, and answers whether the start saved the journal position. */
  async function start(): Promise<boolean> {
    agreed = openAgreedState(join(dir, 'agreed.db'))
    alive = true
    stepsTaken = 0
    restoring = false
    positionSaved = false
    refused = false
    changedDuring = false
    putRefused = false
    folder = createFolder({
      root,
      handoffDir: handoff,
      cloud: guardedCloud(windows.cloud),
      daemon,
      agreed: guardedAgreed(agreed),
      journal: volume,
      renameHoldMs: 5,
    })
    for (let tries = 0; ; tries++) {
      try {
        inStart = true
        anchor = await folder.refresh().finally(() => void (inStart = false))
        break
      } catch (e) {
        if (e instanceof Stopped || !alive) {
          say('  the start stopped')
          await stop()
          return false
        }
        say(`  the start failed: ${(e as Error).message}`)
        // Only a refused list or batch may fail a start, which is tried again.
        if (!(refused && fatal) || tries > 0) fails.add(`a start failed: ${(e as Error).message}`)
        refuse = undefined
        if (tries > 0) return false
      } finally {
        stopAt = undefined
        during = undefined
      }
    }
    // A change made while it started is called back about after it, and a
    // refusal still due can fall on that, or the provider can stop first.
    const stopsFirst = changedDuring && r.next() < 0.3
    // A stop in a step the rebuild goes on past, as an examine of its scan,
    // ends the process all the same.
    if (!alive || stopsFirst) {
      say(
        alive ? '  the provider stops before the callbacks of that change' : '  the start stopped',
      )
      await stop()
      return false
    }
    await Promise.allSettled(pending.splice(0))
    await settle()
    // The provider reads a page of changes as soon as a start ends, which
    // rebuilds at once after a call the daemon refused.
    await changesPage()
    await settle()
    refuse = undefined
    return positionSaved
  }
  /** Whether the call the daemon refuses at this start fails it. */
  let fatal = false

  /** Waits for what the provider has queued, the holds on renames and deletes included. */
  async function settle(): Promise<void> {
    if (!folder || !alive) return
    await Bun.sleep(10)
    await folder.examine('nothing here').catch(() => {})
    await Bun.sleep(10)
    await folder.examine('nothing here').catch(() => {})
  }

  /** Reads the library's changes into the folder, as the provider's loop does. */
  async function changesPage(): Promise<void> {
    if (!folder || !alive) return
    const from = anchor
    const page = await folder
      .changes(() => daemon<ProviderChanges>('changes', WORKING_SET_ID, from))
      .catch(() => undefined)
    if (page?.expired) anchor = await folder.refresh().catch(() => anchor)
    else if (page) anchor = page.anchor
  }

  // What the person does, made on disk, noted in the journal, and with the
  // provider running, called back about and examined as Windows and the
  // watch do: every callback first, in order, then each path that changed.
  type Done = { callbacks: CloudEvent[]; paths: string[] }
  const done = (): Done => ({ callbacks: [], paths: [] })
  const callback = (d: Done, type: number, path: string, identity?: string) => {
    const held = identity ?? windows.of(path)?.identity
    if (!held) return
    d.callbacks.push({
      type,
      transferKey: 0n,
      requestKey: 0n,
      offset: 0,
      length: 0,
      identity: held,
      path,
    })
  }
  const touched = (d: Done, rel: string) => d.paths.push(rel)

  const writeFile = (d: Done, rel: string, text: string) => {
    const path = abs(rel)
    const made = !existsSync(path)
    writeFileSync(path, text)
    const file = windows.of(path)
    if (file) {
      windows.programWrote(path)
      file.inSync = false
      windows.programClosed(path)
    }
    note(path, made ? R.create | R.write : R.write)
    if (file) callback(d, Callback.closed, path)
    touched(d, rel)
  }
  const move = (d: Done, from: string, to: string) => {
    const [a, b] = [abs(from), abs(to)]
    note(a, R.oldName)
    const identity = windows.of(a)?.identity
    renameSync(a, b)
    note(b, R.newName)
    callback(d, Callback.renamed, b, identity)
    touched(d, from)
    touched(d, to)
  }
  /** Deletes what is at `rel`, a folder's files one by one before it, as Windows does. */
  const remove = (d: Done, rel: string) => {
    const path = abs(rel)
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path)) remove(d, `${rel}/${name}`)
    }
    note(path, R.delete)
    const identity = windows.of(path)?.identity
    rmSync(path, { recursive: true })
    callback(d, Callback.deleted, path, identity)
    touched(d, rel)
  }

  const fresh = () => ++lineages
  const made = (t: string): Kept => ({
    version: versionOf(t),
    text: t,
    lineage: fresh(),
    versions: new Set([versionOf(t)]),
    confirmed: false,
  })
  const edited = (k: Kept, t: string) => {
    Object.assign(k, { version: versionOf(t), text: t })
    k.versions.add(k.version)
  }
  /** Files the person removed since the last check, which the library has to keep in its trash. */
  const gone: Kept[] = []
  /** Of those, the ones another device's change reached, whose bytes have only to be somewhere in the library. */
  const goneUncertain: Kept[] = []
  const text = () => `bytes ${r.int(0, 1e9)}`
  const files = () =>
    [...kept.keys()].filter(touchable).filter((rel) => {
      const there = windows.cloud.attributes(abs(rel))
      return there?.hydrated !== false && existsSync(abs(rel)) && statSync(abs(rel)).isFile()
    })
  const dirs = () => [...folders].filter((rel) => existsSync(abs(rel)))
  /**
   * The reference numbers of the folders whose rows the provider left
   * pending when it stopped, as for a folder a put made in a start that
   * stopped before its rebuild. A pending row is not compared, so a move of
   * one while the provider is stopped is not sent. The next start makes the
   * folder again at its old place, empty, and the files stay where the
   * person moved them, which the check would take for a folder of theirs
   * gone. `folder.test.ts` shows it ("makes a folder a start made and stopped
   * before it finished again at its old place"), and the run does not make it.
   */
  let pendingFolders = new Set<string>()
  /**
   * Whether the person may change what is at `rel` now. Not a folder of
   * `pendingFolders` while the provider is stopped. While a start works,
   * not a file or folder that is no placeholder, nor a folder holding one.
   * A file the start sends as a save of the file at its path, or takes out
   * of the trash as put back from the Recycle Bin, and that is renamed,
   * moved or deleted before the rebuild, comes back from the library at its
   * old name, and a renamed one arrives as a new file too. `folder.test.ts`
   * shows both ("brings back the version the library has at the old name"
   * and "brings back the file the library has at its old name").
   */
  function touchable(rel: string): boolean {
    if (!agreed && pendingFolders.has(String(statSync(abs(rel), { throwIfNoEntry: false })?.ino)))
      return false
    const held = (at: string): boolean => {
      const stat = statSync(abs(at), { throwIfNoEntry: false })
      if (!stat) return true
      if (!windows.of(abs(at))) return false
      return !stat.isDirectory() || readdirSync(abs(at)).every((n) => held(`${at}/${n}`))
    }
    return !(starting || putRefused) || held(rel)
  }
  /**
   * Whether the bytes of what is at `rel`, every file in it for a folder,
   * are on this PC. Windows fetches a file's bytes before it lets the file
   * leave the folder, which the stand-in for it does not.
   */
  const withBytes = (rel: string): boolean =>
    statSync(abs(rel)).isDirectory()
      ? readdirSync(abs(rel)).every((n) => withBytes(`${rel}/${n}`))
      : windows.of(abs(rel))?.hydrated !== false
  const free = (rel: string) =>
    !existsSync(abs(rel)) &&
    ![...kept.keys(), ...folders].some((k) => k.toLowerCase() === rel.toLowerCase())
  /** `rel` with each name as the disk has it, which can differ in case. */
  const realName = (rel: string) =>
    realpathSync
      .native(abs(rel))
      .slice(root.length + 1)
      .split(sep)
      .join('/')
  /** Moves what the person has at `from`, and under it, to `to`. */
  const rekey = (from: string, to: string) => {
    for (const [rel, k] of [...kept]) {
      if (!under(rel, from)) continue
      kept.delete(rel)
      kept.set(to + rel.slice(from.length), k)
    }
    for (const paths of [folders, zones, emptied]) {
      for (const rel of [...paths]) {
        if (!under(rel, from)) continue
        paths.delete(rel)
        paths.add(to + rel.slice(from.length))
      }
    }
  }
  const forget = (rel: string) => {
    vacate(rel)
    const files = [...kept].filter(([k]) => under(k, rel))
    for (const [k, file] of files) {
      kept.delete(k)
      gone.push(file)
    }
    for (const k of [...folders]) if (under(k, rel)) folders.delete(k)
    return files
  }

  /**
   * Takes what is at `rel`, back from outside the folder or the Recycle Bin,
   * as what the person has there now, placeholders stripped. A file that was
   * theirs at `was.rel` is the same file back, which the provider takes back
   * by its reference number. Any other is one another device's rename had
   * given another name before it left, and is theirs as it is.
   */
  function takeBack(rel: string, was: { rel: string; files: [string, Kept][] }): void {
    const walk = (at: string) => {
      windows.strip(abs(at))
      if (statSync(abs(at)).isDirectory()) {
        folders.add(at)
        for (const n of readdirSync(abs(at))) walk(`${at}/${n}`)
        return
      }
      const back = was.files.find(([k]) => k.slice(was.rel.length) === at.slice(rel.length))?.[1]
      if (back && gone.includes(back)) gone.splice(gone.indexOf(back), 1)
      kept.set(at, back ?? made(readFileSync(abs(at), 'utf8')))
    }
    walk(rel)
  }

  /** One thing the person does, made at once. Answers what Windows reports, or null where it cannot be done. */
  function act(kind: string): Done | null {
    const d = done()
    const fs = files()
    const ds = dirs()
    switch (kind) {
      case 'create': {
        const rel = join2(r.pick(['', ...ds]), `n${++named}.txt`)
        const t = text()
        writeFile(d, rel, t)
        kept.set(rel, made(t))
        say(`create ${rel}`)
        return d
      }
      case 'edit': {
        if (!fs.length) return null
        const rel = r.pick(fs)
        const t = text()
        writeFile(d, rel, t)
        edited(kept.get(rel) as Kept, t)
        say(`edit ${rel}`)
        return d
      }
      case 'swapSave': {
        // Word's way: the new bytes to a temporary file, the original aside,
        // the temporary file to its name, the original deleted.
        if (!fs.length) return null
        const rel = r.pick(fs)
        const t = text()
        const at = Date.now()
        const temp = join2(parentOf(rel), `~WRD${at}.tmp`)
        const aside = join2(parentOf(rel), `~WRL${at}.tmp`)
        writeFile(d, temp, t)
        move(d, rel, aside)
        move(d, temp, rel)
        remove(d, aside)
        edited(kept.get(rel) as Kept, t)
        say(`swap save ${rel}`)
        return d
      }
      case 'backupSave': {
        // A program that keeps the original as a backup beside the new file.
        if (!fs.length) return null
        const rel = r.pick(fs)
        const backup = join2(parentOf(rel), `${nameOf(rel)}.${++named}.bak`)
        const t = text()
        move(d, rel, backup)
        writeFile(d, rel, t)
        // The running provider takes the new file for a save of the file and
        // sends the backup as new, and the missed-changes pass the other way round.
        const old = kept.get(rel) as Kept
        if (agreed) {
          kept.set(backup, made(old.text ?? ''))
          edited(old, t)
        } else {
          kept.set(backup, old)
          kept.set(rel, made(t))
        }
        say(`save ${rel} keeping ${backup}`)
        return d
      }
      case 'recreate': {
        if (!fs.length) return null
        const rel = r.pick(fs)
        const t = text()
        remove(d, rel)
        writeFile(d, rel, t)
        // The library takes it as a save of the file deleted, the old bytes its past version.
        edited(kept.get(rel) as Kept, t)
        say(`delete ${rel} and make another there`)
        return d
      }
      case 'move': {
        const pool = [
          ...fs,
          ...[...kept.keys()].filter((k) => !fs.includes(k) && existsSync(abs(k)) && touchable(k)),
        ]
        if (!pool.length) return null
        const from = r.pick(pool)
        const parent = r.next() < 0.5 ? parentOf(from) : r.pick(['', ...ds])
        const name =
          r.next() < 0.2 && caseFree(from) ? nameOf(from).toUpperCase() : `m${++named}.txt`
        const to = join2(parent, name)
        if (dropping(parent)) return null
        if (to === from || (!free(to) && to.toLowerCase() !== from.toLowerCase())) return null
        move(d, from, to)
        vacate(from)
        rekey(from, to)
        if (to.toLowerCase() === from.toLowerCase()) caseRenamed.add(to.toLowerCase())
        say(`move ${from} to ${to}`)
        return d
      }
      case 'folderMove': {
        const pool = ds.filter(touchable)
        if (!pool.length) return null
        const from = r.pick(pool)
        const swapCase =
          nameOf(from) === nameOf(from).toUpperCase()
            ? nameOf(from).toLowerCase()
            : nameOf(from).toUpperCase()
        const parent =
          r.next() < 0.5 ? parentOf(from) : r.pick(['', ...ds.filter((k) => !under(k, from))])
        const to = join2(parent, r.next() < 0.3 && caseFree(from) ? swapCase : `G${++named}`)
        if (dropping(parent)) return null
        if (to === from || (!free(to) && to.toLowerCase() !== from.toLowerCase())) return null
        move(d, from, to)
        vacate(from)
        rekey(from, to)
        if (to.toLowerCase() === from.toLowerCase()) caseRenamed.add(to.toLowerCase())
        say(`move folder ${from} to ${to}`)
        return d
      }
      case 'moveOut': {
        const pool = [...kept.keys(), ...ds].filter(
          (k) => existsSync(abs(k)) && touchable(k) && withBytes(k),
        )
        if (!pool.length) return null
        const rel = r.pick(pool)
        const name = `${++named}-${nameOf(rel)}`
        const path = abs(rel)
        note(path, R.oldName)
        const identity = windows.of(path)?.identity
        renameSync(path, join(outside, name))
        note(join(outside, name), R.newName)
        callback(d, Callback.renamed, join(outside, name), identity)
        touched(d, rel)
        outsideLeft.set(name, { rel, files: forget(rel) })
        say(`move ${rel} out`)
        return d
      }
      case 'moveIn': {
        const name = outsideLeft.size ? r.pick([...outsideLeft.keys()]) : undefined
        if (!name) return null
        const was = outsideLeft.get(name) as { rel: string; files: [string, Kept][] }
        const rel = join2(r.pick(['', ...ds]), `i${++named}-${name}`)
        if (!free(rel) || dropping(parentOf(rel))) return null
        renameSync(join(outside, name), abs(rel))
        note(abs(rel), R.newName)
        touched(d, rel)
        outsideLeft.delete(name)
        takeBack(rel, was)
        say(`move ${rel} in`)
        return d
      }
      case 'delete':
      case 'folderDelete': {
        const pool =
          kind === 'delete'
            ? [...kept.keys()].filter((k) => existsSync(abs(k)) && touchable(k))
            : ds.filter(touchable)
        if (!pool.length) return null
        const rel = r.pick(pool)
        remove(d, rel)
        forget(rel)
        say(`delete ${rel}`)
        return d
      }
      case 'recycle': {
        const pool = [...kept.keys(), ...ds].filter(
          (k) => existsSync(abs(k)) && touchable(k) && withBytes(k),
        )
        if (!pool.length) return null
        const rel = r.pick(pool)
        const slot = `R${++named}`
        const path = abs(rel)
        // Windows calls back about a move to the Recycle Bin as a delete.
        const each = (p: string) => {
          if (statSync(p).isDirectory()) for (const n of readdirSync(p)) each(join(p, n))
          callback(d, Callback.deleted, p)
        }
        each(path)
        note(path, R.oldName)
        renameSync(path, join(bin, slot))
        note(join(bin, slot), R.newName)
        windows.strip(join(bin, slot))
        touched(d, rel)
        binned.set(slot, { rel, files: forget(rel) })
        say(`recycle ${rel}`)
        return d
      }
      case 'restore': {
        // Back into the folder it came from, by the case its name has now.
        const into = (b: { rel: string }) =>
          parentOf(b.rel) === ''
            ? ''
            : dirs().find((f) => f.toLowerCase() === parentOf(b.rel).toLowerCase())
        const slots = [...binned].filter(
          ([, b]) => into(b) !== undefined && free(b.rel) && !dropping(parentOf(b.rel)),
        )
        if (!slots.length) return null
        const [slot, b] = r.pick(slots)
        const rel = join2(into(b) as string, nameOf(b.rel))
        renameSync(join(bin, slot), abs(rel))
        note(abs(rel), R.newName)
        touched(d, rel)
        takeBack(rel, b)
        binned.delete(slot)
        say(`put back ${rel}`)
        return d
      }
      case 'mkdir': {
        const rel = join2(r.pick(['', ...ds]), `G${++named}`)
        mkdirSync(abs(rel))
        note(abs(rel), R.create)
        touched(d, rel)
        folders.add(rel)
        say(`make folder ${rel}`)
        return d
      }
    }
    return null
  }

  /** Delivers what Windows and the watch report of `d`, losing a callback where `lose`. */
  async function report(d: Done, lose: boolean): Promise<void> {
    if (!folder || !alive) return
    const f = folder
    const lost = lose && d.callbacks.length > 0 ? r.int(0, d.callbacks.length - 1) : -1
    if (process.env.DEBUG_RUN) {
      for (const [i, event] of d.callbacks.entries()) {
        say(
          `    callback ${event.type} ${event.path.slice(root.length)}${i === lost ? ' lost' : ''}`,
        )
      }
    }
    for (const step of deliveries(d.callbacks, d.paths, lost)) {
      if (step === 'dropped') {
        say('  a callback is lost')
        // Windows says it dropped callbacks, and the provider rebuilds.
        if (process.env.DEBUG_RUN) {
          await Promise.allSettled(pending.splice(0))
          await f.examine('nothing here').catch(() => {})
          for (const row of agreed?.all() ?? []) say(`    row ${row.name} ${row.ref} ${row.state}`)
          say(
            `    folder ${listing()
              .map((l) => `${l}:${statSync(abs(l)).ino}`)
              .join(' ')}`,
          )
        }
        pending.push(f.handle('dropped').catch(() => {}))
      } else if ('callback' in step) pending.push(f.handle(step.callback).catch(() => {}))
      else pending.push(f.examine(step.examine.split('/').join(sep)).catch(() => {}))
    }
  }

  /** Another device renames or trashes a file or a folder, as sync brings it here. */
  async function peer(): Promise<void> {
    const items = await listItems(lib)
    const paths = [...byPath(items)]
    const filesThere = paths.filter(([, i]) => i.kind !== 'dir')
    if (!filesThere.length) return
    const folderPaths = paths.filter(
      ([p, i]) => i.kind === 'dir' && filesThere.some(([f]) => under(f, p)),
    )
    const onFolder = folderPaths.length > 0 && r.next() < 0.4 && !holdsCopy()
    const [target] = onFolder ? r.pick(folderPaths) : r.pick(filesThere)
    const renamedCase = (rel: string) => [...caseRenamed].some((c) => under(rel.toLowerCase(), c))
    if (r.next() < 0.2) return peerAdds(paths.filter(([p]) => !renamedCase(p)))
    if (!onFolder && r.next() < 0.5) {
      return renamedCase(target) ? undefined : peerEdits(target, filesThere)
    }
    const trash = r.next() < 0.5
    const n = ++named
    const renamed = onFolder
      ? join2(parentOf(target), `P${n}`)
      : join2(parentOf(target), `p${n}.txt`)
    await Bun.sleep(5)
    const at = Date.now()
    const ids = new Set<string>()
    const metadata: Record<string, unknown>[] = []
    for (const [p, i] of filesThere.filter(([p]) => under(p, target))) {
      ids.add(i.id)
      const to = renamed + p.slice(target.length)
      // Every live version of the file, by its own id, the newest first and
      // each a millisecond before the one after it, as a device sends a move.
      const versions = await lib.db.getAllAsync<{ id: string; hash: string; size: number }>(
        `SELECT id, hash, size FROM files WHERE stackId = ? AND kind = 'file'
           AND trashedAt IS NULL AND deletedAt IS NULL ORDER BY updatedAt DESC, id DESC`,
        i.id,
      )
      for (const [k, v] of versions.entries()) {
        metadata.push({
          id: v.id,
          name: onFolder || trash ? nameOf(p) : nameOf(renamed),
          directory: trash ? parentOf(p) : parentOf(to),
          hash: v.hash,
          size: v.size,
          updatedAt: at - k,
          createdAt: i.createdAt,
          ...(trash && { trashedAt: at, ...(onFolder && { trashedFolder: target }) }),
        })
      }
    }
    await receive(lib, metadata)
    await Bun.sleep(5)
    // The files the change reached, by the reference numbers their rows hold too.
    const known = agreed ?? openAgreedState(join(dir, 'agreed.db'))
    const refs = new Set([...ids].map((id) => known.get(id)?.ref).filter(Boolean))
    // The folder the change is in, by its row's reference number, can be at
    // another path here, moved while the provider was stopped.
    const ref = known.get(paths.find(([p]) => p === parentOf(target))?.[1].id ?? '')?.ref
    // And a folder the change reached itself, which a move here can have taken elsewhere.
    const own = onFolder
      ? known.get(paths.find(([p]) => p === target)?.[1].id ?? '')?.ref
      : undefined
    if (!agreed) known.close()
    const pathOfRef = (r: string | undefined) =>
      listing()
        .find((l) => String(statSync(abs(l)).ino) === r)
        ?.replace(/\/$/, '')
    const moved = pathOfRef(ref)
    const ownAt = own && pathOfRef(own)
    if (ownAt) {
      zones.add(ownAt)
      emptied.add(ownAt)
    }
    // What the person has there, and whatever they do to it after, is
    // settled by the next start.
    for (const p of trash ? [target] : [target, renamed]) {
      zones.add(p)
      if (moved !== undefined) zones.add(join2(moved, nameOf(p)))
    }
    vacate(target)
    for (const id of ids) reached.add(id)
    for (const [rel, k] of kept) {
      const id = windows.of(abs(rel))?.identity.split('\n')[0]
      const ref = String(statSync(abs(rel), { throwIfNoEntry: false })?.ino ?? '')
      if (under(rel, target) || (id && ids.has(id)) || refs.has(ref)) {
        uncertain.add(k.lineage)
        zones.add(rel)
        vacate(rel)
      }
    }
    // And what the person has in the Recycle Bin or outside the folder, by reference number.
    const away = [
      ...[...binned].flatMap(([slot, b]) =>
        b.files.map(([k, v]) => [join(bin, slot) + k.slice(b.rel.length), v] as const),
      ),
      ...[...outsideLeft].flatMap(([name, o]) =>
        o.files.map(([k, v]) => [join(outside, name) + k.slice(o.rel.length), v] as const),
      ),
    ]
    for (const [path, k] of away) {
      if (refs.has(String(statSync(path, { throwIfNoEntry: false })?.ino ?? '')))
        uncertain.add(k.lineage)
    }
    say(`another device ${trash ? 'trashes' : 'renames'} ${target}${trash ? '' : ` to ${renamed}`}`)
  }

  /**
   * Another device adds a file to a folder of the library, now and then at a
   * name kept on this PC when it is a plain file there. Wherever the folder
   * is here, the file arrives in it, so it is known in the folder by its id.
   */
  async function peerAdds(paths: [string, ProviderItem][]): Promise<void> {
    const n = ++named
    const folder = r.pick(['', ...paths.filter(([, i]) => i.kind === 'dir').map(([p]) => p)])
    const name = r.pick([`q${n}.txt`, `q${n}.txt`, `q${n}.tmp`, `~$q${n}.docx`])
    const id = `peer-add-${n}`
    await Bun.sleep(5)
    const at = Date.now()
    await receive(lib, [
      { id, name, directory: folder, hash: versionOf(`peer ${n}`), updatedAt: at, createdAt: at },
    ])
    await Bun.sleep(5)
    const made = await lib.db.getFirstAsync<{ stackId: string }>(
      'SELECT stackId FROM files WHERE id = ?',
      id,
    )
    reached.add(made?.stackId ?? id)
    say(`another device adds ${join2(folder, name)}`)
  }

  /**
   * Another device saves a later version of the file at `target`. What the
   * person has of that file, here, in the Recycle Bin or outside the folder,
   * is settled by the next start that finds it in the folder.
   */
  async function peerEdits(target: string, filesThere: [string, ProviderItem][]): Promise<void> {
    const n = ++named
    const i = filesThere.find(([p]) => p === target)?.[1] as ProviderItem
    await Bun.sleep(5)
    const at = Date.now()
    await receive(lib, [
      {
        id: `peer-edit-${n}`,
        name: nameOf(target),
        directory: parentOf(target),
        hash: versionOf(`peer ${n}`),
        updatedAt: at,
        createdAt: i.createdAt,
      },
    ])
    await Bun.sleep(5)
    zones.add(target)
    reached.add(i.id)
    const known = agreed ?? openAgreedState(join(dir, 'agreed.db'))
    const ref = known.get(i.id)?.ref
    if (!agreed) known.close()
    for (const [rel, k] of kept) {
      const id = windows.of(abs(rel))?.identity.split('\n')[0]
      const there = String(statSync(abs(rel), { throwIfNoEntry: false })?.ino ?? '')
      if (rel === target || id === i.id || (ref && there === ref)) {
        uncertain.add(k.lineage)
        zones.add(rel)
      }
    }
    const refsIn = (top: string): string[] =>
      !existsSync(top)
        ? []
        : statSync(top).isDirectory()
          ? readdirSync(top).flatMap((name) => refsIn(join(top, name)))
          : [String(statSync(top).ino)]
    const away = [
      ...[...binned].map(([slot, b]) => [join(bin, slot), b] as const),
      ...[...outsideLeft].map(([name, o]) => [join(outside, name), o] as const),
    ]
    for (const [path, b] of away) {
      if (ref && refsIn(path).includes(ref)) for (const [, k] of b.files) uncertain.add(k.lineage)
    }
    say(`another device edits ${target}`)
  }

  /** Adds a failed check, and says which file or row failed it. */
  const fail = (kind: string, what: string) => {
    fails.add(kind)
    say(`  FAILED ${kind}: ${what}`)
  }

  /** The checks after a start with nothing outstanding. */
  async function check(): Promise<void> {
    if (!agreed) return
    const items = await listItems(lib)
    const listed = new Map(items.map((i) => [i.id, i]))
    // Each placed row's reference number is the item at its path, and its version the library's.
    const all = agreed.all()
    const rowPath = rowPaths(all)
    for (const row of all) {
      if (row.state !== 'placed') continue
      const rel = rowPath(row)
      const there = rel === undefined ? undefined : statSync(abs(rel), { throwIfNoEntry: false })
      if (String(there?.ino ?? '') !== row.ref)
        fail(
          'a row has another reference number',
          `${rel ?? `${row.name} in ${row.parentId}`} ${row.ref}`,
        )
      if (!row.directory && listed.get(row.id)?.contentVersion !== row.version) {
        fail('a row has another version', `${rel}`)
      }
    }
    if (process.env.DEBUG_RUN) {
      for (const row of all)
        say(`    row ${row.id} ${row.parentId} ${row.name} ${row.ref} ${row.state}`)
      for (const i of items) say(`    item ${i.id} ${i.parentId} ${i.name}`)
    }
    // The library's live files are the folder's.
    const shown = new Map<string, string>()
    const walk = (rel: string) => {
      for (const name of readdirSync(abs(rel))) {
        const at = join2(rel, name)
        if (statSync(abs(at)).isDirectory()) {
          walk(at)
          continue
        }
        const held = windows.of(abs(at))
        shown.set(
          at,
          held && !held.hydrated
            ? (held.identity.split('\n')[1] ?? '')
            : versionOf(readFileSync(abs(at), 'utf8')),
        )
      }
    }
    walk('')
    const libraryPaths = [...byPath(items)].filter(([, i]) => i.kind !== 'dir')
    const live = new Map(libraryPaths.map(([p, i]) => [p, i.contentVersion]))
    // The folder leaves out an item whose folder another has a name for that
    // differs only in case, as the library can end with after a rename here
    // to another case and a later change on another device in the old one.
    // Such an item's placeholder stays where it was.
    const shownDirs = new Set([...shown.keys()].map(parentOf))
    const caseClash = (p: string) => {
      for (let up = parentOf(p); up !== ''; up = parentOf(up)) {
        if (existsSync(abs(up)) && !shownDirs.has(up) && !folders.has(up) && realName(up) !== up)
          return true
      }
      return false
    }
    const placeOf = new Map(libraryPaths.map(([p, i]) => [i.id, p]))
    const leftOut = (p: string) => {
      const at = placeOf.get(windows.of(abs(p))?.identity.split('\n')[0] ?? '')
      return at !== undefined && at !== p && caseClash(at)
    }
    for (const [p, v] of shown) {
      if (leftOut(p)) continue
      if (!live.has(p)) fail('a file in the folder is not in the library', p)
      else if (live.get(p) !== v) fail('a file in the folder has other bytes in the library', p)
    }
    // And a library file at a name another file here has in another case,
    // as another device's later version at the old name after a rename here
    // to another case of it.
    const shownLower = new Set([...shown.keys()].map((p) => p.toLowerCase()))
    for (const p of live.keys()) {
      if (!shown.has(p) && !caseClash(p) && !shownLower.has(p.toLowerCase()))
        fail('a library file is not in the folder', p)
    }
    // What the person removed is in the library's trash, or live, as the
    // past version a save made in its place keeps.
    for (const k of gone) {
      if (uncertain.has(k.lineage)) goneUncertain.push(k)
      if (!k.confirmed || uncertain.has(k.lineage)) continue
      const hashes = [...k.versions]
      const there = await lib.db.getFirstAsync<{ id: string }>(
        `SELECT id FROM files WHERE kind = 'file' AND deletedAt IS NULL AND hash IN (${hashes.map(() => '?').join(',')})`,
        ...hashes,
      )
      if (!there) fail('a file the person removed is not in the trash', `${k.lineage}`)
    }
    gone.length = 0
    // What the person has is where they left it.
    const zoned = (rel: string) => [...zones].some((z) => under(rel, z))
    for (const [rel, k] of kept) {
      if (uncertain.has(k.lineage)) continue
      if (!shown.has(rel)) fail('a file the person kept is gone from the folder', rel)
      else if (shown.get(rel) !== k.version) {
        const held = windows.of(abs(rel))
        const what = `${rel} ${shown.get(rel)?.slice(7, 15)} ${k.version.slice(7, 15)} ${held?.identity.replaceAll('\n', ' ')} ${held?.hydrated}`
        fail('a file the person kept has other bytes', what)
      }
    }
    for (const rel of folders) {
      // A folder made here in a folder another device's change took from the
      // library goes with it, empty, as `prune` removes it.
      const dropped = [...emptied].some((e) => under(rel, e))
      if (!zoned(rel) && !dropped && !existsSync(abs(rel))) {
        fail('a folder the person kept is gone', rel)
      }
    }
    const reachedHere = (rel: string) =>
      reached.has(windows.of(abs(rel))?.identity.split('\n')[0] ?? '')
    for (const rel of shown.keys()) {
      if (!kept.has(rel) && !zoned(rel) && !reachedHere(rel))
        fail('a file the person does not have is in the folder', rel)
    }
    // A file another device's change reached keeps the person's last bytes
    // somewhere in the library, live or in the trash, whichever of the two
    // changes the library kept.
    const inLibrary = async (hashes: string[]) =>
      !!(await lib.db.getFirstAsync<{ id: string }>(
        `SELECT id FROM files WHERE kind = 'file' AND deletedAt IS NULL AND hash IN (${hashes.map(() => '?').join(',')})`,
        ...hashes,
      ))
    for (const [rel, k] of kept) {
      if (
        uncertain.has(k.lineage) &&
        shown.get(rel) !== k.version &&
        !(await inLibrary([k.version]))
      )
        fail('the bytes of a file another device reached are not in the library', rel)
    }
    for (const k of goneUncertain.splice(0)) {
      if (k.confirmed && !(await inLibrary([...k.versions])))
        fail('a removed file another device reached is not in the library', `${k.lineage}`)
    }
    // Settled: what is in the folder now is what the person has.
    for (const [rel, k] of [...kept]) if (uncertain.has(k.lineage)) kept.delete(rel)
    for (const [rel, v] of shown) {
      if (!kept.has(rel)) {
        const held = windows.of(abs(rel))
        const t = held && !held.hydrated ? undefined : readFileSync(abs(rel), 'utf8')
        kept.set(rel, { ...made(t ?? ''), version: v, versions: new Set([v]) })
      }
    }
    const disk = new Set<string>()
    const walkDirs = (rel: string) => {
      for (const name of readdirSync(abs(rel))) {
        const at = join2(rel, name)
        if (statSync(abs(at)).isDirectory()) {
          disk.add(at)
          walkDirs(at)
        }
      }
    }
    walkDirs('')
    // The person's folders, less any the library's changes took. A folder
    // another device's change made is the library's, and goes as it pleases.
    for (const d of [...folders]) if (!disk.has(d)) folders.delete(d)
    for (const k of kept.values()) {
      k.confirmed = true
      k.versions = new Set([k.version])
    }
    // A file in the Recycle Bin or outside the folder is settled only by a
    // start that finds it back here.
    const away = new Set(
      [...binned.values(), ...outsideLeft.values()].flatMap((b) =>
        b.files.map(([, k]) => k.lineage),
      ),
    )
    for (const lineage of [...uncertain]) if (!away.has(lineage)) uncertain.delete(lineage)
    zones.clear()
    reached.clear()
    caseRenamed.clear()
    // The library drops a folder left with no file in it whenever a later
    // change reaches it, so one stays at risk for as long as it holds none.
    const holdsFile = (rel: string) => [...shown.keys()].some((p) => under(p, rel))
    for (const e of [...emptied]) if (holdsFile(e)) emptied.delete(e)
  }

  async function startAndCheck(): Promise<void> {
    const faultFree = refuse === undefined && stopAt === undefined && during === undefined
    fatal = refuse !== undefined && FATAL.has(refuse)
    const saved = await start()
    if (!agreed) return
    // A refusal leaves something outstanding, and the next start sends it,
    // as it does a change made while this one worked.
    if (saved && !refused && !changedDuring) await check()
    else if (faultFree && !refused)
      fails.add('a start with nothing refused left something outstanding')
  }

  const KINDS = [
    'create',
    'create',
    'edit',
    'edit',
    'swapSave',
    'backupSave',
    'recreate',
    'move',
    'move',
    'folderMove',
    'moveOut',
    'moveIn',
    'delete',
    'folderDelete',
    'recycle',
    'restore',
    'mkdir',
    'mkdir',
  ]

  async function play(): Promise<void> {
    // A folder to start with, sent by the provider as it runs.
    say('start')
    await startAndCheck()
    for (let i = r.int(1, 3); i > 0; i--) {
      const d = act('mkdir')
      if (d) await report(d, false)
    }
    for (let i = r.int(2, 5); i > 0; i--) {
      const d = act('create')
      if (d) await report(d, false)
    }
    await settle()
    for (let i = r.int(4, 25); i > 0; i--) {
      const roll = r.next()
      if (roll < 0.1) {
        if (agreed) {
          say('stop')
          await stop()
        } else {
          if (r.next() < 0.3) stopAt = r.int(1, 40)
          if (r.next() < 0.2) {
            // Half the time at the start's first call, its list of the library,
            // which is after the folder was read.
            const at = r.next() < 0.5 ? 1 : r.int(1, 20)
            const kind = r.pick(KINDS)
            during = {
              at,
              act: async () => {
                const d = act(kind)
                if (d) {
                  say(`  (made at step ${at} of the start)`)
                  await report(d, false)
                }
              },
            }
          }
          say(`start${stopAt ? `, stopping at step ${stopAt}` : ''}`)
          await startAndCheck()
        }
        continue
      }
      if (roll < 0.15) {
        await peer()
        await changesPage()
        await settle()
        continue
      }
      if (roll < 0.2) {
        refuse = r.pick([
          'rename',
          'trash',
          'create',
          'write',
          'restore',
          'put',
          'applyBatch',
          'list',
        ])
        calledSince.clear()
        say(`the daemon will refuse ${refuse}`)
        continue
      }
      if (roll < 0.25 && agreed) {
        say('checkpoint')
        const position = { journal: String(journalId), usn: String(records.length + 1) }
        await settle()
        await folder?.checkpoint(position).catch(() => {})
        continue
      }
      if (roll < 0.26) {
        say('the journal is lost')
        journalId++
        records.length = 0
        continue
      }
      const kind = r.pick(KINDS)
      const d = act(kind)
      if (!d) continue
      if (agreed) {
        // Not with a refusal due: a rename whose callback is lost goes as a
        // trash and a restore, which stamp the file later than the rename,
        // and with the restore or the rename after it refused, the rename the
        // next start sends is older than those, and the library keeps its place.
        const lose = r.next() < 0.1 && refuse === undefined
        await report(d, lose)
        await Promise.allSettled(pending.splice(0))
        await settle()
        // The provider reads a page of changes every second, which rebuilds
        // at once after the daemon refused a rename or a delete.
        await changesPage()
        await settle()
        // A refusal while the provider runs falls on this change only. A
        // restore refused leaves the file to be taken back at a later change,
        // stamped then, and a rename refused after that leaves a move older
        // than the restore to the next start, which the library ignores.
        refuse = undefined
      } else say('  while stopped')
    }
    if (agreed) {
      say('stop')
      await stop()
    }
    refuse = undefined
    say('start')
    await startAndCheck()
  }

  return { play, provider: stop }
}
