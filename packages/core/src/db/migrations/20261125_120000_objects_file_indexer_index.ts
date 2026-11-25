import type { DatabaseAdapter } from '../../adapters/db'
import type { Migration } from '../types'

/*
 * The counts of files waiting to upload, the uploader's next batch, the upload
 * stats, the size of local copies not backed up and the pass that trashes
 * older versions each ask whether a file has an object on a given indexer, by
 * fileId and indexerURL together. The only index on fileId holds fileId
 * alone, so each check reads the object row itself. That row carries the
 * file's slab list, a few kilobytes, so each check reads a page of its own.
 *
 * Keyed on both, the index answers the check without the row. It replaces the
 * fileId index, whose lookups and the files foreign key's cascade it serves as
 * well, so an object write updates no more indexes than before.
 *
 * Building it reads every object row once, so on a large library this
 * migration takes as long as reading the whole objects table.
 */
async function up(db: DatabaseAdapter): Promise<void> {
  await db.execAsync(`
    CREATE INDEX IF NOT EXISTS idx_objects_fileId_indexerURL ON objects(fileId, indexerURL);
    DROP INDEX IF EXISTS idx_objects_fileId;
  `)
}

export const migration_20261125_120000_objects_file_indexer_index: Migration = {
  id: '20261125_120000_objects_file_indexer_index',
  description: 'Index objects by file and indexer together, replacing the index by file alone.',
  up,
}
