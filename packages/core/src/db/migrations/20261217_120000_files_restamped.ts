import type { DatabaseAdapter } from '../../adapters/db'
import type { Migration } from '../types'

/*
 * A folder's move or delete gives every file in the folder a new updatedAt,
 * the time of the change, so that sync carries the change to other devices.
 * The same column orders a file's versions, and the new stamps keep the
 * versions in order but no longer say when each was saved. A version another
 * device saved before the change and that arrives after it is placed among
 * them by when it was saved (`pathChanges.ts`), which needs the stamp each
 * version had before the change.
 *
 *   restampedFrom  The updatedAt the row had before a folder's move or
 *                  delete stamped it, or a move or delete of the file that a
 *                  storage-provider shell's batch made and recorded, or
 *                  before it was placed as a version arriving after one, or
 *                  moved up to make room for one.
 *   restampedTo    The updatedAt that change gave it. restampedFrom holds
 *                  only while updatedAt still equals this, since any later
 *                  write gives the row a stamp of its own.
 *
 * Both are local and null on a row no such change has stamped.
 */
async function up(db: DatabaseAdapter): Promise<void> {
  await db.execAsync(`
    ALTER TABLE files ADD COLUMN restampedFrom INTEGER;
    ALTER TABLE files ADD COLUMN restampedTo INTEGER;
  `)
}

export const migration_20261217_120000_files_restamped: Migration = {
  id: '20261217_120000_files_restamped',
  description: 'Keep the stamp a file had before a folder change stamped it.',
  up,
}
