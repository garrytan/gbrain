/**
 * The marks in a claim that change a number or a comparison (#13216), in JavaScript and in SQL. `gbrain_fact_fingerprint`
 * turns them into spaces, so "is -5" and "is 5", or "< 5%" and "> 5%", share a fingerprint and are still two facts.
 * `claimMarks` and the SQL function `gbrain_fact_marks` must return the same text for every claim, because one writes the
 * withdrawal and purge ledgers and both read them (test/migration-v365-ledger-marks.test.ts). So neither uses a character
 * class whose meaning depends on a locale or a Unicode version: every class is a list of code points.
 */

/** Characters that are neither a letter, a digit nor part of one: ASCII and Latin-1 punctuation, then the punctuation, currency, arrow, symbol, CJK punctuation, full-width and emoji blocks. */
const OTHER_BMP = '\\u0001-/:-@\\[-`{-\\u00a9\\u00ab-\\u00b1\\u00b4\\u00b6-\\u00b8\\u00bb\\u00bf\\u00d7\\u00f7\\u0e3f\\u1680\\u2000-\\u206f\\u20a0-\\u20cf\\u2100-\\u214f\\u2190-\\u2bff\\u2e00-\\u2e7f\\u3000-\\u3004\\u3008-\\u3020\\u3030\\ufe00-\\ufe6f\\ufeff\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65\\uffe0-\\uffe6';
const SPACES = '\\u0009-\\u000d\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
const CURRENCY = '[$\\u00a2-\\u00a5\\u0e3f\\u20a0-\\u20cf\\uff04\\uffe0\\uffe1\\uffe5\\uffe6]';

/**
 * `<`, `>`, `!=`, `$`, `%`, a minus or `~` before a number or an amount, `-`, `/`, `:`, `*`, `^` or `,` between two digits,
 * the plus or minus of a grade or blood group ("BBB-", "O-"), an amount in parentheses ("(12%)", a loss in accounting),
 * and foot and inch marks. It reads text whose whitespace is single spaces, and no part of it can match a long run.
 */
const marksPattern = (other: string): string => {
  const after = `(?<![^${other}])`, before = `(?![^${other}])`;
  return [
    '[<>]=?', '!=', '[$%]',
    '(?<=[0-9] ?)[-\\u2013/:*^](?= ?[0-9])',
    '(?<=[0-9]),(?=[0-9])',
    `${after}[-\\u2013~](?= ?(${CURRENCY}|[A-Z]{3}${before})? ?\\.?[0-9])`,
    `(?<=${after}[A-Z]{1,3})[-\\u2013]${before}`,
    `\\((?= ?(${CURRENCY} ?[0-9.,]{1,30} ?[^${other}]{0,3}|[0-9.,]{1,30} ?%) ?\\))`,
    '(?<=[0-9])[\'"\\u2019\\u201d]',
  ].join('|');
};

const JS_OTHER = `${OTHER_BMP}\\u{1f000}-\\u{1faff}`;
const SQL_OTHER = `${OTHER_BMP}\\U0001f000-\\U0001faff`;
const MARKS = new RegExp(marksPattern(JS_OTHER), 'gu');
const OTHER = new RegExp(`[${JS_OTHER}]+`, 'gu');
const SPACE_RUN = new RegExp(`[${SPACES}]+`, 'gu');
const MARK_ALIAS: Readonly<Record<string, string>> = { '\u2013': '-', '\u2019': "'", '\u201d': '"' };

/**
 * Each mark of `claim` with its place among the letters and digits: "margin was -12%" is `9- 11% `. Text that differs only
 * in other punctuation, capitals or spacing has the same marks.
 */
export function claimMarks(claim: string): string {
  const text = claim.replace(SPACE_RUN, ' ');
  let marks = '', place = 0, read = 0;
  for (const { 0: mark, index } of text.matchAll(MARKS)) {
    for (const _ of text.slice(read, index).replace(OTHER, '')) place++;
    read = index;
    marks += `${place}${MARK_ALIAS[mark] ?? mark} `;
  }
  return marks;
}

const sqlText = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** SQL twin of `claimMarks`. It brackets each mark with chr(1) and chr(2), which no mark holds, and counts the letters and digits between them. */
export const FACT_MARKS_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_fact_marks(claim TEXT) RETURNS TEXT
    LANGUAGE SQL IMMUTABLE STRICT COST 1000 AS $fn$
      SELECT COALESCE(pg_catalog.string_agg(m.place::text || m.mark || ' ', '' ORDER BY m.ord), '') FROM (
        SELECT part.ord, pg_catalog.translate(pg_catalog.split_part(part.text, pg_catalog.chr(2), 1), '\u2013\u2019\u201d', '-''"') AS mark,
          pg_catalog.sum(pg_catalog.char_length(pg_catalog.regexp_replace(CASE WHEN part.ord = 1 THEN part.text ELSE pg_catalog.split_part(part.text, pg_catalog.chr(2), 2) END, ${sqlText(`[${SQL_OTHER}]+`)}, '', 'g')))
            OVER (ORDER BY part.ord ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS place
        FROM pg_catalog.unnest(pg_catalog.string_to_array(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(claim, pg_catalog.chr(1) || pg_catalog.chr(2), ''),
          ${sqlText(`[${SPACES}]+`)}, ' ', 'g'), ${sqlText(marksPattern(SQL_OTHER))}, pg_catalog.chr(1) || '\\&' || pg_catalog.chr(2), 'g'), pg_catalog.chr(1))) WITH ORDINALITY AS part(text, ord)
      ) m WHERE m.ord > 1
    $fn$`;

/** A claim as one string: its fingerprint, then its marks. The fingerprint alone names every spelling, as marks '*' does in the ledgers. */
export const claimKey = (claim: { fact_hash: string; marks?: string }): string =>
  claim.marks === undefined || claim.marks === '*' ? claim.fact_hash : `${claim.fact_hash}|${claim.marks}`;

/** `claimKey`'s parts again. */
export const readClaimKey = (key: string): { fact_hash: string; marks: string } =>
  ({ fact_hash: key.slice(0, 64), marks: key.length > 64 ? key.slice(65) : '*' });

/** Whether `text` (its fingerprint in `fp`) is one of the claims named by the `claimKey` strings in SQL array `keys`. */
export function claimKeysMatchSql(text: string, keys: string, fp = `gbrain_fact_fingerprint(${text})`): string {
  return `(${fp} = ANY(ARRAY(SELECT left(claim_key, 64) FROM unnest(${keys}::text[]) AS claim_key)) AND (${fp} = ANY(${keys}::text[]) OR ${fp} || '|' || gbrain_fact_marks(${text}) = ANY(${keys}::text[])))`;
}
