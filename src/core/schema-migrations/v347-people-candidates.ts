import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #9906: people pages proposed from chat facts (gbrain people, src/core/people/). Candidates are computed on read and
// never stored; two tables hold what must survive a command:
// - people_promotion_receipts: one row per promote, for resume and exact undo. `plan` names the page, the aliases the
//   owner approved and the fact rows the promote moves (with the values they move off), so it bears names: page and fact
//   purge clear it in their transactions and mark the row invalidated, after which undo refuses. The partial unique index
//   is the claim that serializes two promotes of one candidate; lease_until and lease_holder fence a resume and an undo of
//   one receipt from running at once (a lease a crash left expires).
// - people_candidate_labels: the optional model check's label per candidate (cycle.synthesize_people, off by default),
//   keyed by the evidence hash it was computed from, with the fact ids behind it (purge and withdrawal drop it by them);
//   suggested aliases are kept apart from owner-approved ones.
// Both cascade from sources, so removing a source removes its plans and labels. Both are owner-only: no grant to PUBLIC, and row-level security with no policy where the role can enable it, so a
// non-owner database role reads no row. entity_identity_reviews.git_export = 'never' marks a reject or hold built on
// private or owner-only evidence: gbrain dedupe reconcile and a repository attach never commit it. No schema.sql mirror,
// like v325's entity_identity_reviews: these tables exist only through migrations.
export const v347: Migration = {
  version: 347,
  name: 'people_candidates',
  idempotent: true,
  sql: `
CREATE TABLE IF NOT EXISTS people_promotion_receipts (
  id                 TEXT PRIMARY KEY,
  source_id          TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  source_incarnation TEXT NOT NULL,
  candidate_id       TEXT NOT NULL,
  digest             TEXT NOT NULL,
  mode               TEXT NOT NULL CHECK (mode IN ('create', 'into')),
  target_slug        TEXT NOT NULL,
  state              TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'undone', 'invalidated')),
  step               TEXT NOT NULL DEFAULT 'page' CHECK (step IN ('page', 'moves', 'done')),
  plan               JSONB NOT NULL,
  page_request_id    TEXT,
  move_request_id    TEXT,
  page_revision      TEXT,
  outcome            JSONB,
  invalidated_reason TEXT,
  lease_until        TIMESTAMPTZ,
  lease_holder       TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS people_promotion_receipts_claim ON people_promotion_receipts (source_id, candidate_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS people_promotion_receipts_target ON people_promotion_receipts (source_id, target_slug);
CREATE TABLE IF NOT EXISTS people_candidate_labels (
  source_id         TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  candidate_id      TEXT NOT NULL,
  evidence_hash     TEXT NOT NULL,
  label             TEXT NOT NULL CHECK (label IN ('person', 'public_figure', 'service_contact', 'assistant', 'not_a_person')),
  model             TEXT NOT NULL,
  suggested_aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  fact_ids          BIGINT[] NOT NULL DEFAULT '{}',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, candidate_id)
);
ALTER TABLE entity_identity_reviews ADD COLUMN IF NOT EXISTS git_export TEXT CHECK (git_export IS NULL OR git_export = 'never');
REVOKE ALL ON people_promotion_receipts FROM PUBLIC;
REVOKE ALL ON people_candidate_labels FROM PUBLIC;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles pr WHERE pg_has_role(current_user, pr.oid, 'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)) THEN
    ALTER TABLE people_promotion_receipts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE people_candidate_labels ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;
`,
};
