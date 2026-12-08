import { fileHash, sha256 } from '../../src/integrity'
import { defineScenario } from '../../src/scenario'

const SIZE = 64 * 1024 * 1024

export default defineScenario({
  name: "a save made in the PC's File Explorer folder while the provider sends the one before it reaches a laptop",
  description:
    "A 64 MiB file saved in the File Explorer folder on the PC reaches the laptop, and File Explorer shows it in sync. A program then saves over it twice in place, keeping its size and modified time, and makes the second save while the provider is sending the first, between reading the file's bytes for the daemon and marking the file with that version. Nothing but the bytes tells the two saves apart, so only the file's USN shows the second, and the provider's log shows it found the second save that way. The laptop ends with the second save as the file's current version, and File Explorer shows the file in sync at that version once it has uploaded.",
  devices: { pc: 'windows', laptop: 'cli' },
  timeoutMs: 10 * 60_000,
  async run({ devices, step, check, checkEqual, waitFor }) {
    const { pc, laptop } = devices
    const original = crypto.getRandomValues(new Uint8Array(SIZE))
    const onLaptop = (hash: string) =>
      waitFor(
        'the laptop to have those bytes as the current version of race.bin',
        async () =>
          (await laptop.library()).find(
            (f) => f.name === 'race.bin' && f.current && f.uploaded && fileHash(f.hash) === hash,
          ),
        { timeoutMs: 180_000, intervalMs: 1000 },
      )
    await step('a file is saved in File Explorer', () => pc.explorerWrite('race.bin', original))
    await step('the laptop gets it', () => onLaptop(sha256(original)))
    const inSync = () =>
      waitFor(
        'race.bin to show as in sync in File Explorer',
        async () => {
          const state = await pc.explorerState('race.bin')
          return state.inSync ? state : false
        },
        { timeoutMs: 120_000, intervalMs: 1000 },
      )
    // Until then the file names the signature of the bytes the daemon has,
    // and a save that keeps it is not seen.
    await step('File Explorer shows it in sync', inSync)
    const saves = await step(
      'a program saves over it twice, the second time while the first is sent',
      () => pc.saveTwiceWhileSending('race.bin'),
    )
    const last = await step('the laptop gets the second save', () => onLaptop(saves.second))

    checkEqual(
      'the laptop holds the second save as the current version',
      fileHash(last.hash),
      saves.second,
    )
    const shown = await inSync()
    checkEqual(
      'File Explorer shows the file in sync and on the PC, at the second save',
      {
        cloudOnly: shown.cloudOnly,
        inSync: shown.inSync,
        version: fileHash(shown.identity?.split('\n')[1] ?? ''),
      },
      { cloudOnly: false, inSync: true, version: saves.second },
    )
    checkEqual(
      'the file on the PC holds the second save',
      await pc.explorerHash('race.bin'),
      saves.second,
    )
    // A second save that landed after the first was marked is an ordinary
    // save, and the checks above would pass without the USN check.
    const id = shown.identity?.split('\n')[0]
    const log = await pc.providerLog(5000)
    check(
      "the provider found the second save by the file's USN moving as it marked the first",
      log
        .split('\n')
        .some(
          (line) => line.includes('[folder] usn_moved') && line.includes(`id=${id} outcome=saved`),
        ),
    )
  },
})
