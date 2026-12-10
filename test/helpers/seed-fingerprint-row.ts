import fixture from '../../rust/crates/gbrain-store/tests/fixtures/fact_fingerprints.json' with { type: 'json' };

/**
 * The row a C.UTF-8 primary with this build's fingerprint functions returns for SEED_FINGERPRINT_CONTEXT_SQL.
 * Fake primaries answer it so a seed or reseed preflight accepts them; the real functions are pinned by
 * test/shadow-seed-fingerprint-context.test.ts.
 */
export const NATIVE_FINGERPRINT_ROW = {
  datctype: 'C.UTF-8',
  current_85: '1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1',
  v1_85: '1764b1b906e9be477ba15605fb175e52ddfd4126ced91a4382af71b2c0f6207a',
  current_1680: '007749db262244560731842390ca7a030f47ec425e088926734bbee8ecacb42d',
  current_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  v1_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  current_i: 'de7d1b721a1e0632b7cf04edf5032c8ecffa9f9a08492152b926f1a5a7e765d7',
};

/** The `lower()`/`[[:space:]]` table rows (FOLD_TABLE_SQL) of a primary whose table is `ref` (default: the native fixture). */
export function foldTableRows(ref: { lower: Array<[number, number]>; space: number[] } = fixture as never): Record<string, unknown>[] {
  const space = new Set(ref.space);
  const lowered = new Set(ref.lower.map(([cp]) => cp));
  return [...ref.lower.map(([cp, l]) => ({ cp, l, n: 1, sp: space.has(cp) })), ...ref.space.filter(cp => !lowered.has(cp)).map(cp => ({ cp, l: cp, n: 1, sp: true }))];
}

/**
 * The answer of a primary with this build's native fingerprint semantics when `sql` is the fingerprint probe or the fold
 * table, else null: `fingerprintRow(sql) ?? <the fake's own answer>`.
 */
export function fingerprintRow(sql: string, row: Record<string, string> = NATIVE_FINGERPRINT_ROW): Record<string, unknown>[] | null {
  if (/generate_series\(1, 1114111\)/.test(sql)) return foldTableRows();
  return /gbrain_fact_fingerprint/.test(sql) ? [row] : null;
}
