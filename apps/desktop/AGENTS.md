---
applyTo: 'apps/desktop/**'
---

# Desktop app

On macOS, three processes: the Electron app, the daemon the app starts, and the
sandboxed File Provider extension the system loads. They cannot log to the same
place, so the rules differ by destination. On Windows the third process is the
provider described under [The Windows folder](#the-windows-folder).

## Logging from the app and the daemon

Both write files in the daemon's data directory, `~/.sia` unless `SIA_DATA_DIR`
says otherwise, through `@siastorage/logger`, taking a scope, a snake_case event
name and a field object. Nothing forwards them, and they leave the machine only
when someone attaches them to a report, so name the directory, socket or
identifier a message is about: "handoff directory is not writable" without
saying which directory is not a diagnostic.

## Logging from the extension

The extension is sandboxed and cannot reach those files, so it logs to
`os_log`. Interpolated values redact to `<private>` off-device by default, and
a sysdiagnose carries the persisted lines off the machine, so the default is
the safe one and `.public` is a decision.

Log a failure through `Logger.failure`, or `Logger.attemptFailed` where a retry
is expected to clear it, never by interpolating an error. Both take the event as
a `StaticString`, which the compiler will only accept as a literal, and leave
the reason redacted. Error text reaching the extension is the daemon's, and the
daemon quotes container paths, which hold the account name. Marking anything
else `.public` is fine only for a value that cannot carry user data: a count, a
state, a version, or a provider identifier.

Levels are not interchangeable. `notice` and `error` persist to disk, `info` is
held in memory and dropped, and `debug` is off until someone streams it.

## Errors that reach the user

`mapError` decides what Finder puts in an alert, and passes several messages
through verbatim rather than replacing them. An error string that can reach it
must carry no path and no identifier.

## The daemon

The daemon outlives the app. Started detached, it survives a crash, so the one
answering the socket at launch can be from an earlier install or a terminal.
The app asks it which build it is and who started it (`Daemon.reconcile`):
it keeps one of its own build, replaces one an earlier desktop install
started, and asks before stopping one started from a terminal or too old to
say. Quitting stops only a daemon the app owns, one it started or one a
desktop app started, so code assuming the app owns every daemon it finds is
wrong for a terminal's.

## Swift

Swift is here only where the OS requires it: the sandboxed extension, which
cannot be Electron, and the helper bundle carrying the entitlement to add the
Finder domain. A second copy of that helper sits bare in `Contents/MacOS`, with
no entitlements, as the Finder agent the daemon runs to evict Finder's copies,
read which files Finder holds and have Finder hand a file's bytes back, since
per-domain calls work only from a process whose main bundle is the app.
New surface goes in TypeScript.

## The Windows folder

On Windows the folder in File Explorer is a Cloud Files sync root, and Windows
loads nothing to serve one, so the app runs a provider process of its own
while it runs with an account (`src/main/platform/win32.ts`). A launch with no
account starts none, and runs the provider's `remove` once instead, which
takes down a folder an earlier launch left. The provider is a Bun
program in `native/windows/provider`, run under the daemon's runtime. It
reaches Windows through Bun's FFI and a C shim Bun compiles when it connects,
so it has no native build step. It calls `app.provider` on the daemon's provider
socket, holds the daemon's mount link open, and logs to `provider.log` in the
data directory through `@siastorage/logger`. It keeps where each item was when
the folder and the library last agreed in `provider/<mount id>.db` in the same
directory. Sign-out deletes it with the rest.

`folder.ts` decides what to do about each change, against the `CloudFiles`
interface. What was done while the provider was not running is found by
`stateDiff.ts` and sent by `missedChanges.ts`. Their tests run with Windows
stood in for, on a file system that ignores case as macOS's does by default.
`cloudFiles.ts`, `shim.c`, `syncRoot.ts` and `journal.ts`'s `openJournal` run
only on Windows, where the scenarios in `apps/sim/scenarios/windows` cover
them.

`testing/` holds what only tests load. `randomPass.ts` runs the missed-changes
pass against a real core library over seeded random sequences of what a person
does in the folder and checks the library afterwards, and `bun run --cwd
apps/desktop test:random` runs it for as many seeds as asked.
`randomProvider.ts` runs the whole provider the same way, with Windows stood
in for by `fakeCloud.ts`.

Opening a placeholder to read its data makes Windows fetch the whole file
first, through the provider. From the provider's own thread that open waits on
itself until the fetch times out after 60 seconds. So the provider opens a
file in the folder for its data and waits on it only once its attributes say
the bytes are on disk, and to have Windows fetch a file it opens it without
waiting. A Cloud Files call takes a handle that asks for no data. One that drops
a file's bytes, or gives it another version's, takes a handle shared with
nobody, which asks to delete rather than to read, since Windows checks sharing
only for a handle asking to read, write or delete.

## Releases

`build/release.ts` is the build CI runs: bundle, sign, notarize and staple the
app, zip it for the updater, then wrap it in a disk image and notarize and
staple that. It installs nothing. When `RELEASE_TAG` is set the tag is
the version, not `package.json`: a stable `desktop/vX.Y.Z` tag is created on
the release candidate's commit, where `package.json` still reads `X.Y.Z-rc.N`.

`build/win32.ts` builds the Windows app and its installer, and runs only on
Windows, since it copies the Electron `bun install` fetched there and the Bun
running the build, both x64: `bun run build/win32.ts <context>` from
`apps/desktop` writes the app folder to `dist/win32/<app name>`, and
Setup.exe, the full package and the release list to
`dist/win32/<app name> installer`. `--runtime <bun.exe>` ships another x64 Bun
in place of the one running the build, and `--no-provider-check` skips running
the provider's `check` with it. sim passes `--no-provider-check` for every
installer it builds, and `--runtime` to build one with another Bun. On
Windows, `build/release.ts` runs the same build for a tag, which the release
workflow's Windows job does for each app the tag builds. The daemon and the
provider are scripts for the bundled Bun runtime, and the provider compiles
its C shim when it connects, so nothing native is built. A Windows build reads
only the identity from the committed `<context>.example.env` and any `SIA_*`
variables over it, since it has no Apple settings to sign with. With the five
`AZURE_*` variables set, `build/windowsSign.ts` signs it with the Foundation's
certificate in Azure Key Vault, as SiaFoundation/desktop does, and without the
vault or certificate named it is unsigned. Squirrel signs the launcher, its
`Update.exe` and Setup.exe while it packs, through a stand-in signtool.exe
(`build/squirrelSigntool.ts`). Before anything is attached, the release
workflow installs each Windows app from its Setup.exe on an x64 and an ARM
runner, starts it with no account and uninstalls it
(`build/windowsInstallCheck.ts`).

The installer is Squirrel.Windows. Setup.exe installs per user under
`%LOCALAPPDATA%\<package>`, each version in its own `app-<version>` folder
beside Squirrel's `Update.exe` and a launcher named as the app's executable,
which the Start menu shortcut and the login item start. Squirrel runs the new
version with `--squirrel-install` or `--squirrel-updated` first, and
uninstalling runs it with `--squirrel-uninstall`, which `src/main/squirrel.ts`
handles without starting the app: once Squirrel has stopped the app, the
daemon and the provider, it has the provider take the File Explorer folder
down, since files left at its name with no sync root registered make the next
install's provider refuse the folder as taken. Squirrel gives that run 10
seconds, which a large library's teardown outlasts, so a hidden command
finishes it 20 seconds later from a copy of the runtime and the provider in
the temporary folder. The same command deletes the library, which signs
the PC out, unless a CLI daemon is running on it by then or the File
Explorer folder is still there without the provider's teardown record, the
rules signing out follows. The shipping app
shares `~/.sia` with the CLI, so files added with the CLI that had not
uploaded go with it, while the folder's own stay with the teardown. Each
context's Squirrel package id ends in `App`, because Squirrel takes every
process whose path starts with its package folder's path as its
own, and `SiaStorage` would otherwise take the beta's.

## Updates

The beta and shipping builds update themselves from the repository's GitHub
releases through Electron's autoUpdater. On macOS that is Squirrel, which
accepts only a bundle meeting the running one's code signing requirement, and
that requirement names the bundle id and the team. That is why a stable tag
builds the beta app as well as the shipping one: a beta install takes every
desktop release, and could not take a shipping zip. dev and test builds name
no `SIA_UPDATE_CHANNEL` by default, so they never check. On Windows the
updater is Squirrel.Windows, which reads a release list in place of a zip,
and only a copy Squirrel installed checks, since a copy run from a build
folder has no `Update.exe`. Squirrel compares prerelease versions as text,
so packaging pads their numbers (`squirrelVersion` in `build/win32.ts`).

An update swaps the bundle under a daemon and an extension that may both
outlive it, and the daemon refuses a handshake from an extension built for
another daemon version. The relaunched app replaces a daemon the previous
build started (`Daemon.reconcile`), and the extension exits when a handshake
fails and the plist on disk names a different daemon version than it loaded,
so fileproviderd starts the new binary.

To try an update against a local server, package a dev or test build with
`SIA_UPDATE_CHANNEL` set and launch it with `SIA_UPDATE_FEED` naming the
server's releases list.
