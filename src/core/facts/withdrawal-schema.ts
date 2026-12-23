import { requireLedgerPoliciesSql } from '../derived-state-maintainers.ts';
import { FACT_MARKS_FUNCTION_SQL, FACT_MARKS_FUNCTION_STATEMENTS, FACT_WITHDRAWALS_KEY_SQL, LEDGER_ID_FUNCTION_SQL, ledgerIdColumnSql } from './claim-marks.ts';

/**
 * Characters folded to a space before hashing, so punctuation variants of one
 * claim share a fingerprint. Explicit (not [[:punct:]]) so the SQL and the JS
 * overlay agree regardless of database locale; non-ASCII letters survive.
 * `+` and `#` are kept ("C++", "C#", "F#" never collide with "C" or "F"), and a
 * dot folds only when a space, another dot or the end follows it, so sentence
 * periods fold while ".NET", "Node.js" and "3.5" keep theirs.
 */
export const FINGERPRINT_PUNCTUATION = '!"$%&\'()*,-/:;<=>?@[\\]^_`{|}~\u2018\u2019\u201a\u201c\u201d\u201e\u00ab\u00bb\u2039\u203a\u2013\u2014\u2015\u2026\u00b7\u2022\u00a1\u00bf';

/** JS twin of gbrain_fact_normalize for text the database already lowercased and space-collapsed. */
export function normalizeLoweredClaim(claim: string): string {
  let out = '';
  for (const char of claim) out += FINGERPRINT_PUNCTUATION.includes(char) ? ' ' : char;
  return out.replace(/ +/g, ' ').replace(/\.(?=[. ]|$)/g, ' ').replace(/ +/g, ' ').replace(/^ | $/g, '');
}

// Built-ins are schema-qualified instead of pinning search_path on these SQL
// functions, which must stay inlinable (an index expression uses them); the
// results are byte-identical (test/fact-fingerprint-search-path.test.ts).
const NORMALIZE_CLAIM_SQL = `pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '${FINGERPRINT_PUNCTUATION.replace(/'/g, "''")}', '${' '.repeat([...FINGERPRINT_PUNCTUATION].length)}'), '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|$)', ' ', 'g'), ' +', ' ', 'g'), ' ')`;

/** Locale-folded fingerprint expression for legacy ledger matching; does not change installed SQL functions. */
export function factFingerprintV2Sql(claim: string): string {
  return `pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(${NORMALIZE_CLAIM_SQL}, 'UTF8')), 'hex')`.replace(/\bclaim\b/g, () => claim);
}

/** The fingerprint SQL functions, also re-created on their own by the search_path migration. */
export const FACT_FINGERPRINT_FUNCTION_STATEMENTS = [
  `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint_v1(claim TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$
      SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.btrim(claim)), '[[:space:]]+', ' ', 'g'), 'UTF8')), 'hex')
    $fn$`,
  `CREATE OR REPLACE FUNCTION gbrain_fact_normalize(claim TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT ${NORMALIZE_CLAIM_SQL} $fn$`,
  // Inlined rather than calling gbrain_fact_normalize: index builds resolve
  // functions with a restricted search_path, so the index expression must
  // reference only built-ins.
  `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint(claim TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(${NORMALIZE_CLAIM_SQL}, 'UTF8')), 'hex') $fn$`,
] as const;

/**
 * Durable withdrawal survives deletion/recreation of the derived facts index.
 *
 * `subject` scopes a withdrawal to the entity whose fact was forgotten (the
 * withdrawn row's entity_slug). '*' applies to every subject: a subjectless
 * fact cannot say whom it was about, and rows recorded before subject scoping
 * keep their source-wide reach, so an upgrade never resurrects a forgotten
 * claim. A withdrawal matches a fact when `subject = '*' OR subject =
 * entity_slug`. Fingerprints fold case, whitespace and punctuation (v174);
 * ledger rows written earlier carry the exact v1 fingerprint and keep
 * matching through gbrain_fact_fingerprint_v1.
 */
/**
 * GBRA-574 A1: whether row `r`'s entity is unbacked, as SQL: a bare name key (no directory, the form conversation
 * extraction keeps for a full name with no page, entities/resolve-on-save.ts) with no live page at that slug in the
 * row's source (`source`, default `r.source_id`). Withdrawal and purge treat such a fact as subject '*': forgetting or
 * purging it is source-wide, and a withdrawal or tombstone of its claim under any subject reaches it, so a later page or
 * re-key never brings a forgotten claim back. Spelled here so the guards import no module outside the schema inputs.
 */
export function unbackedEntitySql(r: string, source = `${r}.source_id`): string {
  return `COALESCE(strpos(${r}.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = ${source} AND unbacked_page.slug = ${r}.entity_slug AND unbacked_page.deleted_at IS NULL), false)`;
}

/**
 * GBRA-574: whether withdrawal subject `subject` (SQL) is an owned memory page (a member page or the scope page). Such a
 * withdrawal stays on that page (GST-359 D, GST-2346), so it never reaches a row on an unbacked name key.
 */
export function ownedMemorySubjectSql(subject: string): string {
  return `(starts_with(${subject}, 'memory/members/') OR ${subject} = 'memory/scope')`;
}

/** Whether row `r` sits on an owned memory page (a member page or the scope page), as SQL (access/member-facts.ts onOwnedMemoryPageSql). */
export function ownedMemoryPageRowSql(r: string): string {
  return `(starts_with(COALESCE(${r}.source_markdown_slug, ''), 'memory/members/') OR COALESCE(${r}.source_markdown_slug, '') = 'memory/scope')`;
}

/**
 * Whether ledger row `l` (fact_withdrawals, fact_purges or take_purges) is about claim `text`, for two claims that share a
 * fingerprint: the fingerprint ignores signs, so "-12%" and "12%" share one, and `marks` holds the signs of the claim that
 * was forgotten or purged. '*' covers every spelling: rows from before the column (v361) and from a gbrain that does not know it.
 */
export function ledgerMarksSql(l: string, text: string): string {
  return `(${l}.marks = '*' OR gbrain_fact_marks_cover(${l}.marks, gbrain_fact_marks(${text})))`;
}

/** `alias.marks`, or '*' on a brain whose schema predates the column (v361), for a read that may run before the migration. */
export function ledgerMarksColumnSql(alias: string): string {
  return `COALESCE(to_jsonb(${alias})->>'marks', '*')`;
}

/**
 * The one rule for whether withdrawal row `w` reached fact row `f` when it was made (recordFactWithdrawal's reach), as
 * SQL: every subject ('*'), the fact's entity, any subject but an owned memory page for an unbacked entity, or the owned
 * memory page it sits on. `unbacked` is `f`'s unbacked-entity test, for a caller that computed it once per row.
 * access/member-facts.ts withdrawalReachedFactSql, the embedding backfill and the insert guards all build it here, so
 * the schema fragments need no module outside the schema inputs.
 */
export function withdrawalReachedRowSql(w: string, f: string, unbacked = unbackedEntitySql(f), marks = ledgerMarksSql(w, `${f}.fact`)): string {
  return `(${marks} AND (${w}.subject = '*' OR ${w}.subject = COALESCE(${f}.entity_slug, '*') OR (${unbacked} AND NOT ${ownedMemorySubjectSql(`${w}.subject`)}) OR (${ownedMemoryPageRowSql(f)} AND ${w}.subject = ${f}.source_markdown_slug)))`;
}

/**
 * The one rule for whether withdrawal row `w` covers fact row `f`, as SQL (access/member-facts.ts withdrawalCoversFactSql):
 * GST-2346: a fact on a member page only by that page's own withdrawals; any other fact as withdrawalReachedRowSql.
 */
export function withdrawalCoversRowSql(w: string, f: string, unbacked = unbackedEntitySql(f), marks = ledgerMarksSql(w, `${f}.fact`)): string {
  return `(${marks} AND CASE WHEN starts_with(COALESCE(${f}.source_markdown_slug, ''), 'memory/members/') THEN ${w}.subject = ${f}.source_markdown_slug
    ELSE ${withdrawalReachedRowSql(w, f, unbacked, 'true')} END)`;
}

/**
 * withdrawalCoversRowSql in two parts that each keep a fact_withdrawals_claim_idx probe: the rule holds exactly when `keyed`
 * holds, or `rowUnbacked` holds for `f` and `subjectReachesUnbacked` for `w` and `f`. `keyed` is every arm but the
 * unbacked-entity one, behind a subject list that index can probe. The unbacked-entity test reads `pages`, so it
 * gates the second probe from outside: inside the withdrawal subquery it would cost the probe its (visibility, fact_hash)
 * Index Cond. `subjectReachesUnbacked` leaves out what `keyed` covers, which also keeps Postgres from hashing that probe
 * over every withdrawal of the source.
 */
export function withdrawalCoversRowSplitSql(w: string, f: string, marks = ledgerMarksSql(w, `${f}.fact`)): { keyed: string; rowUnbacked: string; subjectReachesUnbacked: string } {
  const keyedArms = withdrawalCoversRowSql(w, f, 'false', 'true');
  return {
    keyed: `(${marks} AND ${w}.subject = ANY(ARRAY['*', COALESCE(${f}.entity_slug, '*'), ${f}.source_markdown_slug]) AND ${keyedArms})`,
    rowUnbacked: `(NOT starts_with(COALESCE(${f}.source_markdown_slug, ''), 'memory/members/') AND ${unbackedEntitySql(f)})`,
    subjectReachesUnbacked: `(${marks} AND NOT ${ownedMemorySubjectSql(`${w}.subject`)} AND NOT ${keyedArms})`,
  };
}

/**
 * The insert and update guard that stamps a row matching a withdrawal as withdrawn. GST-2346: a row on a member page
 * (memory/members/<id>) matches only that page's own withdrawals: it is its member's own, a withdrawal made later still expires it, and the member's
 * save checks the withdrawals of claims that member reads (facts/single-prepare.ts), so a claim it never read cannot
 * expire the row it saves. GBRA-574: a row on an unbacked name key matches a withdrawal of its claim under any subject but an owned memory page.
 * Any other row matches as withdrawalCoversRowSql says, the scope page's own withdrawals included (scope_page_withdrawal_guards). #7632/#7659: a writing role that RLS keeps from reading fact_withdrawals is refused
 * (derived-state-maintainers.ts requireLedgerPoliciesSql) instead of saving the row active. Re-created alone by the
 * member_page_withdrawal_scope, guard_ledgers_fail_closed and scope_page_withdrawal_guards migrations.
 */
export const FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_preserve_fact_withdrawal() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE withdrawn TIMESTAMPTZ;
    BEGIN
      IF NEW.expired_at IS NULL THEN
        ${requireLedgerPoliciesSql('fact_withdrawals', ['SELECT'], '        ')}
        -- Serializes insertion with source-locked withdrawal, including a
        -- concurrent reimport. Ordinary row locks work on both engines.
        PERFORM id FROM sources WHERE id = NEW.source_id FOR SHARE;
        SELECT min(w.withdrawn_at) INTO withdrawn FROM fact_withdrawals w
          WHERE w.source_id = NEW.source_id AND w.visibility = NEW.visibility AND ${withdrawalCoversRowSql('w', 'NEW')}
            AND w.fact_hash IN (gbrain_fact_fingerprint(NEW.fact), gbrain_fact_fingerprint_v1(NEW.fact));
        IF withdrawn IS NOT NULL THEN
          NEW.expired_at := withdrawn;
          NEW.valid_until := LEAST(COALESCE(NEW.valid_until, withdrawn), withdrawn);
        END IF;
      END IF;
      RETURN NEW;
    END
    $fn$`;

export const FACT_WITHDRAWAL_SCHEMA_STATEMENTS = [
  LEDGER_ID_FUNCTION_SQL,
  `CREATE TABLE IF NOT EXISTS fact_withdrawals (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    visibility TEXT NOT NULL CHECK (visibility IN ('private','world')),
    subject TEXT NOT NULL DEFAULT '*',
    fact_hash TEXT NOT NULL,
    marks TEXT NOT NULL DEFAULT '*',
    withdrawn_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ${ledgerIdColumnSql('fact_withdrawals')},
    PRIMARY KEY (claim_id)
  )`,
  ...FACT_FINGERPRINT_FUNCTION_STATEMENTS,
  ...FACT_MARKS_FUNCTION_STATEMENTS,
  FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL,
  `DROP TRIGGER IF EXISTS facts_preserve_withdrawal ON facts`,
  `CREATE TRIGGER facts_preserve_withdrawal BEFORE INSERT OR UPDATE OF fact, source_id, visibility, entity_slug, expired_at ON facts
    FOR EACH ROW EXECUTE FUNCTION gbrain_preserve_fact_withdrawal()`,
] as const;

/** The ledger and the function its key is computed with, for the schema files. */
export const FACT_WITHDRAWALS_TABLE_SQL = FACT_WITHDRAWAL_SCHEMA_STATEMENTS.slice(0, 2).join(';\n') + ';';

export const FACT_WITHDRAWAL_SCHEMA_SQL = FACT_WITHDRAWAL_SCHEMA_STATEMENTS.join(';\n') + ';\n';

/** Only explicit existing withdrawal markers are safe to infer on upgrade. */
export const FACT_WITHDRAWAL_BACKFILL_SQL = `INSERT INTO fact_withdrawals(source_id, visibility, fact_hash, marks, withdrawn_at)
  SELECT source_id, visibility, gbrain_fact_fingerprint(fact), '*', min(expired_at)
  FROM facts f WHERE expired_at IS NOT NULL AND context LIKE '%forgotten:%'
    AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility
      AND w.fact_hash = gbrain_fact_fingerprint(f.fact) AND gbrain_fact_marks_cover(w.marks, gbrain_fact_marks(f.fact)))
  GROUP BY source_id, visibility, gbrain_fact_fingerprint(fact)
  ON CONFLICT DO NOTHING`;

/** Subject-scoped withdrawal keys; existing rows keep the source-wide '*' subject. */
export const FACT_WITHDRAWAL_SUBJECT_SQL = `ALTER TABLE fact_withdrawals ADD COLUMN IF NOT EXISTS subject TEXT NOT NULL DEFAULT '*';
${FACT_MARKS_FUNCTION_SQL};${FACT_WITHDRAWALS_KEY_SQL}
` + FACT_WITHDRAWAL_SCHEMA_SQL;

/**
 * Punctuation-folded fingerprints (migration v174). Existing rows keep their
 * exact (v1) hash and still match; a v2 row is added wherever a fact row still
 * carries the claim text, facts that became matching are expired like the
 * trigger would, and the fingerprint index keys claim lookups.
 */
export const FACT_WITHDRAWAL_NORMALIZED_SQL = FACT_WITHDRAWAL_SCHEMA_SQL + `
INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, marks, withdrawn_at)
  SELECT DISTINCT w.source_id, w.visibility, w.subject, gbrain_fact_fingerprint(f.fact), w.marks, w.withdrawn_at
  FROM fact_withdrawals w JOIN facts f ON f.source_id = w.source_id AND f.visibility = w.visibility
    AND gbrain_fact_fingerprint_v1(f.fact) = w.fact_hash
  ON CONFLICT DO NOTHING;
DROP INDEX IF EXISTS idx_facts_withdrawal_fingerprint;
CREATE INDEX idx_facts_withdrawal_fingerprint ON facts (source_id, visibility, gbrain_fact_fingerprint(fact));
UPDATE facts f SET expired_at = w.withdrawn_at, valid_until = LEAST(COALESCE(f.valid_until, w.withdrawn_at), w.withdrawn_at)
  FROM (SELECT source_id, visibility, subject, fact_hash, marks, min(withdrawn_at) AS withdrawn_at FROM fact_withdrawals
    GROUP BY source_id, visibility, subject, fact_hash, marks) w
  WHERE f.expired_at IS NULL AND f.source_id = w.source_id AND f.visibility = w.visibility
    AND (w.subject = '*' OR w.subject = f.entity_slug) AND gbrain_fact_fingerprint(f.fact) = w.fact_hash AND ${ledgerMarksSql('w', 'f.fact')};
`;

/**
 * A forget's ledger row for claim $3 ($1 source, $2 visibility, $4 subject, $5 time or null for now). No row, and none
 * returned, when one already covers the claim under that subject, one from before the marks included.
 */
export const INSERT_WITHDRAWAL_SQL = `INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,marks,withdrawn_at)
  SELECT $1::text,$2::text,$4::text,gbrain_fact_fingerprint($3::text),gbrain_fact_marks($3::text),COALESCE($5::timestamptz,now())
  WHERE NOT EXISTS (SELECT 1 FROM fact_withdrawals every_spelling WHERE every_spelling.source_id=$1::text AND every_spelling.visibility=$2::text
    AND every_spelling.subject=$4::text AND every_spelling.fact_hash=gbrain_fact_fingerprint($3::text) AND every_spelling.marks='*')
  ON CONFLICT DO NOTHING RETURNING fact_hash`;

/** Copy withdrawals onto the canonical entity without removing the source subject (used before a separate delete step can still abort). */
export const COPY_WITHDRAWAL_SUBJECT_SQL = `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, marks, withdrawn_at)
  SELECT $1, visibility, $3, fact_hash, marks, withdrawn_at FROM fact_withdrawals
  WHERE source_id = $1 AND subject = $2 AND $2 <> $3 ON CONFLICT DO NOTHING`;

/** Rename/merge: withdrawals follow the entity ($1 source, $2 old slug, $3 new slug). */
export const MOVE_WITHDRAWAL_SUBJECT_SQL = `WITH moved AS (
    DELETE FROM fact_withdrawals WHERE source_id = $1 AND subject = $2 AND $2 <> $3
    RETURNING visibility, fact_hash, marks, withdrawn_at
  )
  INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, marks, withdrawn_at)
  SELECT $1, visibility, $3, fact_hash, marks, withdrawn_at FROM moved ON CONFLICT DO NOTHING`;
