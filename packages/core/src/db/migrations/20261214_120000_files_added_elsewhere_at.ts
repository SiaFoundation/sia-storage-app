import type { DatabaseAdapter } from '../../adapters/db'
import type { Migration } from '../types'

/*
 * files.addedAt is when a row reached this database, and it stays that: the
 * pass that trashes older versions counts its day from it. For a file another
 * device added, that is when sync brought it here, so a device signed in to a
 * full account would list every file as added minutes ago. No synced field
 * says when the other device added it either, since a photo's createdAt is
 * when it was taken.
 *
 * files.addedElsewhereAt holds the closest time every device can read: when
 * the file's first object was created on the indexer, which the device that
 * added the file did when it uploaded it, or the file's createdAt where that
 * is later. A file saved from a share link pins the sharer's object, which can
 * keep the sharer's upload time, and its createdAt is the moment it was saved,
 * so the later of the two dates it by the save. A photo's createdAt is when
 * it was taken, earlier than its upload, so the upload time wins there. The
 * column is set only where that time is earlier than addedAt, which is a row
 * sync brought here. A file added on this device uploads after it is added,
 * so the column stays null, and addedAt is its time. An indexer clock behind
 * this device's can set it on such a file, earlier than addedAt by at most
 * that difference.
 * coalesce(addedElsewhereAt, addedAt) is when the version first reached the
 * library on any device. The recent files list and the library's sort by
 * date added both order by it, through idx_files_current_firstAdded, which
 * takes the place of idx_files_current_addedAt. The lists of lost and of
 * unuploaded files still order by addedAt, but they sort the few rows they
 * filter to and never read that index, so it is dropped.
 *
 * The list reads a file as edited when an older version of it is in the
 * trash, since older versions move there a day after an edit replaces them.
 * idx_files_stackId covers only live rows, so idx_files_trashed_stack finds
 * the trashed ones by stack. An older version sync brought here already
 * trashed has a stackId of its own, so the list also matches a file of the
 * same name trashed from the same folder. idx_files_trashed_name finds those
 * rows by name and folder, where the trash's other index, on (trashedAt,
 * name), would be read whole for every file listed. SQLite also picks it for the version stamping that
 * tag changes and favorites do on trashed files, which groups a trashed
 * file's versions by name, folder and trashedAt, so it ends in trashedAt to
 * let that join seek on all three.
 *
 * The backfill reads the objects table once, grouped by file through the
 * index on objects(fileId, indexerURL), then reads the files table once, so
 * on a large library it takes about as long as reading both tables.
 */
async function up(db: DatabaseAdapter): Promise<void> {
  await db.execAsync(`
    ALTER TABLE files ADD COLUMN addedElsewhereAt INTEGER;
    UPDATE files
      SET addedElsewhereAt = max(files.createdAt, first.createdAt)
      FROM (SELECT fileId, min(createdAt) AS createdAt FROM objects GROUP BY fileId) AS first
      WHERE first.fileId = files.id AND files.kind = 'file'
        AND files.addedAt > max(files.createdAt, first.createdAt);
    CREATE INDEX IF NOT EXISTS idx_files_current_firstAdded
      ON files(coalesce(addedElsewhereAt, addedAt) DESC, id DESC)
      WHERE current = 1 AND kind = 'file' AND trashedAt IS NULL AND deletedAt IS NULL;
    DROP INDEX IF EXISTS idx_files_current_addedAt;
    CREATE INDEX IF NOT EXISTS idx_files_trashed_name
      ON files(name, coalesce(trashedFrom, ''), trashedAt)
      WHERE kind = 'file' AND trashedAt IS NOT NULL AND deletedAt IS NULL;
    CREATE INDEX IF NOT EXISTS idx_files_trashed_stack
      ON files(stackId)
      WHERE kind = 'file' AND trashedAt IS NOT NULL AND deletedAt IS NULL;
  `)
}

export const migration_20261214_120000_files_added_elsewhere_at: Migration = {
  id: '20261214_120000_files_added_elsewhere_at',
  description:
    'Record when another device added each synced file, and index the trash by name and by stack, for the recent files list.',
  up,
}
