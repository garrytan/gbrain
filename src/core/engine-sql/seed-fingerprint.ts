/** SQL probes that identify the primary's persisted withdrawal fingerprint semantics. */
export const SEED_FINGERPRINT_CONTEXT_SQL = `SELECT
  gbrain_fact_fingerprint(E'Alpha\\u0085Beta.') AS current_85,
  gbrain_fact_fingerprint_v1(E'Alpha\\u0085Beta.') AS v1_85,
  gbrain_fact_fingerprint(E'Alpha\\u1680Beta.') AS current_1680,
  gbrain_fact_fingerprint(U&'\\24B6') AS current_circled`;
