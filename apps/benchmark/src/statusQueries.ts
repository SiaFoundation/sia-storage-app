import type { AppService } from '@siastorage/core/app'
import { STATUS_INDEXER_URL } from './statusDataset'
import type { QuerySpec } from './types'

/*
 * The reads that ask which local copies have not uploaded, run against the
 * status suite's library. The first two are the desktop status window's
 * counts, rerun on every library change. The page is the uploader's poll for
 * its next 200 files, run every few seconds while uploads wait, which the
 * CLI's `sia status` and the mobile app's local-only list read in the same
 * shape. The last is the thumbnail scanner's search for local copies still
 * missing a thumbnail, run on each scanner tick.
 */
export function buildStatusQuerySpecs(app: AppService): QuerySpec[] {
  const pinned = { indexerURL: STATUS_INDEXER_URL, isPinned: false }
  return [
    {
      name: 'status.notUploaded',
      category: 'status',
      run: () => app.files.queryStats({ order: 'ASC', pinned, fileExistsLocally: true }),
    },
    {
      name: 'status.notUploadedAllVersions',
      category: 'status',
      run: () =>
        app.files.queryCount({
          order: 'ASC',
          pinned,
          fileExistsLocally: true,
          includeOldVersions: true,
        }),
    },
    {
      name: 'status.uploaderPage',
      category: 'status',
      run: () =>
        app.files.query({
          limit: 200,
          order: 'ASC',
          pinned,
          fileExistsLocally: true,
          includeThumbnails: true,
          includeOldVersions: true,
        }),
    },
    {
      name: 'status.thumbnailCandidates',
      category: 'status',
      run: () => app.thumbnails.queryCandidatePage(50, undefined, app.thumbnails.allowedTypes),
    },
  ]
}
