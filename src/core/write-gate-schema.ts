/**
 * #5575 write gate storage DDL: one canonical copy used by the schema
 * migration and, through scripts/build-schema.ts FRAGMENTS, by fresh-install
 * DDL.
 *
 * write_gate_receipts: one row per non-allow verdict (flag, quarantine) on a
 * persisted target, deduped on (target_table, target_id, content_hash,
 * detector_version); the unique index leads with (target_table, target_id),
 * so it also serves per-target lookups (ENG-22). A rejected write leaves no
 * row: its persistence request receipt records the refusal. No matched text
 * is stored, only pattern names. Pruned by `pruneWriteGateReceipts`.
 *
 * write_gate_holds: quarantined facts and takes (B4), kept out of the facts
 * and takes tables so no reader needs a new filter. `payload` is the row as
 * the writer would have inserted it; it is never searched or embedded.
 * A hold remembers its page two ways. `page_id` is the page's permanent id (no
 * foreign key: a purged page's audit row is removed by the purge sweeps, by id);
 * a hold with a `page_id` is the page's whatever the page is called. A hold
 * with neither column set was written before any page took its slug and
 * matches by slug until a page is created there. `page_candidates` marks a
 * hold the upgrade could not tie to one page (the slug names a page created
 * after the hold, or its rename history names another, or two pages qualify): it
 * stays unbound, is held for every candidate page and for the page now at its
 * slug, and `gbrain doctor` lists it. Never set by a writer.
 *
 * Deduped per kind of hold, so the keys are disjoint: a bound hold on
 * (source_id, page_id, fingerprint, detector_version), an unbound one on
 * (source_id, slug, fingerprint, detector_version); a candidate-marked hold has no
 * key. The same content arriving again re-opens a released or dropped hold.
 */

/**
 * Bumped whenever the pattern table changes meaning; stored on every receipt
 * and hold, and in the legacy-scan baseline v227 records (a brain created
 * under this detector owes no scan of rows its writers already gated).
 */
export const WRITE_GATE_DETECTOR_VERSION = 2;

/** Config key v227 seeds: the detector version and per-table max ids when the gate went live (eligibility/scan.ts). */
export const WRITE_GATE_SCAN_BASELINE_KEY = 'write_gate.scan_baseline';

/**
 * write_gate_hold_rechecks: held writes a purge kept only because the rename record still led to another page,
 * each with the version the purge saw (`holdVersionSql`, write-gate-binding.ts) and the ids of the pages it kept the
 * held write for (a purge of a middle name scrubs the rename record that led to them). Two pages purged side by side can
 * each keep a held write for the other; the maintenance sweep (write-gate-recheck.ts, run by bookkeeping_gc) checks
 * these again and deletes a held write no page row is left for. Append-only: no unique key, so a purge never waits on
 * another purge's note, and a purge never locks the held write it notes. Shared by the v337 migration.
 */
export const WRITE_GATE_HOLD_RECHECKS_SQL = `
CREATE TABLE IF NOT EXISTS write_gate_hold_rechecks (
  id               BIGSERIAL PRIMARY KEY,
  source_id        TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  hold_id          BIGINT NOT NULL,
  observed_version TEXT NOT NULL,
  survivor_ids     BIGINT[] NOT NULL DEFAULT '{}',
  queued_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS write_gate_hold_rechecks_queue_idx ON write_gate_hold_rechecks (queued_at, id);
CREATE INDEX IF NOT EXISTS write_gate_hold_rechecks_hold_idx ON write_gate_hold_rechecks (hold_id);
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper))
    AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass('write_gate_hold_rechecks') AND NOT c.relrowsecurity) THEN
    ALTER TABLE write_gate_hold_rechecks ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;
`;

/**
 * #11935: revision-bound, strictly non-promoting owner acknowledgments on
 * write_gate_receipts. Never changes trust_tier or activation eligibility.
 */
export const WRITE_GATE_RECEIPT_ACKS_SQL = `
ALTER TABLE write_gate_receipts
  ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS acknowledged_by TEXT,
  ADD COLUMN IF NOT EXISTS acknowledged_revision TEXT;
`;

export const WRITE_GATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS write_gate_receipts (
  id               BIGSERIAL PRIMARY KEY,
  target_table     TEXT NOT NULL CHECK (target_table IN ('pages','facts','takes','timeline_entries','write_gate_holds')),
  target_id        TEXT NOT NULL,
  source_id        TEXT,
  content_hash     TEXT NOT NULL,
  tier             TEXT NOT NULL,
  detector_version INTEGER NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('flag','quarantine')),
  reason_families  TEXT[] NOT NULL DEFAULT '{}',
  reasons          TEXT[] NOT NULL DEFAULT '{}',
  detector_error   BOOLEAN NOT NULL DEFAULT false,
  request_id       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_at  TIMESTAMPTZ,
  acknowledged_by  TEXT,
  acknowledged_revision TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS write_gate_receipts_target_idx ON write_gate_receipts (target_table, target_id, content_hash, detector_version);
CREATE INDEX IF NOT EXISTS write_gate_receipts_seen_idx ON write_gate_receipts (last_seen_at);
CREATE TABLE IF NOT EXISTS write_gate_holds (
  id               BIGSERIAL PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('fact','take')),
  source_id        TEXT NOT NULL,
  slug             TEXT NOT NULL DEFAULT '',
  fingerprint      TEXT NOT NULL,
  detector_version INTEGER NOT NULL,
  tier             TEXT NOT NULL,
  reason_families  TEXT[] NOT NULL DEFAULT '{}',
  reasons          TEXT[] NOT NULL DEFAULT '{}',
  detector_error   BOOLEAN NOT NULL DEFAULT false,
  payload          JSONB NOT NULL,
  write_origin     JSONB,
  request_id       TEXT,
  status           TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held','released','dropped')),
  seen_count       INTEGER NOT NULL DEFAULT 1,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at       TIMESTAMPTZ,
  decided_by       TEXT,
  page_id          BIGINT,
  page_candidates  BIGINT[]
);
CREATE UNIQUE INDEX IF NOT EXISTS write_gate_holds_bound_dedupe_idx ON write_gate_holds (source_id, page_id, fingerprint, detector_version) WHERE page_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS write_gate_holds_unbound_dedupe_idx ON write_gate_holds (source_id, slug, fingerprint, detector_version) WHERE page_id IS NULL AND page_candidates IS NULL;
CREATE INDEX IF NOT EXISTS write_gate_holds_page_idx ON write_gate_holds (source_id, page_id) WHERE status = 'held' AND page_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS write_gate_holds_status_idx ON write_gate_holds (status, source_id, id);
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass('write_gate_receipts') AND NOT c.relrowsecurity) THEN
      ALTER TABLE write_gate_receipts ENABLE ROW LEVEL SECURITY;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass('write_gate_holds') AND NOT c.relrowsecurity) THEN
      ALTER TABLE write_gate_holds ENABLE ROW LEVEL SECURITY;
    END IF;
  END IF;
END $rls$;
${WRITE_GATE_HOLD_RECHECKS_SQL}`;
