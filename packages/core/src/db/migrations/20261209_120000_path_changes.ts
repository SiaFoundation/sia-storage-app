import type { DatabaseAdapter } from '../../adapters/db'
import type { Migration } from '../types'

/*
 * path_changes records moves and deletes made on this device, for sync-down
 * to apply to another device's older file that arrives after the change
 * (`pathChanges.ts`).
 *
 *   path    The folder's or file's path when the change was made.
 *   toPath  The path it was moved or renamed to, null for a delete.
 *   at      When the change was made, in milliseconds since 1970.
 *   file    1 for a change to one file, whose path names the file, 0 for a folder.
 *   batch   The changes recorded together, which describe one end state and
 *           are applied together.
 *   restoredBatch  For a folder's delete whose folder was restored, or a
 *           file's whose file was, the last batch recorded before the
 *           restore. Null otherwise.
 *   restoredAt  When that restore was made. Null otherwise.
 *   entryFolder, entryAt  For a folder's delete whose files another device's
 *           delete of the folder, or of a folder above it, has since taken,
 *           the `trashedFolder` and `trashedAt` that delete gave them, and
 *           the same for a file's delete whose file another device's delete
 *           took, where entryFolder is null if that one trashed the file by
 *           itself. Both null while the files are in the trash entry this
 *           delete made.
 *
 * Rows are local and are dropped once older than the trash's 30 days.
 */
async function up(db: DatabaseAdapter): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS path_changes (
      path TEXT NOT NULL,
      toPath TEXT,
      at INTEGER NOT NULL,
      file INTEGER NOT NULL DEFAULT 0,
      batch INTEGER NOT NULL DEFAULT 0,
      restoredBatch INTEGER,
      restoredAt INTEGER,
      entryFolder TEXT,
      entryAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_path_changes_at ON path_changes(at);
    CREATE INDEX IF NOT EXISTS idx_path_changes_path ON path_changes(path);
    CREATE INDEX IF NOT EXISTS idx_path_changes_batch ON path_changes(batch);
    CREATE INDEX IF NOT EXISTS idx_path_changes_toPath ON path_changes(toPath);
    CREATE INDEX IF NOT EXISTS idx_path_changes_entryAt ON path_changes(entryAt);
  `)
}

export const migration_20261209_120000_path_changes: Migration = {
  id: '20261209_120000_path_changes',
  description: 'Record moves and deletes made on this device for files that arrive later.',
  up,
}
