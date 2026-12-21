/**
 * Reference Libraries (Alexandria) metadata, grant, and session-taint ledger schema (v359).
 *
 * Strictly metadata & access-control only — zero corpus documents, chunks, or
 * autobiographical memory text live in Postgres/PGLite. Derived FTS5 indexes
 * and evictable byte-slice caches live per Brain Host under
 * $GBRAIN_HOME/.gbrain/libraries/<library_slug>/.
 */

export const LIBRARIES_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS libraries (
  library_id TEXT PRIMARY KEY,
  library_slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  backend TEXT NOT NULL CHECK (backend IN ('s3', 'local')),
  endpoint TEXT,
  region TEXT,
  bucket TEXT,
  prefix TEXT NOT NULL DEFAULT '',
  local_path TEXT,
  credential_ref TEXT,
  adapter_id TEXT NOT NULL,
  manifest_path TEXT,
  status TEXT NOT NULL DEFAULT 'attached' CHECK (status IN ('attached', 'disconnected')),
  access_epoch BIGINT NOT NULL DEFAULT 1,
  disconnect_epoch BIGINT NOT NULL DEFAULT 0,
  active_snapshot_id TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  attached_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disconnected_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS library_grants (
  library_id TEXT NOT NULL REFERENCES libraries(library_id) ON DELETE CASCADE,
  principal TEXT NOT NULL,
  granted_by TEXT,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  PRIMARY KEY (library_id, principal)
);
CREATE TABLE IF NOT EXISTS library_session_taint (
  session_id TEXT NOT NULL,
  library_slug TEXT NOT NULL,
  tainted_from_ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, library_slug)
);
CREATE INDEX IF NOT EXISTS idx_libraries_status ON libraries (status);
CREATE INDEX IF NOT EXISTS idx_library_grants_principal_active ON library_grants (principal, library_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_library_session_taint_slug ON library_session_taint (library_slug, tainted_from_ts);
REVOKE ALL ON libraries FROM PUBLIC;
REVOKE ALL ON library_grants FROM PUBLIC;
REVOKE ALL ON library_session_taint FROM PUBLIC;
DO $rls$
DECLARE target TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    FOREACH target IN ARRAY ARRAY['libraries','library_grants','library_session_taint'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(quote_ident(target)) AND NOT c.relrowsecurity) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      END IF;
    END LOOP;
  END IF;
END $rls$;`;
