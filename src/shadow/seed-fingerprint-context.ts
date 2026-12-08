/** Source fingerprint semantics captured before a shadow seed writes a row. */
import { SEED_FINGERPRINT_CONTEXT_SQL } from '../core/engine-sql/seed-fingerprint.ts';
import type { SeedQuery } from './seed-gaps.ts';

export type SeedFingerprintContext = 'native-v1' | 'en-us-v1';

interface FingerprintProbe {
  current_85: string;
  v1_85: string;
  current_1680: string;
  current_circled: string;
  current_i: string;
}

const NATIVE: FingerprintProbe = {
  current_85: '1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1',
  v1_85: '1764b1b906e9be477ba15605fb175e52ddfd4126ced91a4382af71b2c0f6207a',
  current_1680: '007749db262244560731842390ca7a030f47ec425e088926734bbee8ecacb42d',
  current_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  current_i: 'de7d1b721a1e0632b7cf04edf5032c8ecffa9f9a08492152b926f1a5a7e765d7',
};

const EN_US: FingerprintProbe = {
  current_85: 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec',
  v1_85: '1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d',
  current_1680: NATIVE.current_85,
  current_circled: '6037a5f7d69a4952b3a903fee85ebe8980ea6af978ced9a592da3e6fbea5e177',
  current_i: NATIVE.current_i,
};

/** The locale names (`pg_database.datctype`) each context is accepted under; the probe must also match. */
const NATIVE_CTYPES = new Set(['C.UTF-8']);
const EN_US_CTYPES = new Set(['en_US.utf8', 'en_US.UTF-8']);

/**
 * Reads the primary's actual SQL implementations. Locale labels alone are not
 * enough: provider builds can use a different collation implementation.
 */
export async function probeSeedFingerprintContext(query: SeedQuery): Promise<SeedFingerprintContext> {
  const [row] = await query(SEED_FINGERPRINT_CONTEXT_SQL);
  if (!row) throw fingerprintRefusal('the probe returned no row');
  // Both the locale name and the probe must agree: a name alone can hide another collation build, and a probe alone
  // cannot cover every code point a locale folds differently.
  const ctype = typeof row.datctype === 'string' ? row.datctype : '';
  if (NATIVE_CTYPES.has(ctype) && matches(row, NATIVE)) return 'native-v1';
  if (EN_US_CTYPES.has(ctype) && matches(row, EN_US)) return 'en-us-v1';
  throw fingerprintRefusal(NATIVE_CTYPES.has(ctype) || EN_US_CTYPES.has(ctype)
    ? 'the primary uses an unsupported fingerprint definition'
    : 'the primary database locale is not one this build reads (C.UTF-8 or en_US.UTF-8)');
}

function matches(row: Record<string, unknown>, expected: FingerprintProbe): boolean {
  return row.current_85 === expected.current_85 && row.v1_85 === expected.v1_85
    && row.current_1680 === expected.current_1680 && row.current_circled === expected.current_circled
    && row.current_i === expected.current_i;
}

function fingerprintRefusal(message: string): Error {
  return Object.assign(new Error(`shadow_seed_fingerprint_context: ${message}; no rows were imported`), {
    code: 'shadow_seed_fingerprint_context',
  });
}
