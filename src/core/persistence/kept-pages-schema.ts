/**
 * Copies of deleted pages (v362). The nightly cleanup erases a page some days after it was deleted; just before that, in
 * the same transaction, kept-pages.ts writes the page and its rows here, so the owner can still get the text back.
 *
 *   - kept_pages: one row per erased page: where it was, when it was deleted, and whether anything besides its own labels
 *     kept it from other readers (`closed`, `limited`), because a restore must never open it further.
 *   - kept_page_rows: the page's rows as JSON, one per row of `tbl`, without vectors, search indexes and
 *     proposals about its links (link_edge_proposals). The rows `erased_refs` and `erased_claims` note what the erase
 *     withdrew elsewhere, for an ordered purge that comes too late (kept-orders.ts), and `now_at` names each page that
 *     has the copy's text now (engine-sql/moved-on.ts).
 *
 * Only the local owner's commands read these tables (gbrain pages kept). They go with their source.
 */
export const KEPT_PAGES_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS kept_pages (
  id BIGSERIAL PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  page_id BIGINT NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL,
  kept_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed BOOLEAN NOT NULL DEFAULT true,
  limited BOOLEAN NOT NULL DEFAULT true,
  restored_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS kept_page_rows (
  id BIGSERIAL PRIMARY KEY,
  kept_id BIGINT NOT NULL REFERENCES kept_pages(id) ON DELETE CASCADE,
  tbl TEXT NOT NULL,
  data JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kept_pages_slug ON kept_pages (source_id, slug);
CREATE INDEX IF NOT EXISTS idx_kept_pages_page ON kept_pages (page_id);
CREATE INDEX IF NOT EXISTS idx_kept_page_rows_kept ON kept_page_rows (kept_id, tbl);
REVOKE ALL ON kept_pages FROM PUBLIC;
REVOKE ALL ON kept_page_rows FROM PUBLIC;
DO $rls$
DECLARE target TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    FOREACH target IN ARRAY ARRAY['kept_pages','kept_page_rows'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(quote_ident(target)) AND NOT c.relrowsecurity) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      END IF;
    END LOOP;
  END IF;
END $rls$;`;
