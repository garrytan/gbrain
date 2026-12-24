/**
 * The signs of a claim as the withdrawal and purge ledgers keep them, in JavaScript and in SQL. `gbrain_fact_fingerprint`
 * turns all punctuation into spaces, so "margin was -12%" and "margin was 12%" share a fingerprint, and forgetting the one
 * must not end the other. Everything else that only looks different (quotes, brackets, separators, capitals) still names
 * the same claim, and a mark that can be read two ways agrees with both: when in doubt a forgotten claim stays forgotten.
 * facts-fence.ts `claimMarks` is the finer reading a save compares by.
 *
 * Two claims with one fingerprint have the same words, so each mark is kept with the number of its word. `ledgerMarks` and
 * `marksCover` must answer as the SQL functions `gbrain_fact_marks` and `gbrain_fact_marks_cover`
 * (test/migration-v361-ledger-marks.test.ts), so no class here depends on a locale or a Unicode version.
 */

/**
 * Characters folded to a space before hashing, so punctuation variants of one
 * claim share a fingerprint. Explicit (not [[:punct:]]) so the SQL and the JS
 * overlay agree regardless of database locale; non-ASCII letters survive.
 * `+` and `#` are kept ("C++", "C#", "F#" never collide with "C" or "F"), and a
 * dot folds only when a space, another dot or the end follows it, so sentence
 * periods fold while ".NET", "Node.js" and "3.5" keep theirs.
 */
export const FINGERPRINT_PUNCTUATION = '!"$%&\'()*,-/:;<=>?@[\\]^_`{|}~\u2018\u2019\u201a\u201c\u201d\u201e\u00ab\u00bb\u2039\u203a\u2013\u2014\u2015\u2026\u00b7\u2022\u00a1\u00bf';
const SPACES = '\\u0009-\\u000d\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
/** Every currency symbol (Unicode Sc) but the dollar sign: the fingerprint keeps these as part of the word. */
const CURRENCY = '\\u00a2-\\u00a5\\u058f\\u060b\\u07fe\\u07ff\\u09f2\\u09f3\\u09fb\\u0af1\\u0bf9\\u0e3f\\u17db\\u20a0-\\u20cf\\ua838\\ufdfc\\ufe69\\uff04\\uffe0\\uffe1\\uffe5\\uffe6';
/** Longer claims get '*', every spelling: no saved fact needs its signs read, and a long run of them would fill the ledger. */
const LIMIT = 4000;
/** Stands for an arrow or a bracket, which look like `<` and `>`. */
const EITHER = '\\u0002';
const classOf = (chars: string) => chars.replace(/[\\\]\[^-]/g, '\\$&').replace(/[^\0-\u007f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const BREAK = classOf(FINGERPRINT_PUNCTUATION) + SPACES + EITHER;

/** The same patterns for both engines. `-` is a hyphen, a minus or an en dash here, and `\u2014` any longer dash. */
const RE = {
  space: `[${SPACES}]+`,
  arrow: '<-+ |[-=]+>|<[<>]+|>>+',
  bracket: '<([^<>]{0,200}[^<> ,;/(])>',
  /** What stands before a word, and the word. */
  piece: `((?:[${BREAK}]|\\.(?=[${BREAK}.]|$))*)((?:[^${BREAK}.]|\\.(?![${BREAK}.]|$))+|$)`,
  number: '^[^A-Za-z0-9]{0,3}[0-9]',
  amount: `^[${CURRENCY}]?\\.?[0-9]`,
  code: '^([Uu][Ss][Dd]|[Ee][Uu][Rr]|[Gg][Bb][Pp]|[Jj][Pp][Yy]|[Cc][Hh][Ff]|[Cc][Aa][Dd]|[Aa][Uu][Dd]|[Nn][Zz][Dd]|[Cc][Nn][Yy]|[Hh][Kk][Dd]|[Ss][Gg][Dd]|[Ii][Nn][Rr]|[Kk][Rr][Ww]|[Bb][Rr][Ll]|[Mm][Xx][Nn]|[Ss][Ee][Kk]|[Nn][Oo][Kk]|[Dd][Kk][Kk]|[Pp][Ll][Nn]|[Cc][Zz][Kk]|[Hh][Uu][Ff]|[Ii][Ll][Ss]|[Zz][Aa][Rr])$',
  short: '^[A-Za-z]{1,4}$',
  /** A minus that touches the amount after it and no word before it. */
  minus: '[^-\\u2014/]-([$] ?)?$',
  /** Any other dash there, and an amount that opens a parenthesis, which is a loss in accounting: "($12 million)". */
  dash: '-|\\u2014[^ ]*$', loss: '[(][^ ]* ?$', after: '^[%$]?-([ .,;:)]|$)',
  /** "US$5" and "$US 5". */
  dollar: '^([Uu][Ss]|[Aa][Uu]|[Cc][Aa]|[Nn][Zz]|[Hh][Kk]|[Ss][Gg]|[Nn][Tt]|[Mm][Xx])$',
  /** A `$` after a number may as well belong to the word behind it ("5 $ACME"). */
  ticker: '[^$%]+[$][^$% ]*$',
} as const;
const JS = Object.fromEntries(Object.entries(RE).map(([name, source]) => [name, new RegExp(source, 'gu')])) as Record<keyof typeof RE, RegExp>;
const is = (name: keyof typeof RE, text: string) => text.search(JS[name]) >= 0;
const unitsOf = (text: string) => text.replace(/[^$%]/g, '');

/**
 * The marks at each number of `claim`, each after the number of its word. `-` is a minus, `--` one beside a long dash, `?`
 * what may be one, `~` a long dash apart from the number. `<`, `<=`, `>`, `>=` and `!` compare, and `:` may be any of them.
 * `$` and `%` are the units of the consecutive numbers that start there, and `*` is a unit in doubt. '*' alone stands for
 * every spelling.
 */
export function ledgerMarks(claim: string): string {
  if (claim.length > LIMIT && [...claim].length > LIMIT) return '*';
  const text = ` ${claim} `.replace(JS.space, ' ').replace(/\u2013/g, '-').replace(/\u2015/g, '\u2014').replace(JS.arrow, '\u0002').replace(JS.bracket, '\u0002$1\u0002');
  const words = [...text.matchAll(JS.piece)].filter(piece => piece[0] !== '').map(([, gap, word]) => ({ gap: gap!, word: word!, number: is('number', word!) }));
  let marks = '', units = '', start = 0;
  let pending = '';
  for (const [i, { gap, word, number }] of words.entries()) {
    if (!number) continue;
    const previous = words[i - 1], next = words[i + 1];
    const short = previous !== undefined && is('short', previous.word);
    const code = previous !== undefined && (is('code', previous.word) || (is('dollar', previous.word) && (gap.startsWith('$') || previous.gap.includes('$'))));
    const before = code ? previous!.gap + gap.replace(/^ +/, '') : gap;
    const after = next?.gap ?? '';
    const compared = before.includes('\u0002') || (before.includes('<') && before.includes('>')) || /[<>].*[^<>!]=|=.*[<>]/.test(before) || (short && !code && /[<>\u0002][^ ]{0,3} ?$/.test(previous!.gap)) ? ':'
      : before.includes('!=') ? '!' : /[<>]=?/.exec(before)?.[0] ?? '';
    const sign = is('amount', word) && is('minus', before) && !(code && gap.startsWith('-')) && !(previous?.number && /^[$%]*-/.test(gap)) ? (before.includes('\u2014') ? '--' : '-')
      : is('dash', before) || (previous?.number && gap.startsWith('\u2014')) || (short && !code && /[-(][^ ]{0,3} ?$/.test(previous!.gap)) || is('loss', before) || is('after', after) ? '?' : before.includes('\u2014') ? '~' : '';
    if (!previous?.number) { start = i + 1; units = unitsOf(before); }
    pending += `${compared && `${i + 1}${compared} `}${sign && `${i + 1}${sign} `}`;
    units += next && !next.number && next.word && is('ticker', after) ? `${unitsOf(after)}*` : unitsOf(after);
    if (next?.number) continue;
    units = units.includes('*') ? '*' : units.replace(/([$%])\1+/g, '$1');
    marks += `${units && `${start}${units} `}${pending}`;
    pending = '';
  }
  return marks;
}

/**
 * Whether two claims with the same fingerprint are one claim to the ledgers. A clear mark needs the same one, or one that
 * can be read two ways, at its number. A unit may be missing there when the other claim has it elsewhere ("5 to 10%").
 */
export function marksCover(a: string, b: string): boolean {
  if (a === '*' || b === '*' || a === b) return true;
  const [left, right] = [a, b].map(marks => marks.split(' ').filter(Boolean)) as [string[], string[]];
  const fits = (marks: string[], other: string[]) => marks.every(mark => {
    const [place, sign] = [mark.replace(/[^0-9]+$/, ''), mark.replace(/^[0-9]+/, '')];
    if (/^[?:~*]$/.test(sign)) return true;
    if (!/[$%]/.test(sign)) return [mark, ...(sign === '-' ? ['--', '?', '~'] : sign === '--' ? ['-', '?'] : [':']).map(held => `${place}${held}`)].some(held => other.includes(held));
    const units = other.filter(held => /[$%*]$/.test(held));
    return units.find(held => held.replace(/[^0-9]+$/, '') === place) === undefined
      ? [...sign].every(unit => units.some(held => held.includes(unit)))
      : units.includes(mark) || units.includes(`${place}*`);
  });
  return fits(left, right) && fits(right, left);
}

const sqlText = (value: string) => `'${value.replace(/'/g, "''")}'`;
const has = (name: keyof typeof RE, text: string) => `${text} ~ ${sqlText(RE[name])}`;
const unitsSql = (text: string) => `pg_catalog.regexp_replace(${text}, '[^$%]', '', 'g')`;

/** SQL twins of `ledgerMarks` and `marksCover`. A database that isn't UTF-8 counts bytes, not letters, so there every row covers every spelling, as before the signs. */
const MARKS_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_fact_marks(claim TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$
      SELECT CASE WHEN pg_catalog.getdatabaseencoding() <> 'UTF8' OR pg_catalog.char_length(claim) > ${LIMIT} THEN '*' ELSE (
        WITH piece AS (
          SELECT p.ord, p.part[1] AS gap, p.part[2] AS word, ${has('number', 'p.part[2]')} AS number
          FROM pg_catalog.regexp_matches(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.regexp_replace(' ' || claim || ' ', ${sqlText(RE.space)}, ' ', 'g'), '\u2013\u2015', '-\u2014'),
            ${sqlText(RE.arrow)}, pg_catalog.chr(2), 'g'), ${sqlText(RE.bracket)}, pg_catalog.chr(2) || '\\1' || pg_catalog.chr(2), 'g'), ${sqlText(RE.piece)}, 'g') WITH ORDINALITY AS p(part, ord)
          WHERE p.part[1] <> '' OR p.part[2] <> ''
        ), near AS (
          SELECT ord, gap, word, number, COALESCE(pg_catalog.lag(word) OVER w, '') AS last_word, COALESCE(pg_catalog.lag(gap) OVER w, '') AS last_gap,
            COALESCE(pg_catalog.lag(number) OVER w, false) AS follows, COALESCE(pg_catalog.lead(gap) OVER w, '') AS after, COALESCE(pg_catalog.lead(number) OVER w, false) AS leads, COALESCE(pg_catalog.lead(word) OVER w, '') AS next_word
          FROM piece WINDOW w AS (ORDER BY ord)
        ), coded AS (
          SELECT *, ${has('short', 'last_word')} AS short, ${has('code', 'last_word')} OR (${has('dollar', 'last_word')} AND (pg_catalog.left(gap, 1) = '$' OR pg_catalog.strpos(last_gap, '$') > 0)) AS code
          FROM near WHERE number
        ), read AS (
          SELECT *, CASE WHEN code THEN last_gap || pg_catalog.ltrim(gap, ' ') ELSE gap END AS before,
            pg_catalog.sum(CASE WHEN follows THEN 0 ELSE 1 END) OVER (ORDER BY ord) AS run
          FROM coded
        ), marked AS (
          SELECT ord, run,
            CASE WHEN pg_catalog.strpos(before, pg_catalog.chr(2)) > 0 OR (pg_catalog.strpos(before, '<') > 0 AND pg_catalog.strpos(before, '>') > 0) OR before ~ '[<>].*[^<>!]=|=.*[<>]' OR (short AND NOT code AND last_gap ~ '[<>\\u0002][^ ]{0,3} ?$') THEN ':'
              WHEN pg_catalog.strpos(before, '!=') > 0 THEN '!' ELSE COALESCE(pg_catalog.substring(before, '[<>]=?'), '') END AS compared,
            CASE WHEN ${has('amount', 'word')} AND ${has('minus', 'before')} AND NOT (code AND pg_catalog.left(gap, 1) = '-') AND NOT (follows AND gap ~ '^[$%]*-') THEN CASE WHEN pg_catalog.strpos(before, '\u2014') > 0 THEN '--' ELSE '-' END
              WHEN ${has('dash', 'before')} OR (follows AND pg_catalog.left(gap, 1) = '\u2014') OR (short AND NOT code AND last_gap ~ '[-(][^ ]{0,3} ?$')
                OR ${has('loss', 'before')} OR ${has('after', 'after')} THEN '?' WHEN pg_catalog.strpos(before, '\u2014') > 0 THEN '~' ELSE '' END AS sign,
            CASE WHEN follows THEN '' ELSE ${unitsSql('before')} END || ${unitsSql('after')} || CASE WHEN next_word <> '' AND NOT leads AND ${has('ticker', 'after')} THEN '*' ELSE '' END AS unit
          FROM read
        ), runs AS (
          SELECT run, pg_catalog.min(ord)::text AS start, CASE WHEN pg_catalog.bool_or(unit ~ '[*]$') THEN '*' ELSE pg_catalog.regexp_replace(pg_catalog.string_agg(unit, '' ORDER BY ord), '([$%])\\1+', '\\1', 'g') END AS units,
            pg_catalog.string_agg(CASE WHEN compared = '' THEN '' ELSE ord::text || compared || ' ' END || CASE WHEN sign = '' THEN '' ELSE ord::text || sign || ' ' END, '' ORDER BY ord) AS signs
          FROM marked GROUP BY run
        ) SELECT COALESCE(pg_catalog.string_agg(CASE WHEN units = '' THEN '' ELSE start || units || ' ' END || signs, '' ORDER BY run), '') FROM runs) END
    $fn$`;
/** The marks in array `x` that `y` contradicts. */
const conflictSql = (x: string, y: string) => `EXISTS (SELECT 1 FROM (SELECT mark, pg_catalog.rtrim(mark, '-<>=!$%') AS place FROM pg_catalog.unnest(${x}) mark WHERE mark <> '' AND mark !~ '[?:~*]$') m
          WHERE CASE WHEN m.mark !~ '[$%]$' THEN m.mark <> ALL(${y}) AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(CASE WHEN m.mark ~ '--$' THEN ARRAY['-', '?'] WHEN m.mark ~ '-$' THEN ARRAY['--', '?', '~'] ELSE ARRAY[':'] END) held WHERE m.place || held = ANY(${y}))
            WHEN EXISTS (SELECT 1 FROM pg_catalog.unnest(${y}) held WHERE held ~ '[$%*]$' AND pg_catalog.rtrim(held, '$%*') = m.place) THEN m.mark <> ALL(${y}) AND m.place || '*' <> ALL(${y})
            ELSE EXISTS (SELECT 1 FROM (VALUES ('$'), ('%')) unit(sign) WHERE pg_catalog.strpos(m.mark, unit.sign) > 0 AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(${y}) held WHERE pg_catalog.strpos(held, unit.sign) > 0)) END)`;
const COVER_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_fact_marks_cover(a TEXT, b TEXT) RETURNS BOOLEAN
    LANGUAGE SQL IMMUTABLE STRICT AS $fn$
      SELECT a = '*' OR b = '*' OR a = b OR (SELECT NOT (${conflictSql('s.x', 's.y')}
        OR ${conflictSql('s.y', 's.x')}) FROM (SELECT pg_catalog.string_to_array(a, ' ') AS x, pg_catalog.string_to_array(b, ' ') AS y) s)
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

/** Every line of the Facts and Takes tables in `body`, the width of its padding aside. A space before a `|` stays: after a backslash it tells a cell's end from an escaped pipe. */
export const tableLinesSql = (body: string) => `SELECT btrim(regexp_replace(line, '\\s+', ' ', 'g')) AS line
            FROM regexp_matches(${body}, '<!--- gbrain:(?:facts|takes){1,1}?:begin -->(.*?)<!--- gbrain:(?:facts|takes):end -->', 'g') AS fence CROSS JOIN LATERAL unnest(string_to_array(fence[1], E'\\n')) AS line`;

/** The fingerprint of each cell of a row from `tableLinesSql`, but for struck ones, read as fence-shared.ts `parseRowCells` reads the claim. */
export const rowClaimsSql = (line: string) => `(SELECT gbrain_fact_fingerprint(regexp_replace(regexp_replace(regexp_replace(replace(cell, '\\|', '|'), '<br\\s*/?>', E'\\n', 'gi'),
            'gbrain&#58;((?:facts|takes):(?:begin|end))', 'gbrain:\\1', 'g'), 'gbrain&amp;((?:amp;)*#58;(?:facts|takes):(?:begin|end))', 'gbrain&\\1', 'g'))
          FROM regexp_matches(${line}, '((?:\\\\[|]|[^|])+)', 'g') AS part CROSS JOIN LATERAL regexp_replace(part[1], '^${RE.space}|${RE.space}$', '', 'g') AS cell WHERE cell !~ '^~~.+~~$')`;

/**
 * A gbrain from before this migration drops or strikes every line on a page whose claim has a purged or forgotten
 * fingerprint, so saving a page there would remove the kept "12%" next to a purged "-12%" for good. Such a save is refused:
 * a write that knows the signs says so with the setting gbrain.ledger_marks. Any other must keep the whole row of each
 * such claim in the Facts and Takes tables, in any column order; the same words in another row or in the prose don't
 * count. The body of a page stored in segments isn't in the row, so there no other write may change the body while the
 * page has such a fact or take.
 */
const UNSIGNED_PAGE_WRITE_SQL = `
CREATE OR REPLACE FUNCTION gbrain_keep_signed_claims() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
  DECLARE signed TEXT[];
  BEGIN
    IF COALESCE(current_setting('gbrain.ledger_marks', true), '') = '1' OR NEW.deleted_at IS NOT NULL
      OR (NEW.content_hash IS NOT DISTINCT FROM OLD.content_hash AND NEW.body_generation IS NOT DISTINCT FROM OLD.body_generation) THEN RETURN NEW; END IF;
    signed := ARRAY(SELECT fact_hash FROM fact_purges WHERE source_id = OLD.source_id AND marks <> '*'
      UNION SELECT fact_hash FROM fact_withdrawals WHERE source_id = OLD.source_id AND marks <> '*'
      UNION SELECT claim_hash FROM take_purges WHERE source_id = OLD.source_id AND marks <> '*');
    IF signed = '{}' THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM (${tableLinesSql("COALESCE(OLD.compiled_truth, '') || COALESCE(OLD.timeline, '')")}
          EXCEPT ALL ${tableLinesSql("COALESCE(NEW.compiled_truth, '') || COALESCE(NEW.timeline, '')")}) gone
        CROSS JOIN LATERAL ${rowClaimsSql('gone.line')} AS claims(hash) WHERE claims.hash = ANY(signed))
      OR ('segmented' IN (OLD.body_storage, NEW.body_storage) AND NEW.body_generation IS DISTINCT FROM OLD.body_generation AND (EXISTS (SELECT 1 FROM facts f
        WHERE f.source_id = OLD.source_id AND f.source_markdown_slug = OLD.slug AND f.row_num IS NOT NULL AND f.expired_at IS NULL AND gbrain_fact_fingerprint(f.fact) = ANY(signed))
        OR EXISTS (SELECT 1 FROM takes t WHERE t.page_id = OLD.id AND t.active AND gbrain_fact_fingerprint(t.claim) = ANY(signed)))) THEN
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
-- The order a page save takes them in, so that one from a server still running waits instead of deadlocking.
DO $lock$ BEGIN
  LOCK TABLE pages IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE fact_withdrawals, fact_purges, take_purges IN ACCESS EXCLUSIVE MODE;
END $lock$;
${FACT_MARKS_FUNCTION_SQL};
${LEDGERS.map(keyWithMarksSql).join('')}
${UNMARKED_WITHDRAWAL_SQL}
${UNSIGNED_PAGE_WRITE_SQL}
`;
