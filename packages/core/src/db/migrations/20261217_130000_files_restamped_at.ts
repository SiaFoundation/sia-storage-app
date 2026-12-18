import type { DatabaseAdapter } from '../../adapters/db'
import type { Migration } from '../types'

/*
 * `restampedFrom` places another device's older version, arriving after a
 * recorded change, among the versions that change stamped by when each was
 * saved (20261217_120000). That order holds between versions the change
 * took together. A storage-provider shell's batch can move another file
 * onto the name later, and every version it brings is newer at that name
 * than a version arriving after the earlier change, whenever each was
 * saved.
 *
 *   restampedAt  The time of the change that gave the row restampedTo, as
 *                recorded in path_changes. Null where the row had no such
 *                stamp and was only moved up to make room for another.
 *
 * Local, and null on a row no such change has stamped.
 */
async function up(db: DatabaseAdapter): Promise<void> {
  await db.execAsync(`ALTER TABLE files ADD COLUMN restampedAt INTEGER;`)
}

export const migration_20261217_130000_files_restamped_at: Migration = {
  id: '20261217_130000_files_restamped_at',
  description: 'Keep the time of the change that stamped a file.',
  up,
}
