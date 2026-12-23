/**
 * The signs of a claim as the withdrawal and purge ledgers keep them, in JavaScript and in SQL. `gbrain_fact_fingerprint`
 * turns all punctuation into spaces, so "margin was -12%" and "margin was 12%" share a fingerprint, and forgetting the one
 * must not end the other. Everything else that only looks different (quotes, brackets, separators, capitals) still names
 * the same claim, and a dash that may be a hyphen or a minus is kept as "?", which agrees with both: when in doubt a
 * forgotten claim stays forgotten. facts-fence.ts `claimMarks` is the finer reading a save compares by.
 *
 * `ledgerMarks` and `marksCover` must answer as the SQL functions `gbrain_fact_marks` and `gbrain_fact_marks_cover`
 * (test/migration-v361-ledger-marks.test.ts), so no class here depends on a locale or a Unicode version.
 */

/** Every currency symbol (Unicode Sc) but the dollar sign. */
const CURRENCY_BMP = '\\u00a2-\\u00a5\\u058f\\u060b\\u07fe\\u07ff\\u09f2\\u09f3\\u09fb\\u0af1\\u0bf9\\u0e3f\\u17db\\u20a0-\\u20cf\\ua838\\ufdfc\\ufe69\\uff04\\uffe0\\uffe1\\uffe5\\uffe6';
/** Characters that are neither a letter, a digit nor part of one: ASCII and Latin-1 punctuation, then the punctuation, currency, arrow, symbol, CJK punctuation, full-width and emoji blocks. */
const OTHER_BMP = '\\u0001-/:-@\\[-`{-\\u00a9\\u00ab-\\u00b1\\u00b4\\u00b6-\\u00b8\\u00bb\\u00bf\\u00d7\\u00f7\\u0e3f\\u1680\\u2000-\\u206f\\u20a0-\\u20cf\\u2100-\\u2125\\u2127-\\u2129\\u212c-\\u214f\\u2190-\\u2bff\\u2e00-\\u2e7f\\u3000-\\u3004\\u3008-\\u3020\\u3030\\ufe00-\\ufe6f\\ufeff\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65\\uffe0-\\uffe6';
const SPACES = '\\u0009-\\u000d\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
/** Currency codes in either case, because the fingerprint ignores case. An unknown one leaves the dash before it in doubt. */
const CODE = '(?:usd|eur|gbp|jpy|chf|cad|aud|nzd|cny|hkd|sgd|inr|krw|brl|mxn|sek|nok|dkk|pln|czk|huf|ils|zar)'.replace(/[a-z]/g, c => `[${c.toUpperCase()}${c}]`);
/** Longer claims get '*', every spelling: reading the signs of a long run of them takes too long, and no saved fact needs it. */
const LIMIT = 4000;
const OPEN = '\\u0001';

/** `sure`: `!=`, `<` or `>` before a number, `$` or `%` at one, and a minus or `~` that touches the amount after it and no word before it. `doubtful`: any other dash before a number. */
const patterns = (astral: string, currency: string) => {
  const other = OTHER_BMP + CURRENCY_BMP + astral + currency, symbol = `[$${CURRENCY_BMP}${currency}]`;
  const amount = `(${symbol} ?|${CODE}(?![^${other}]) ?)?\\.?[0-9]`;
  const before = `(?=[${other}]{0,20}(${CODE}[${other}]{0,5})?[0-9])(?! ?${OPEN}[-\\u2013~])`;
  return {
    other,
    sure: [
      '!=', `(?<![-\\u2013=])[<>]=?(?![^<> ]{0,60}>)(?= ?[-\\u2013~]?${amount})`,
      '\\$(?= ?[-\\u2013]? ?\\.?[0-9])', '(?<=[0-9] ?)\\$', '(?<=[0-9.] ?)%', '%(?= ?[0-9])',
      `(?<![^${other}])(?<![-~])[-\\u2013~](?=${amount})`,
    ].join('|'),
    doubtful: `(?<!${OPEN})[-\\u2013~]${before}|[\\u2014\\u2015](?=${symbol}|\\.?[0-9])(?! ?${OPEN}[-\\u2013~])|(?<=[0-9])[\\u2014\\u2015]${before}`,
  };
};

const JS = patterns('\\u{1f000}-\\u{1faff}', '\\u{11fdd}-\\u{11fe0}\\u{1e2ff}\\u{1ecb0}');
const SQL = patterns('\\U0001f000-\\U0001faff', '\\U00011fdd-\\U00011fe0\\U0001e2ff\\U0001ecb0');
const SURE = new RegExp(JS.sure, 'gu'), DOUBTFUL = new RegExp(JS.doubtful, 'gu'), OTHER = new RegExp(`[${JS.other}]+`, 'gu');
const SPACE_RUN = new RegExp(`[${SPACES}]+`, 'gu');

/** Each sign of `claim` with its place among the letters and digits: "margin was -12%" is `9- 11% `. '*' stands for every spelling. */
export function ledgerMarks(claim: string): string {
  if (claim.length > LIMIT && [...claim].length > LIMIT) return '*';
  const [first = '', ...parts] = claim.replace(/[\u0001\u0002]/g, '').replace(SPACE_RUN, ' ').replace(SURE, '\u0001$&\u0002').replace(DOUBTFUL, '\u0001?\u0002').split('\u0001');
  const length = (text: string) => [...text.replace(OTHER, '')].length;
  let place = length(first), marks = '';
  for (const part of parts) {
    const [mark, rest] = part.split('\u0002') as [string, string];
    marks += `${place}${mark.replace('\u2013', '-')} `;
    place += length(rest);
  }
  return marks;
}

/**
 * Whether two claims with the same fingerprint are one claim to the ledgers. `$` and `%` count without their place ("$5" is
 * "5$"), and a "?" agrees with any or no minus and `~` at its place.
 */
export function marksCover(a: string, b: string): boolean {
  if (a === '*' || b === '*' || a === b) return true;
  const both = new Set(`${a}${b}`.split(' '));
  const signs = (marks: string) => marks.split(' ').filter(mark => mark && !mark.endsWith('?') && !(/[-~]$/.test(mark) && both.has(`${mark.slice(0, -1)}?`)))
    .map(mark => /[$%]$/.test(mark) ? mark.slice(-1) : mark).sort().join(' ');
  return signs(a) === signs(b);
}

const sqlText = (value: string) => `'${value.replace(/'/g, "''")}'`;
const signsSql = (marks: string) => `ARRAY(SELECT CASE WHEN mark ~ '[$%]$' THEN pg_catalog.right(mark, 1) ELSE mark END AS sign FROM pg_catalog.unnest(pg_catalog.string_to_array(${marks}, ' ')) mark
        WHERE mark <> '' AND mark !~ '[?]$' AND NOT (mark ~ '[-~]$' AND pg_catalog.rtrim(mark, '-~') || '?' = ANY(pg_catalog.string_to_array(a || b, ' '))) ORDER BY sign)`;

/** SQL twins of `ledgerMarks` and `marksCover`. A database that isn't UTF-8 counts bytes, not letters, so there every row covers every spelling, as before the signs. */
const MARKS_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_fact_marks(claim TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$
      SELECT CASE WHEN pg_catalog.getdatabaseencoding() <> 'UTF8' OR pg_catalog.char_length(claim) > ${LIMIT} THEN '*' ELSE (SELECT COALESCE(pg_catalog.string_agg(m.place::text || m.mark || ' ', '' ORDER BY m.ord), '') FROM (
        SELECT part.ord, pg_catalog.translate(pg_catalog.split_part(part.text, pg_catalog.chr(2), 1), '\u2013', '-') AS mark,
          pg_catalog.sum(pg_catalog.char_length(pg_catalog.regexp_replace(CASE WHEN part.ord = 1 THEN part.text ELSE pg_catalog.split_part(part.text, pg_catalog.chr(2), 2) END, ${sqlText(`[${SQL.other}]+`)}, '', 'g')))
            OVER (ORDER BY part.ord ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS place
        FROM pg_catalog.unnest(pg_catalog.string_to_array(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(claim, pg_catalog.chr(1) || pg_catalog.chr(2), ''),
          ${sqlText(`[${SPACES}]+`)}, ' ', 'g'), ${sqlText(SQL.sure)}, pg_catalog.chr(1) || '\\&' || pg_catalog.chr(2), 'g'),
          ${sqlText(SQL.doubtful)}, pg_catalog.chr(1) || '?' || pg_catalog.chr(2), 'g'), pg_catalog.chr(1))) WITH ORDINALITY AS part(text, ord)
      ) m WHERE m.ord > 1) END
    $fn$`;
const COVER_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_fact_marks_cover(a TEXT, b TEXT) RETURNS BOOLEAN
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$
      SELECT a = '*' OR b = '*' OR a = b OR ${signsSql('a')}
        = ${signsSql('b')}
    $fn$`;
/** A ledger row's identity at a fixed length: its subject and its signs can be longer than an index entry. It is the whole primary key, so a lookup keeps the index that names the claim. */
export const LEDGER_ID_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_ledger_claim_id(source_id TEXT, visibility TEXT, subject TEXT, claim_hash TEXT, marks TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$
      SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(visibility || ' ' || claim_hash || ' ' || marks || pg_catalog.chr(10) || source_id || pg_catalog.chr(10) || subject, pg_catalog.getdatabaseencoding())), 'hex')
    $fn$`;
export const FACT_MARKS_FUNCTION_STATEMENTS = [LEDGER_ID_FUNCTION_SQL, MARKS_FUNCTION_SQL, COVER_FUNCTION_SQL] as const;
export const FACT_MARKS_FUNCTION_SQL = FACT_MARKS_FUNCTION_STATEMENTS.join(';\n');

/** A claim as one string: its fingerprint, then its signs. The fingerprint alone names every spelling, as marks '*' does in the ledgers. */
export const claimKey = (claim: { fact_hash: string; marks?: string }): string =>
  claim.marks === undefined || claim.marks === '*' ? claim.fact_hash : `${claim.fact_hash}|${claim.marks}`;

/** `claimKey`'s parts again. */
export const readClaimKey = (key: string): { fact_hash: string; marks: string } =>
  ({ fact_hash: key.slice(0, 64), marks: key.length > 64 ? key.slice(65) : '*' });

/** Claims grouped by a scope, asked as the ledgers are: whether one of them is `claim` in any spelling (`marksCover`). */
export class ClaimSet {
  private readonly held = new Map<string, Set<string>>();
  add(scope: string, claim: { fact_hash: string; marks?: string }): void {
    const key = `${scope}\u0000${claim.fact_hash}`, marks = this.held.get(key);
    if (marks) marks.add(claim.marks ?? '*');
    else this.held.set(key, new Set([claim.marks ?? '*']));
  }
  has(scope: string, claim: { fact_hash: string; marks?: string }): boolean {
    for (const marks of this.held.get(`${scope}\u0000${claim.fact_hash}`) ?? []) if (marksCover(marks, claim.marks ?? '*')) return true;
    return false;
  }
}

/** Whether `text` (its fingerprint in `fp`) is one of the claims named by the `claimKey` strings in SQL array `keys`. */
export function claimKeysMatchSql(text: string, keys: string, fp = `gbrain_fact_fingerprint(${text})`): string {
  return `(${fp} = ANY(ARRAY(SELECT left(claim_key, 64) FROM unnest(${keys}::text[]) AS claim_key)) AND EXISTS (SELECT 1 FROM unnest(${keys}::text[]) AS claim_key
    WHERE left(claim_key, 64) = ${fp} AND (length(claim_key) = 64 OR gbrain_fact_marks_cover(substr(claim_key, 66), gbrain_fact_marks(${text})))))`;
}

/** The ledgers and the columns of the primary key each had before the signs, which its lookups still probe. */
const LEDGERS = [['fact_withdrawals', 'visibility, subject, fact_hash'], ['fact_purges', 'visibility, subject, fact_hash'], ['take_purges', 'subject, claim_hash']] as const;

/** The column that keys one ledger's rows, for its CREATE TABLE and for a brain from before it. */
export const ledgerIdColumnSql = (table: typeof LEDGERS[number][0]): string =>
  `claim_id TEXT NOT NULL GENERATED ALWAYS AS (gbrain_ledger_claim_id(source_id, ${table === 'take_purges' ? "'', subject, claim_hash" : 'visibility, subject, fact_hash'}, marks)) STORED`;

/** Gives `table` its signs and keys it by them, under the name CREATE TABLE gives the key. The lookups keep the old key's columns as an index of the same size. */
const keyWithMarksSql = ([table, columns]: typeof LEDGERS[number]): string => `
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS marks TEXT NOT NULL DEFAULT '*';
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${ledgerIdColumnSql(table)};
DO $key$
DECLARE old_key TEXT;
BEGIN
  SELECT c.conname INTO old_key FROM pg_constraint c WHERE c.conrelid = '${table}'::regclass AND c.contype = 'p';
  IF old_key IS NULL OR NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = '${table}'::regclass AND c.contype = 'p' AND a.attname = 'claim_id') THEN
    IF old_key IS NOT NULL THEN EXECUTE format('ALTER TABLE ${table} DROP CONSTRAINT %I', old_key); END IF;
    ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY (claim_id);
  END IF;
END $key$;
CREATE INDEX IF NOT EXISTS ${table}_claim_idx ON ${table} (source_id, ${columns});`;
export const FACT_WITHDRAWALS_KEY_SQL = keyWithMarksSql(LEDGERS[0]);

/**
 * A gbrain from before this migration names no signs when it records a forget, and it takes any row with the claim's
 * fingerprint for "already forgotten", so for "12%" next to a forgotten "-12%" it would clear no page and still report the
 * claim as forgotten. That forget is refused until the server is upgraded; every other row it writes covers every spelling.
 */
const UNMARKED_WITHDRAWAL_SQL = `
CREATE OR REPLACE FUNCTION gbrain_mark_unmarked_withdrawal() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
  BEGIN
    IF EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = NEW.source_id AND w.visibility = NEW.visibility
        AND w.fact_hash = NEW.fact_hash AND w.subject IN ('*', NEW.subject) AND w.marks <> '*')
      AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = NEW.source_id AND w.visibility = NEW.visibility
        AND w.fact_hash = NEW.fact_hash AND w.subject IN ('*', NEW.subject) AND w.marks = '*') THEN
      RAISE EXCEPTION 'writer_upgrade_required: a claim that differs only in its signs is already forgotten here, and this gbrain cannot tell the two apart; upgrade it, then forget the claim again' USING ERRCODE = '42501';
    END IF;
    NEW.marks := '*';
    RETURN NEW;
  END
  $fn$;
ALTER TABLE fact_withdrawals ALTER COLUMN marks DROP DEFAULT;
DROP TRIGGER IF EXISTS fact_withdrawals_mark_unmarked ON fact_withdrawals;
CREATE TRIGGER fact_withdrawals_mark_unmarked BEFORE INSERT ON fact_withdrawals
  FOR EACH ROW WHEN (NEW.marks IS NULL) EXECUTE FUNCTION gbrain_mark_unmarked_withdrawal();`;

/**
 * A gbrain from before this migration drops or strikes every line on a page whose claim has a purged or forgotten
 * fingerprint, so saving a page there would remove the kept "12%" next to a purged "-12%" for good. Such a save is refused:
 * a write that knows the signs says so with the setting gbrain.ledger_marks, and only a page that holds such a line is read.
 */
const UNSIGNED_PAGE_WRITE_SQL = `
CREATE OR REPLACE FUNCTION gbrain_keep_signed_claims() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
  DECLARE body TEXT;
  BEGIN
    IF COALESCE(current_setting('gbrain.ledger_marks', true), '') = '1' OR NEW.deleted_at IS NOT NULL
      OR (NEW.content_hash IS NOT DISTINCT FROM OLD.content_hash AND NEW.body_generation IS NOT DISTINCT FROM OLD.body_generation) THEN RETURN NEW; END IF;
    body := COALESCE(NEW.compiled_truth, '') || COALESCE(NEW.timeline, '');
    IF EXISTS (SELECT 1 FROM (SELECT visibility, fact_hash FROM fact_purges WHERE source_id = OLD.source_id AND marks <> '*'
          UNION SELECT visibility, fact_hash FROM fact_withdrawals WHERE source_id = OLD.source_id AND marks <> '*') l
        JOIN facts f ON f.source_id = OLD.source_id AND f.source_markdown_slug = OLD.slug AND f.expired_at IS NULL
          AND f.visibility = l.visibility AND gbrain_fact_fingerprint(f.fact) = l.fact_hash
        WHERE strpos(body, f.fact) = 0 OR strpos(body, '~~' || f.fact) > 0) THEN
      RAISE EXCEPTION 'writer_upgrade_required: this page holds a fact that differs only in its signs from a forgotten or purged one, and this gbrain would remove both; upgrade it, then save the page again' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
DROP TRIGGER IF EXISTS pages_keep_signed_claims ON pages;
CREATE TRIGGER pages_keep_signed_claims BEFORE UPDATE ON pages
  FOR EACH ROW EXECUTE FUNCTION gbrain_keep_signed_claims();`;

/** Migration v361, which a purge replay into an older brain also runs first (belief/purge-mirror.ts). Safe to run again. */
export const FACT_LEDGER_MARKS_SQL = `
${FACT_MARKS_FUNCTION_SQL};
${LEDGERS.map(keyWithMarksSql).join('')}
${UNMARKED_WITHDRAWAL_SQL}
${UNSIGNED_PAGE_WRITE_SQL}
`;
