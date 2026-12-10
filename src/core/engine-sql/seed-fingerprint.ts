/** SQL probes that identify the primary's persisted withdrawal fingerprint semantics: the database's locale name, and the
 * fingerprints of probe strings whose lowercasing differs between locales ("I" folds to a dotless i under a Turkish locale). */
export const SEED_FINGERPRINT_CONTEXT_SQL = `SELECT
  (SELECT datctype FROM pg_database WHERE datname = current_database()) AS datctype,
  gbrain_fact_fingerprint(E'Alpha\\u0085Beta.') AS current_85,
  gbrain_fact_fingerprint_v1(E'Alpha\\u0085Beta.') AS v1_85,
  gbrain_fact_fingerprint(E'Alpha\\u1680Beta.') AS current_1680,
  gbrain_fact_fingerprint(U&'\\24B6') AS current_circled,
  gbrain_fact_fingerprint_v1(U&'\\24B6') AS v1_circled,
  gbrain_fact_fingerprint('I') AS current_i`;

/** `lower()` and `[[:space:]]` for every Unicode scalar value in one pass: each code point `lower()` changes or
 * `[[:space:]]` matches (`l` = ascii(lower), `n` its length); the last arm is the word-final sigma rule (`n` = -1). */
export const FOLD_TABLE_SQL = `WITH c AS (SELECT cp, lower(chr(cp)) AS l, chr(cp) ~ '[[:space:]]' AS sp
                                          FROM generate_series(1, 1114111) AS g(cp) WHERE cp < 55296 OR cp > 57343)
     SELECT cp, ascii(l) AS l, length(l) AS n, sp FROM c WHERE l <> chr(cp) OR sp
     UNION ALL SELECT 931, 0, -1, false WHERE lower(chr(913) || chr(931)) <> chr(945) || chr(963)`;
