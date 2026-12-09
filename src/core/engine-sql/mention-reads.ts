/**
 * The read `extract` (src/commands/extract.ts snapshotStampTimes) ran through `executeRaw` to stamp the pages it
 * extracted: the statement text is the caller's, so PGLite and Postgres answer as before, and the Rust store answers
 * the same member (rust/docs/store/mention-state.md).
 */
import type { MentionRaw } from './mention-pass.ts';

export interface PageStampTimeRow { slug: string; source_id: string; updated_at_iso: string }

/** The `updated_at` (UTC, microseconds) of each live page named by the parallel `slugs` and `sourceIds`; a name with no live page is absent. */
export async function readPageStampTimes(raw: MentionRaw, slugs: string[], sourceIds: string[]): Promise<PageStampTimeRow[]> {
  return raw.executeRaw<PageStampTimeRow>(
    `SELECT p.slug, p.source_id,
            to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
       FROM pages p
       JOIN unnest($1::text[], $2::text[]) AS v(slug, source_id)
         ON p.slug = v.slug AND p.source_id = v.source_id
      WHERE p.deleted_at IS NULL`,
    [slugs, sourceIds],
  );
}
