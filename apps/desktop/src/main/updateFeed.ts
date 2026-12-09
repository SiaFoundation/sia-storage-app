/*
 * Which release, if any, an installed build should update to.
 *
 * The feed is the repository's GitHub releases. Every package in the monorepo
 * releases there, so desktop releases are picked out by their `desktop/v` tag,
 * and each carries one zip per build context it shipped. A stable release
 * carries a beta zip as well as the shipping one, which is what moves a beta
 * install from `1.2.0-rc.3` to `1.2.0` and on to the next train's candidates.
 * The two contexts have different bundle ids and the updater only replaces a
 * bundle with one signed under the same id, so each install reads only its
 * own context's zip. A Windows build reads its context's release list in place
 * of a zip, and downloads the package that list names from the same release.
 *
 * No Electron here, so the choice can be tested on its own.
 */

import { compareVersions, isCandidate, parseVersion } from './versions'

/** `beta` takes candidates and stable releases, `stable` takes stable ones only. */
export type UpdateChannel = 'beta' | 'stable'

/** The fields of a GitHub release this reads. */
export type FeedRelease = {
  tag_name: string
  draft: boolean
  assets: Array<{ name: string; browser_download_url: string }>
}

export type AvailableUpdate = {
  version: string
  /** The zip the updater downloads and installs, or on Windows the release list. */
  url: string
  /** Every file the release carries, by name. */
  files: Record<string, string>
}

const TAG_PREFIX = 'desktop/v'

/**
 * The newest release on `channel` that is newer than `current` and carries
 * this context's `asset`, or null. A release whose build failed has none, so
 * it is passed over rather than offered and then failing.
 */
export function pickUpdate(
  releases: FeedRelease[],
  options: {
    channel: UpdateChannel
    /**
     * The update zip's file name, or on Windows the release list's, with
     * `{version}` in place of the version, as packaging wrote it.
     */
    asset: string
    current: string
  },
): AvailableUpdate | null {
  let update: AvailableUpdate | null = null
  for (const release of releases) {
    if (release.draft || !release.tag_name.startsWith(TAG_PREFIX)) continue
    const version = release.tag_name.slice(TAG_PREFIX.length)
    if (!parseVersion(version)) continue
    if (options.channel === 'stable' && isCandidate(version)) continue
    if (compareVersions(version, update?.version ?? options.current) <= 0) continue
    const name = options.asset.replace('{version}', version)
    const asset = release.assets.find((a) => a.name === name)
    if (!asset) continue
    update = {
      version,
      url: asset.browser_download_url,
      files: Object.fromEntries(release.assets.map((a) => [a.name, a.browser_download_url])),
    }
  }
  return update
}

/** What the local feed answers one request from Squirrel.Windows. */
export type WindowsFeedAnswer =
  | { status: 200; body: string }
  | { status: 302; location: string }
  | { status: 404 }

/**
 * Squirrel.Windows reads `<feed>/RELEASES`, which lists a package per line as
 * `<sha1> <file name> <size>`, then downloads each package it applies from
 * `<feed>/<file name>`, checking it against the SHA1. A release attaches the
 * list under a name of its own, `<App>-<version>-x64-RELEASES`, since the beta
 * and the shipping app share a stable release, so GitHub cannot be the feed.
 * The local feed serves the list it fetched and sends a request for a package
 * the list names on to that release's asset.
 */
export function windowsFeedAnswer(
  path: string,
  offer: { releases: string; files: Record<string, string> } | null,
): WindowsFeedAnswer {
  if (!offer) return { status: 404 }
  let name: string
  try {
    name = decodeURIComponent(new URL(path, 'http://feed').pathname.slice(1))
  } catch {
    return { status: 404 }
  }
  if (name === 'RELEASES') return { status: 200, body: offer.releases }
  const listed = offer.releases.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[1] === name)
  const location = listed ? offer.files[name] : undefined
  return location ? { status: 302, location } : { status: 404 }
}
