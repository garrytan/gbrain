export const EPISODE_ENROLLMENTS_TABLE = 'episode_enrollments' as const;
export const EPISODE_CLEANUP_CLAIMS_TABLE = 'episode_source_cleanup_claims' as const;
export const DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS = 15 * 60_000;

export const EPISODE_REMOVAL_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS episode_source_cleanup_claims (
  source_incarnation UUID PRIMARY KEY REFERENCES sources(incarnation) ON DELETE CASCADE,
  claim_id           UUID NOT NULL,
  source_id          TEXT NOT NULL,
  operation          TEXT NOT NULL CHECK (operation IN ('remove', 'purge', 'expired_purge')),
  holder             TEXT NOT NULL,
  claimed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > claimed_at)
);`,
  `CREATE INDEX IF NOT EXISTS episode_source_cleanup_claims_expires_idx
  ON episode_source_cleanup_claims (expires_at);`,
  `REVOKE ALL ON episode_source_cleanup_claims FROM PUBLIC;`,
  `DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper))
    AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass('episode_source_cleanup_claims') AND NOT c.relrowsecurity) THEN
    ALTER TABLE episode_source_cleanup_claims ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;`,
];

export const EPISODE_REMOVAL_SCHEMA_SQL = `\n${EPISODE_REMOVAL_SCHEMA_STATEMENTS.join('\n')}\n`;
