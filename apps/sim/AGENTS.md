---
applyTo: 'apps/sim/**'
---

# sim

Runs the real apps, CLI daemons, the mobile app on iOS simulators and Android
emulators, and the desktop app on this Mac, as devices on one shared mock
network. It is the main way to develop, debug and verify a change to how the
apps behave, on one device as much as on several. Unit and integration tests run
the core on Node, and a device also runs what they leave out, such as the mobile
app's native modules, its SQLite driver and its screens, the daemon's process
and socket, and the desktop app's Finder extension. Sim drives each device and
reads its database, logs and accessibility tree.

The mock network (`packages/mock-network`) replaces the Sia SDK and indexer and
follows indexd's object API: events publish once a second at whole-second
positions, and a pin or edit of a deleted object fails the way indexd fails it.
Every device talks to it over HTTP, so it keeps one set of objects and one event
stream for all of them, persisted under the session directory. Nothing touches a
real account, except phones in a live session, described below.

The network is one account, and it holds sign-in too. Every device, CLI,
desktop or phone, asks it for a connection, and registers the app key its
recovery phrase derives, so the same phrase gives every device the same key. A
request is approved as it arrives unless a test switches to `manual` and
settles each one with `approve` or `deny`. A device that signs in once the
account has a key is told it is reconnecting, and can ask whether a phrase is
one the account holds. A phone checks its key with the network only when it
signs in, never at launch, so a phone killed while offline still comes up
connected.

## Working on a feature

Read the feature's entry in `FEATURES.md` first. It names the code the feature
lives in, the state that shows it worked and the tests that cover it, and gives
recipes that reach it on a phone.

- **Develop.** Start the devices the feature runs on,
  `bun sim up --cli= --ios phone` for one phone, `bun sim up --cli dev` for one
  daemon or `bun sim up --cli= --desktop mac` for the desktop app, and seed some
  files. Exercise the feature through its UI (`device ui`, `tap`, `type`,
  `expect`), its Finder folder (`device finder`), its AppService call (`call`)
  or a `sia` command (`sia`), then read what it did with `sql`, `library` and
  `logs`. Do this after each change.
- **Debug.** Reproduce a report on a device before reading code for its cause.
  The tables, the log and the accessibility tree show what the app did: `logs`
  narrows the log by `--scope`, `--level` and `--grep` and follows it with `-f`,
  and `schema` and `sql` read the database. `net` fails, slows or cuts the
  network the way a bad connection does.
- **Verify.** Before calling a change done, exercise it on every platform it
  runs on. A change meant to be faster shows `bench` or `perf` numbers from
  before and after. Behavior that crosses devices or processes gets a scenario.
  Logic inside the core also gets an integration test in `apps/integration`,
  which is faster and deterministic.
- **Report.** A fix found or reproduced in sim keeps a scenario, or an
  integration test where one process is enough, that fails before the fix, and
  its PR description takes the shape in [Reporting a fix](#reporting-a-fix).

A CLI device runs the daemon from source, so `device stop` and `device start`
pick up a change, and so does a desktop device's daemon. A phone's JavaScript
comes from Metro, so a JS change needs no rebuild, and `device stop` and
`device start` relaunch the app on it.

## Devices

| Kind      | What runs                                                                                                                           | Needs                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `cli`     | a CLI daemon from source, which is also the desktop app's daemon                                                                    | nothing                                                                    |
| `ios`     | the mobile debug build on its own iOS simulator                                                                                     | `bun run mobile:dev:ios:simulator -- --no-run` once                        |
| `android` | the mobile debug build on its own emulator                                                                                          | `bun run mobile:dev:android:emulator -- --no-run` once, and a system image |
| `desktop` | the installed desktop test build on this Mac, and its Finder folder                                                                 | macOS, and `bun run desktop:package test` once                             |
| `windows` | the desktop app in a Windows 11 VM, from this checkout's source or, with `SIM_WINDOWS_BUILD=installed`, built and installed from it | Parallels Desktop Pro, and `bun sim windows create <iso>` once             |

Phones load JavaScript from one Metro server per checkout, so a JS change needs
no rebuild. A native change needs the build command again. Simulators and
emulators are pooled per checkout and reused with the app wiped, so only the
first phone after a reboot pays for a cold boot. A phone handed back has the
photos it added taken out of its device's library first. `simctl` cannot take
out one photo, so on iOS the simulator is shut down and its whole library
emptied, and the next phone on it boots it again. A device whose photos could
not be removed is deleted, or on Android stopped, and leaves the pool.

Emulators run an AVD named `sia-sim`, which sim creates from the newest
installed system image with an 8 GB data partition. The app holds photo imports
while less than 2 GB is free, which an AVD in daily use can fall below.
`SIM_ANDROID_AVD` names a different AVD.

Simulators are iPhone 16 Pros on the newest installed runtime that runs one.
`SIM_IOS_DEVICE` names another model, such as "iPhone Duo", which needs the iOS
27.1 runtime. Every model shares the pool, and a lease takes only the named
model's simulators. sim drives an iPhone Duo folded, on its cover screen.
Unfolded, the automation session sees only the cover screen's home screen, and
simctl has no command that folds one.

Booted phones share one memory budget across every checkout on the machine,
`SIM_PHONE_MEMORY_GB`, or 40% of installed memory when that is unset. A phone
that would take them past it waits, as does any phone while macOS reports
memory pressure, and takes a pooled phone another session hands back in the
meantime. The first phone boots whatever the budget, but waits like any other
while macOS reports memory pressure. A waiting phone prints which sessions,
from which checkouts, hold the booted phones.

A desktop device is the installed test build of the desktop app, launched with
the session's network and a library in its device directory, and with its daemon
running from source. A change to the Electron main process, the windows or the
File Provider extension needs `bun run desktop:package test` again. Its first start removes
the build's Finder folder, and so everything macOS listed or downloaded for it,
and handing the device back removes it again. The test build has one Finder
folder per Mac, so one desktop device runs at a time across every checkout, and
a second waits for the first. A `bun sim run` holds the build from its first
desktop scenario until the run ends, so another checkout's session, or an
install, waits for the whole run rather than taking the app between two of its
scenarios. `SIM_DESKTOP_CONTEXT` launches another build
context, such as `dev`, which resets that build's Finder folder the same way.
It refuses `prod` and `beta`, the builds people use.

Installing a build with `desktop:package` or `desktop:dev` waits, once the
build is signed, until no session in another checkout and no `sim run` holds
that build, so an install never replaces the app under someone else's test. A
session in the same checkout does not hold it up, since repackaging under one's
own device is how the app's native code is changed, and the install says that
session's device has to be started again. While an install runs, a desktop
device refuses to start and names it, since what it would drive is then that
checkout's build. `bun sim attest macos` refuses the same way before it runs
anything, and prints the checkout and commit the installed build came from.

A desktop device turns on, for sim's own process, the downloading of files
macOS has not fetched yet, and `attest macos` does the same before it starts
its run. A launchd job has that off unless its plist turns it on, and every
process the job starts inherits it, so a shell opened by an app running as a
background job has it off too. Opening a cloud-only file in the Finder folder
from such a process fails at once with EDEADLK, before the extension is asked
for it. The setting is per process
and inherited by what that process starts.

A desktop device is signed in from the command line before the app starts, so
the app comes up with an account and no window. Added signed out, with
`--signed-out` or as `desktop-signed-out` in a scenario, it starts with no
account: its daemon is disconnected, the app opens its window on sign-in, and
the test signs in through that window. A test build never opens the approval
page in a browser. The test approves the request on the network instead.

A phone is signed in by sim through the app's own sign-in calls once the app
has started, and never shows the onboarding screens. Added signed out, with
`--signed-out` or as `phone-signed-out` in a scenario, it is left on its
welcome screen, and the test signs in through the onboarding screens. The app
skips the browser on the mock network and waits for the network to settle its
request.

macOS syncs the test build's Finder folder only once it has been switched on
under File Providers in System Settings, General, Login Items & Extensions.
Until then the device stops at start and says so.

### Windows devices

A Windows device is the desktop app running in the Windows VM described
below, started and driven from this Mac. Each start sends this checkout to the
VM as a git bundle, uncommitted work included as a commit no branch points at,
checks it out in a worktree of its own on the VM's Dev Drive, installs and
builds whatever changed, and launches Electron and its daemon from source in
the VM's signed-in desktop session. `up` on a Windows device that is already
running starts it again only when the checkout has changed, so running `up`
after an edit is how a change reaches the VM. The app serves its File Explorer
folder as it does for a person, through the provider process it starts.

The VM reaches the session's network at this Mac's address on Parallels'
shared network, where the network serves the app's routes only. The device
signs in through the network's account like a CLI device, and its calls,
queries, logs and screenshots go through the VM's agent. `device open` shows
the app's window, and `device screenshot` saves the VM's screen. The window
cannot be driven yet, and `addFile` does not take a Windows device, so a
scenario adds files through the folder or on another device. Each start waits
until the provider it started serves the folder and the app has told the
daemon of it. Its library is in the test account's profile on `C:`, which is
NTFS as a person's PC is, and not on the Dev Drive, which is ReFS and hides
what a write costs on NTFS.

The VM's desktop session runs one copy of the app, so one Windows device runs
at a time across every checkout on this Mac, and a second waits for the first,
the way the macOS test build is leased. A device's first start clears its
folder in the VM and removes the app's File Explorer folder, with everything
Windows listed or downloaded for it. `down --clean` does both again, and
`prune --all` stops an app a Windows device left running when no session
holds the VM. Handing a device back deletes its folder in the VM, so a failed
run first copies the app's, the daemon's and the provider's logs, a copy of
the app's database, an `explorer.json` of the folder and a screenshot into
the device's directory in the session.

A Windows device added while `SIM_WINDOWS_BUILD=installed` is set runs the
installed test build instead, so `SIM_WINDOWS_BUILD=installed bun sim run
windows/` runs the same scenarios on it. The start sends the checkout and
installs its dependencies as a source device's start does, then builds the
`test` app's Setup.exe from it with the app's own Windows build, unsigned, and
installs it for the VM's test account, replacing any test build installed
earlier. The app then runs its bundled daemon and provider under the Bun it
ships, which a source build never runs. `SIM_WINDOWS_RUNTIME=1.3.14` ships
that Bun version instead of the VM's own, which the start downloads once, to
try a build with an older or newer Bun. The installer is built again only when
the app's, the CLI's or the packages' code, the lockfile, the Bun it ships or
the VM's own Bun, which bundles it, changes, and installed again only when the
VM holds a different one or its install folder has lost the app, so a start
after such a change builds and installs first and later starts do not. Its
folder in File Explorer is the test build's, `Sia Storage Test`. Installed and
source devices share the VM's one lease, and either kind stops whatever the
other left running. sim touches only the test build, never the beta or the
shipping app. This mode covers neither the real signing, since the build is
unsigned, nor updates from GitHub releases.

### The Windows VM

`bun sim windows create <iso>` builds a Windows 11 ARM VM in Parallels
Desktop, `sia-sim-win11` or `SIM_WINDOWS_VM`, from Microsoft's ISO,
unattended, and snapshots it as `golden`. It has a test account signed in at
every boot, OpenSSH, a Dev Drive for builds, and Bun, Git and PowerShell 7.
Installs and builds run over SSH as the VM's administrator, since Windows'
OpenSSH will not follow links a plain account created, and `bun install`
links every workspace package. What needs the desktop runs through an agent
(`src/windows/agent.ts`) that a logon task starts in the test account's
session, since a process started over SSH has none. `windows provision` runs
the setup again, `revert` goes back to a snapshot, and `status` says whether
SSH and the agent answer. The VM's passwords, SSH key and agent token are in
`~/.sia-sim/windows`, which survives a reboot as `/tmp` does not.

### Sharing a machine

Several checkouts can run sim and build at once on one machine. sim keeps
what they share under `SIM_HOME`, `/tmp/sia-sim` by default, so every checkout sees the same holds
whatever commit it is on. `bun sim status` prints, as well as this checkout's
session, what the whole machine holds and waits for: the session or run
holding the desktop test build and the checkout it was last installed from,
the live session, the native builds running against `SIM_NATIVE_BUILDS`, the
phone memory budget with the gigabytes booted phones take and the sessions
holding them, and every sim command or build waiting on any of these, with what
it waits behind. It works with no session too. Each command that waits prints
once what it waits for and who holds it, and again only when that changes.

Native builds take turns across every checkout on the machine:
`mobile:dev:*` when it rebuilds, `mobile:test:native:*`, the `gradle:*`
scripts, and the signed build in `desktop:package`, `desktop:dev` and
`desktop:release`. One runs at a time, since one Xcode or Gradle build already
uses every core, and a second beside it mostly adds the memory it holds, which
booted phones then wait for. `SIM_NATIVE_BUILDS` allows more. A build that has
to wait prints the build it waits behind and the checkout running it.

## Interactive use

From the repo root:

```
bun sim up                              # network + CLI devices phone and laptop
bun sim up --cli laptop --ios phone     # or --android droid
bun sim seed phone -n 100 --size 64k    # unique files, added through the app
bun sim converge                        # waits until every device agrees
bun sim library laptop                  # a device's files as sim compares them
bun sim call phone files.renameFile <id> new.txt   # any AppService method
bun sim sql laptop "SELECT count(*) FROM files"    # read-only, the app's own DB
bun sim sia laptop -- mv a.txt docs/    # any `sia` command as a CLI device
bun sim device kill phone               # then `device start phone`
bun sim device background phone         # and `foreground`
bun sim device locks phone              # iOS: SQLite locks it holds, read from the Mac
bun sim device ui phone                 # visible elements, for writing selectors
bun sim device tap phone --label "Add files"
bun sim up --cli laptop --desktop mac     # the desktop test build on this Mac
bun sim up --cli= --desktop mac --signed-out mac  # the same, with no account yet
bun sim up --cli= --ios phone --signed-out phone   # a phone on its welcome screen
bun sim net approval manual             # connection requests wait for approve or deny
bun sim net approve                     # also: deny, and `net auth` to list requests and keys
bun sim device open mac                 # the app's window, as launching it again does
bun sim device read mac --id files --window main   # an element's text
bun sim device ui mac --window popover  # one window's elements
bun sim device finder mac               # its Finder folder, for cp, mv, ls and rm
bun sim net offline laptop              # also: online, latency, rate, download-rate, fail
bun sim net objects                     # what the indexer holds
bun sim seed laptop --type image -n 2   # real files of a type, named the risky ways
bun sim device type phone --label "Search files" report --submit
bun sim device expect phone --text "No results found" # or --gone
bun sim device scroll-to phone --label Developers
bun sim device swipe phone down --text "Import from Files" # closes a sheet
bun sim device show phone               # the Simulator window
bun sim logs phone --scope uploader --level warn -f # filtered, following
bun sim perf phone --seconds 10         # the app process's CPU and memory
bun sim bench phone files.query '{"order":"ASC"}' # call timings, p50 and p95
bun sim schema laptop files             # tables with row counts, or columns
bun sim device capture phone before     # library, log, screen
bun sim transcript                      # every command so far, to reproduce
bun sim device tray mac                 # the status popover
bun sim device finder-state mac a.png   # downloaded, extension, type
bun sim device download mac a.png       # reads it through Finder
bun sim up --cli= --windows win         # the desktop app in the Windows VM, again after an edit
bun sim device explorer-state win a.bin # size, cloud-only, pinned, in sync
bun sim device show win                 # its File Explorer folder in an Explorer window
bun sim device screenshot win shot.png  # the VM's screen
bun sim run windows/                    # the File Explorer folder's scenarios, in the VM
bun sim down --clean
```

`down` keeps each phone's simulator or emulator leased, so the next `up` resumes it
with its data. `down --clean` hands it back to the pool and deletes the session.

Each checkout has its own session under `/tmp/sia-sim/<checkout>`, so parallel
worktrees never share a network. `--session <name>` picks another. Sessions use
shortened sync and upload timers. `bun sim up --real-timers` uses the production
ones.

### Live sessions

`bun sim up --live --ios phone` and `bun sim run --live <filter>` sign phones
into a test account on the real Sia network instead of the mock network, for a
measurement the mock network cannot give, such as how long real hosts take to
answer. The mock network still runs, as the relay sim drives each phone through,
so the device, UI and observation commands work as usual. The `net` commands
act on the mock network and do not touch the real one. A live session runs
phones only, since CLI and desktop devices sign in through the mock network's
account, so `up --live` starts none by default and refuses them, and
`run --live` skips a scenario that has one.

A live session starts from an empty account, as a mock one does. A new
`up --live` session, and each scenario in a `run --live`, first deletes every
file on the account and unpins its slabs, whatever earlier runs left. The
account is shared, so live sessions run one at a time on a Mac. A live
session's network does not start while another live session's is running, and
`run --live` refuses `--jobs` above 1.

The account is `SIM_LIVE_INDEXER_URL` and `SIM_LIVE_RECOVERY_PHRASE` in the
checkout's `.env.sim-live`, which is gitignored. It is not `.env`, since bun
loads that into every process it starts from the repo root. Use a test account,
never a personal one, since every live session deletes all of its files. Signing in from a
phrase needs the app approved in a browser, so `bun sim live login` does that
once. It opens the approval page, registers the phrase, and writes the app key
to `SIM_LIVE_APP_KEY`. A phone then connects with that key, as the app does at
every launch. `bun sim live check` says whether the account still accepts it.
Handing a live phone back to its pool deletes the app's data and, on iOS, empties
the keychain, so an idle pooled phone holds no key to the account.

The iOS simulator suspends a backgrounded app but never kills it for holding a
database lock the way a phone does (0xdead10cc). Check the cause instead: once
the phone has suspended, `locks` must show no write lock and no WAL read slot.
The kill itself needs a real phone.

## Scenarios

A scenario is a file in `scenarios/` ending `.scenario.ts`. It declares its
devices as `cli`, `phone`, `phone-signed-out`, `desktop`, `desktop-signed-out`
or `windows`, runs
steps, and records checks. Each device arrives typed by its kind, so a `cli` device has
`cli()`, `stage()` and `mount()`, a `phone` has `ui()` and `importFiles()`, and a `desktop`
device has `finderList()`, `finderRead()`, `finderWrite()`, `finderRename()`,
`finderRemove()`, `isCloudOnly()` and `extensionLog()`. A `windows` device has
the same for its File Explorer folder, `explorerList()`, `explorerRead()`,
`explorerWrite()`, `explorerRename()` and `explorerRemove()`, with
`explorerRecycle()`, which deletes a file or a folder to the Recycle Bin as
File Explorer's Delete does, `explorerPutBack()`, which restores one as the
Recycle Bin's Restore does, `explorerHash()`, which hashes a file in the VM that
is too large to bring to this Mac, `holdOpen()` and `release()`, which
have a program keep a file open that nobody else may rename or delete, and
`saveTwiceWhileSending()`, which saves a file twice in place keeping its size
and modified time, the second time once the provider has a copy of the first
in its handoff folder. Each of these is an ordinary file operation made in
the VM by the agent, which reaches the app's provider through Windows. `freeUpSpace()` and
`keepOnDevice()` choose those commands from File Explorer's own menu for the
file. `clock()` reads the VM's clock, and `forgetJournalPosition()`, run
while the app is quit, has the provider's next start find no usable position
in the change journal. `killDaemon()` kills the daemon by the pid its lock file holds, which
`daemonPid()` reads, and leaves the app to start another. `diskWritten()`
reads the write counter of the VM's `C:` drive, and `cli()` runs a `sia`
command from the worktree's source with the device's data directory.
`explorerState()` is its `finderState()`, and `explorerStates()` reads
several files in one call. It reads what File Explorer draws a file's status
icon from, whether the file is cloud-only, pinned or unpinned and whether its
placeholder is in sync, which is the tick against the sync-pending arrows.
`providerLog()` is its `extensionLog()`. `signOut()` signs out through the
app's More menu and its dialog, by UI Automation in the VM, and
`syncRootRegistered()` says whether Windows still has the folder as a sync
root. `start({ appEnv })` starts the app again with more in its environment,
such as `SIA_REMOVE_QUIET_MS`, which cuts how long the app lets the folder's
removal at sign-out go without a line from the provider.

A `cli` device's `mount()` stands in for a file manager's folder, which a
daemon alone does not have. It keeps a copy of each file opened or created
through it as a real file under the device's directory, and reaches the daemon
the way a Windows sync root provider does. It holds the daemon's mount link
open, answers its requests to remove a copy and to list the files it holds,
and tells the daemon the folder changed when it takes a file, as the macOS
extension does. `drop()` removes a copy and tells nobody, as the system does
while no daemon runs. `attach()` registers it, and it lasts for the
scenario's process, so a session driven from separate commands has none.
Finder itself is a `desktop` device.

A desktop device's `ui()` drives the app's two windows. Both show the same
status, so a step names the one it means: `ui().window('main')` or
`ui().window('popover')`. `openWindow()` and `openPopover()` put one on screen,
`isShowing(window)` says whether it is, and `read(selector)` returns an
element's text. Values a check reads carry a test id, such as `status-message`,
`files` and `step-metadata`, so a check does not depend on where a row sits.

`bun sim run [filter]` gives each scenario a fresh network and devices and writes
a report to `/tmp/sia-sim/runs/<run id>/`. `--jobs N` runs N at once, and
`--phone android` runs the `phone` devices on Android instead of iOS. A check
that fails, or a wait for the apps that times out, is a FAIL. A scenario that
never reaches its checks is an ERROR: a device did not start, a `precondition`
did not hold, or a call threw. Its error says which, and it can be the product
or the harness. Set up the situation under test with `precondition`, such as
an upload being in flight before a kill, so a missed window reads as ERROR
rather than as a product failure.
A scenario with a `desktop` device on a machine that cannot run one, off macOS
or without the test build installed, is a SKIP, which does not fail the run.
So is one with a `windows` device where Parallels or the VM is missing.

A failed scenario keeps its session directory, with every device's database,
log and a screenshot per phone, and the report names it. A phone's `ui.log`
there lists each UI action the scenario took with how long it ran, which shows
which tap or wait used a step's time. In test mode the app counts the touches
it sees. A tap on the app's own views that the count shows never arrived is
sent again, three taps at most, and `ui.log` gets a line for each lost one. A
tap on a control the platform draws, such as an alert's button, is sent once.
A launch whose app never connects leaves `launch-<n>.png` in the phone's device directory beside
the system's log for that launch, logcat on Android and the simulator's log
with any crash report on iOS, and the error quotes the first crash line found. A phone app that crashes
while a scenario is setting it up is relaunched once, and the report and the
run's summary line list the crash. A crash when the scenario itself starts
the app, such as a relaunch after a kill, fails as usual.
With `SIM_PROGRESS_FILE` set, `bun sim run` rewrites that file as JSON with
the count per verdict, the scenarios running and the latest result, for a CI
step that cannot read the job's log until the job ends. `bun sim prune` stops
what an interrupted run in this checkout left running, hands back the phones
it still held, and removes the sessions of every run that has finished,
including those kept for inspection. `--all`
also stops and removes the checkout's named sessions, including the one
`bun sim up` started, stops its Metro and Appium servers, deletes its
simulators, stops its emulators, and quits the desktop test build and removes
its Finder folder when no session holds it. It refuses while one of the
checkout's runs is in progress, and with `--force` it prunes that run too,
for CI cleanup after a cancelled job or a run that was killed. Prune never
touches another checkout's sessions.

A run shuts down its phones and stops Metro and Appium when it finishes,
unless it is given `--keep-devices` or another run in this checkout is still
going. Every sim command first shuts down this checkout's pooled phones that
no session has used for 15 minutes, which covers phones a kept or interrupted
run left booted. A phone a session still holds after `down` stays booted until
`down --clean`.

A scenario that catches a bug nobody has fixed yet sets `knownBug` to a sentence
describing it. It reports KNOWN_BUG without failing the suite, and FIXED, which
does fail it, once the bug is gone, so whoever fixed it removes the line. A bug on
one phone platform only is given as `{ ios: '...' }` or `{ android: '...' }`.

A bug that shows on some runs only, such as a race a later diff in the same
stack fixes, is given as `intermittentBug` instead. A run where it shows
reports KNOWN_BUG and one where it does not reports PASS, never FIXED, since a
pass does not show a race is gone, so the diff with the fix removes the line.
The run's summary line counts these scenarios.

Both kinds need `bugShowsAs`, the exact labels of the checks the bug fails.
An entry can give the value its check sees while the bug is present, `got`, or
a test for a value that changes between runs, `matches`. A run is the bug only
when it reaches its end and fails exactly those checks that way. A timeout, a
crash or any other failed check reports FAIL, and the report says how the run
differed from the bug. A wait the bug makes time out is caught, and what the
scenario found then is recorded as a check the bug lists.

After a scenario's own steps, the runner records standard checks on every
device: it is still running, has no download or import left in progress, holds
the same library as the other devices, points every file at an object holding
its own bytes, pins no file's bytes twice and no object for no file, and has the
bytes of every file it records as local, and on a phone runs its database in WAL
mode. They catch damage a scenario was not looking for. A scenario that breaks
one on purpose names it in `skipStandardChecks` with the reason, and a known bug
that breaks one lists its label in `bugShowsAs` like any other check.

A scenario that asserts what the apps do now, where nobody has decided that is
what they should do, sets `needsReview` to the decision needed. It passes or
fails as usual, and the report and the run's summary line list it.

- Checks are coded: a query, a library comparison, a network count, an element
  in the accessibility tree. A screenshot or a log line read by eye is not a
  check.
- Name a scenario and its checks with the behavior in plain words. The
  description says what the scenario proves.
- Drive devices through the app's own paths: `seed` and `addFile` add files the
  way each app does (the daemon's add on a CLI, the picker's import on a phone),
  and edits go through `call` on AppService methods. Use `network.inject` only
  to stand up state another device already published.
- A scenario that verifies a change you made is worth keeping. Add it here in
  the same diff.

When you tell the person you are working for that something works across
devices, cite the run id and the commit, so they can open the report on this
machine. A PR description is different, as described below.

## CI and attestation

Every PR runs the CLI-device scenarios in CI. The platform suites, iOS,
Android and macOS, run in CI only when a sim label is added to a PR or on
demand: `sim` for every platform, `sim-mobile` for iOS and Android, and
`sim-desktop` for macOS, each in its own workflow (`sim-ios.yml`,
`sim-android.yml`, `sim-macos.yml`) that `sim.yml` starts. A push while they
run cancels them. A labelled run posts each platform's result on the commit
it tested as its `sim/<platform>` commit status, and the label comes off when
every platform has ended. Running `sim.yml` by hand takes a platform and
scenario filters, to try a fix on the runner without every suite. Every
platform run uploads its report and the sessions it kept, and the CLI-device
run uploads them when it fails. A PR from a fork gets no macOS run, since its
run has no access to the signing secrets.

The macOS run signs the test app with the team's Developer ID certificate,
since a runner is never one of the Macs a development profile names, and
`scripts/macos-ci-setup.ts` grants the runner the privacy permissions sim
needs and switches the app's Finder folder on, both of which a person does
once in System Settings on their own Mac.

`bun sim attest <ios|android|macos>` runs that platform's suite on this
checkout and posts the same status from the local run. It finds the PR from the
current branch, or takes it as `--pr <number>`, which a checkout on a detached
HEAD needs. It refuses unless the
tracked files have no uncommitted changes and local HEAD is the PR's head, and
it posts nothing when the run is interrupted or skips a scenario. The release
PR needs every platform's status on its head commit. Every other PR gets them
as not required.

## Reporting a fix

A diff that changes how the apps behave shows the change in sim. The scenario
that shows the problem comes first, in the diff that adds it, with `knownBug`
describing what goes wrong, and the fix removes that line. The run before the
fix reports KNOWN_BUG and the run on it reports PASS. A change meant to make
something faster shows `bench` or `perf` numbers from before and after instead,
taken on the same device kind with the same load.

The PR description has one shape, with a small heading per section:

````markdown
#### What was wrong

What a user saw, in a sentence or two.

#### Cause

The code responsible, in one sentence.

#### Fix

What the change does.

#### Reproduction

```
bun sim run mobile/tapped-download-arrives --phone android
```

- Before: the verdict and what the failing checks saw, or the numbers.
- After: the verdict, or the numbers.

#### Screenshots

Captures from `device capture`, when the problem shows on a screen.
````

The Reproduction block holds the `bun sim run` command for the scenario, or the
`bun sim transcript` lines from the session that showed it. Before and After
give the result itself, such as `KNOWN_BUG`, the laptop keeps
`["Favorites", "keep"]`, and `PASS`, so a reviewer knows what the bug looks like
and can run the command on either commit to see it. Scenario names, commands,
file names and the values a check saw go in inline code. A run id names a
report that exists only on the machine that ran it, so it stays out of the
description.

Screenshots come from phones and the desktop app's windows, never from Finder,
whose window shows every other folder on the Mac. The Windows VM is a test
machine with nothing else on it, so a screenshot of its File Explorer window,
opened with `device show`, is fine.
