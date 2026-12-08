/** SQL probes that identify the primary's persisted withdrawal fingerprint semantics: the database's locale name, and the
 * fingerprints of probe strings whose lowercasing differs between locales ("I" folds to a dotless i under a Turkish locale). */
export const SEED_FINGERPRINT_CONTEXT_SQL = `SELECT
  (SELECT datctype FROM pg_database WHERE datname = current_database()) AS datctype,
  gbrain_fact_fingerprint(E'Alpha\\u0085Beta.') AS current_85,
  gbrain_fact_fingerprint_v1(E'Alpha\\u0085Beta.') AS v1_85,
  gbrain_fact_fingerprint(E'Alpha\\u1680Beta.') AS current_1680,
  gbrain_fact_fingerprint(U&'\\24B6') AS current_circled,
  gbrain_fact_fingerprint('I') AS current_i`;
