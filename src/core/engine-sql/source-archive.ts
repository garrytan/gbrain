

/** The source `archiveSource` archived. Times are `Date` on the SQL engines and ISO text on the Rust engine. */
export interface ArchivedSourceRow { id: string; name: string; archived_at: Date | string; archive_expires_at: Date | string }
/** One archived source with its page count (soft-deleted pages included). */
export interface ArchivedSourceListRow {
  id: string; name: string; archived_at: Date | string | null; archive_expires_at: Date | string | null; page_count: number;
}
