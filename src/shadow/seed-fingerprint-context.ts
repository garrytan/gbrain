/** Source fingerprint semantics captured before a shadow seed writes a row. */
import { FOLD_TABLE_SQL, SEED_FINGERPRINT_CONTEXT_SQL } from '../core/engine-sql/seed-fingerprint.ts';
import { charRow, differingCodePoints, type Fixture } from './fingerprints.ts';
import type { SeedQuery } from './seed-gaps.ts';

export type SeedFingerprintContext = 'native-v1' | 'en-us-v1';

interface FingerprintProbe {
  current_85: string;
  v1_85: string;
  current_1680: string;
  current_circled: string;
  v1_circled: string;
  current_i: string;
}

const NATIVE: FingerprintProbe = {
  current_85: '1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1',
  v1_85: '1764b1b906e9be477ba15605fb175e52ddfd4126ced91a4382af71b2c0f6207a',
  current_1680: '007749db262244560731842390ca7a030f47ec425e088926734bbee8ecacb42d',
  current_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  // The legacy fingerprint folds the same letter: a legacy function on another case table refuses too.
  v1_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  current_i: 'de7d1b721a1e0632b7cf04edf5032c8ecffa9f9a08492152b926f1a5a7e765d7',
};

const EN_US: FingerprintProbe = {
  current_85: 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec',
  v1_85: '1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d',
  current_1680: NATIVE.current_85,
  current_circled: '6037a5f7d69a4952b3a903fee85ebe8980ea6af978ced9a592da3e6fbea5e177',
  v1_circled: '6037a5f7d69a4952b3a903fee85ebe8980ea6af978ced9a592da3e6fbea5e177',
  current_i: NATIVE.current_i,
};

/** The locale names (`pg_database.datctype`) each context is accepted under; the probe must also match. */
const NATIVE_CTYPES = new Set(['C.UTF-8']);
const EN_US_CTYPES = new Set(['en_US.utf8', 'en_US.UTF-8']);

/**
 * Reads the primary's actual SQL implementations. Locale labels alone are not
 * enough: provider builds can use a different collation implementation.
 */
export async function probeSeedFingerprintContext(query: SeedQuery, opts: { table?: boolean } = {}): Promise<SeedFingerprintContext> {
  const [row] = await query(SEED_FINGERPRINT_CONTEXT_SQL);
  if (!row) throw fingerprintRefusal('the probe returned no row');
  // Both the locale name and the probe must agree: a name alone can hide another collation build, and a probe alone
  // cannot cover every code point a locale folds differently.
  const ctype = typeof row.datctype === 'string' ? row.datctype : '';
  const context = NATIVE_CTYPES.has(ctype) && matches(row, NATIVE) ? 'native-v1' : EN_US_CTYPES.has(ctype) && matches(row, EN_US) ? 'en-us-v1' : null;
  if (context === null) {
    throw fingerprintRefusal(NATIVE_CTYPES.has(ctype) || EN_US_CTYPES.has(ctype)
      ? 'the primary uses an unsupported fingerprint definition'
      : 'the primary database locale is not one this build reads (C.UTF-8 or en_US.UTF-8)');
  }
  if (opts.table) await checkFoldTable(query, context);
  return context;
}

/**
 * Code points in the store's `rust/crates/gbrain-store/src/trust/fingerprint.rs` `EN_US_LOWERED`: the ones glibc 2.39
 * `en_US.utf8` lowercases and PGLite (the native table) does not. Every other code point folds as the native table does,
 * and `[[:space:]]` is the native set without U+0085, with U+1680.
 */
const EN_US_LOWERED: ReadonlyArray<readonly [number, number]> = [
  [0x24B6, 0x24CF], [0x2C2F, 0x2C2F], [0xA7C0, 0xA7C0], [0xA7C7, 0xA7C7], [0xA7C9, 0xA7C9], [0xA7D0, 0xA7D0], [0xA7D6, 0xA7D6],
  [0xA7D8, 0xA7D8], [0xA7F5, 0xA7F5], [0x10570, 0x1057A], [0x1057C, 0x1058A], [0x1058C, 0x10592], [0x10594, 0x10595],
];

/** The `lower()` and `[[:space:]]` table the store's fold for `context` assumes, built from the native fixture. */
export async function foldReference(context: SeedFingerprintContext): Promise<Pick<Fixture, 'lower' | 'space'>> {
  const ref = (await import('../../rust/crates/gbrain-store/tests/fixtures/fact_fingerprints.json', { with: { type: 'json' } })).default as unknown as Fixture;
  if (context === 'native-v1') return ref;
  const lower = new Map(ref.lower);
  for (const [lo, hi] of EN_US_LOWERED) for (let cp = lo; cp <= hi; cp++) lower.set(cp, String.fromCodePoint(cp).toLowerCase().codePointAt(0)!);
  return { lower: [...lower], space: [...ref.space.filter(cp => cp !== 0x85), 0x1680] };
}

/**
 * The five probes cover a few code points only: an older glibc under the same locale name (2.31 leaves U+10570 alone)
 * passes them while its hashes differ from the store's fold. The whole table must match the fold the store will use.
 */
async function checkFoldTable(query: SeedQuery, context: SeedFingerprintContext): Promise<void> {
  const differing = differingCodePoints((await query(FOLD_TABLE_SQL)).map(charRow), await foldReference(context));
  if (differing.length === 0) return;
  const first = differing.slice(0, 5).map(cp => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`).join(', ');
  throw fingerprintRefusal(`the primary's lower() or [[:space:]] differs from the ${context} table at ${differing.length} code point(s) (${first}), so its fingerprints would not match the store's`);
}

function matches(row: Record<string, unknown>, expected: FingerprintProbe): boolean {
  return row.current_85 === expected.current_85 && row.v1_85 === expected.v1_85
    && row.current_1680 === expected.current_1680 && row.current_circled === expected.current_circled
    && row.v1_circled === expected.v1_circled
    && row.current_i === expected.current_i;
}

function fingerprintRefusal(message: string): Error {
  return Object.assign(new Error(`shadow_seed_fingerprint_context: ${message}; no rows were imported`), {
    code: 'shadow_seed_fingerprint_context',
  });
}
