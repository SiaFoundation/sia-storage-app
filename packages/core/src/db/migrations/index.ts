import type { Migration } from '../types'
import { migration_0001_init_schema } from './0001_init_schema'
import { migration_0002_object_needs_sync_up } from './0002_object_needs_sync_up'
import { migration_0003_create_imports } from './0003_create_imports'
import { migration_20260916_124516_provider_feed_seq } from './20260916_124516_provider_feed_seq'
import { migration_20260925_120000_file_stack_id } from './20260925_120000_file_stack_id'
import { migration_20260925_130000_prefix_content_hashes } from './20260925_130000_prefix_content_hashes'
import { migration_20261002_120000_share_links } from './20261002_120000_share_links'
import { migration_20261004_120000_feed_departure_upserts } from './20261004_120000_feed_departure_upserts'
import { migration_20261007_120000_compose_stored_names } from './20261007_120000_compose_stored_names'
import { migration_20261028_120000_objects_feed_per_indexer } from './20261028_120000_objects_feed_per_indexer'
import { migration_20261029_120000_trash_remembers_folder } from './20261029_120000_trash_remembers_folder'
import { migration_20261102_120000_share_link_detaching } from './20261102_120000_share_link_detaching'
import { migration_20261103_120000_thumbnail_feed_stamps } from './20261103_120000_thumbnail_feed_stamps'
import { migration_20261112_120000_mount_copies } from './20261112_120000_mount_copies'
import { migration_20261118_120000_trashed_versions_index } from './20261118_120000_trashed_versions_index'
import { migration_20261119_120000_older_versions_index } from './20261119_120000_older_versions_index'
import { migration_20261125_120000_objects_file_indexer_index } from './20261125_120000_objects_file_indexer_index'
import { migration_20261209_120000_path_changes } from './20261209_120000_path_changes'
import { migration_20261214_120000_files_added_elsewhere_at } from './20261214_120000_files_added_elsewhere_at'
import { migration_20261217_120000_files_restamped } from './20261217_120000_files_restamped'
import { migration_20261217_130000_files_restamped_at } from './20261217_130000_files_restamped_at'

export const coreMigrations: Migration[] = [
  migration_0001_init_schema,
  migration_0002_object_needs_sync_up,
  migration_0003_create_imports,
  migration_20260916_124516_provider_feed_seq,
  migration_20260925_120000_file_stack_id,
  migration_20260925_130000_prefix_content_hashes,
  migration_20261002_120000_share_links,
  migration_20261004_120000_feed_departure_upserts,
  migration_20261007_120000_compose_stored_names,
  migration_20261028_120000_objects_feed_per_indexer,
  migration_20261029_120000_trash_remembers_folder,
  migration_20261102_120000_share_link_detaching,
  migration_20261103_120000_thumbnail_feed_stamps,
  migration_20261112_120000_mount_copies,
  migration_20261118_120000_trashed_versions_index,
  migration_20261119_120000_older_versions_index,
  migration_20261125_120000_objects_file_indexer_index,
  migration_20261209_120000_path_changes,
  migration_20261214_120000_files_added_elsewhere_at,
  migration_20261217_120000_files_restamped,
  migration_20261217_130000_files_restamped_at,
]

export function sortMigrations(migrations: Migration[]): Migration[] {
  return [...migrations].sort((a, b) => a.id.localeCompare(b.id))
}
