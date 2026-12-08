import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { digestQuery } from '../src/core/persistence/graduation-digest.ts';
import { foldReference, probeSeedFingerprintContext } from '../src/shadow/seed-fingerprint-context.ts';
import { foldTableRows } from './helpers/seed-fingerprint-row.ts';

const native = {
  current_85: '1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1',
  v1_85: '1764b1b906e9be477ba15605fb175e52ddfd4126ced91a4382af71b2c0f6207a',
  current_1680: '007749db262244560731842390ca7a030f47ec425e088926734bbee8ecacb42d',
  current_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  v1_circled: '7d9633ae307dae04a8b362df41dca4b38a653823d69f27a259e7b6928508d3a6',
  current_i: 'de7d1b721a1e0632b7cf04edf5032c8ecffa9f9a08492152b926f1a5a7e765d7',
};
const enUs = {
  current_85: 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec',
  v1_85: '1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d',
  current_1680: native.current_85,
  current_circled: '6037a5f7d69a4952b3a903fee85ebe8980ea6af978ced9a592da3e6fbea5e177',
  v1_circled: '6037a5f7d69a4952b3a903fee85ebe8980ea6af978ced9a592da3e6fbea5e177',
  current_i: native.current_i,
};

let pglite: PGLiteEngine;
beforeAll(async () => { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); });
afterAll(async () => { await pglite.disconnect(); });

function source(row: Record<string, string>) {
  return async () => [row];
}

test('the actual PGLite fingerprint functions have native-v1 semantics', async () => {
  expect(await probeSeedFingerprintContext(digestQuery(pglite))).toBe('native-v1');
  expect(await pglite.executeRaw(`SELECT
    (SELECT datctype FROM pg_database WHERE datname = current_database()) AS datctype,
    gbrain_fact_fingerprint(E'Alpha\\u0085Beta.') AS current_85,
    gbrain_fact_fingerprint_v1(E'Alpha\\u0085Beta.') AS v1_85,
    gbrain_fact_fingerprint(E'Alpha\\u1680Beta.') AS current_1680,
    gbrain_fact_fingerprint(U&'\\24B6') AS current_circled,
    gbrain_fact_fingerprint_v1(U&'\\24B6') AS v1_circled,
    gbrain_fact_fingerprint('I') AS current_i`)).toEqual([{ datctype: 'C.UTF-8', ...native }]);
});

test('the supported en_US fingerprint vector selects en-us-v1', async () => {
  expect(await probeSeedFingerprintContext(source({ datctype: 'en_US.utf8', ...enUs }))).toBe('en-us-v1');
  expect(await probeSeedFingerprintContext(source({ datctype: 'en_US.UTF-8', ...enUs }))).toBe('en-us-v1');
});

test('a locale name and a probe that disagree refuse before import', async () => {
  for (const row of [
    { datctype: 'C.UTF-8', ...enUs },
    { datctype: 'en_US.utf8', ...native },
    { datctype: 'C', ...native },
    { ...native },
  ]) {
    const err = await probeSeedFingerprintContext(source(row as Record<string, string>)).catch(e => e);
    expect(err).toMatchObject({ code: 'shadow_seed_fingerprint_context' });
  }
});

test('a Turkish-locale primary, whose "I" folds to a dotless i, refuses before import', async () => {
  // sha256 of "\u0131" (dotless i): what lower('I') gives under tr_TR, with the other probes as en_US gives them.
  const dotless = { ...enUs, current_i: '544bc1a8b6aad8d7553a578c8602fb5ea913a8a118c13900fa2a36c80880899a' };
  for (const datctype of ['tr_TR.UTF-8', 'en_US.UTF-8']) {
    const err = await probeSeedFingerprintContext(source({ datctype, ...dotless })).catch(e => e);
    expect(err).toMatchObject({ code: 'shadow_seed_fingerprint_context' });
    expect(String(err.message)).toContain('no rows were imported');
  }
});

test('an unsupported fingerprint vector refuses before import', async () => {
  const err = await probeSeedFingerprintContext(source({ datctype: 'C.UTF-8', ...native, current_circled: '0'.repeat(64) })).catch(e => e);
  expect(err).toMatchObject({ code: 'shadow_seed_fingerprint_context' });
  expect(String(err.message)).toContain('no rows were imported');
});

test('an en_US primary whose legacy fingerprint keeps the native case table refuses before import', async () => {
  // A legacy function that lowercases as C does passes the U+0085 probe but leaves U+24B6 uppercase: its stored legacy
  // hashes would never match the en-US legacy hash the store computes for the same claim.
  const err = await probeSeedFingerprintContext(source({ datctype: 'en_US.UTF-8', ...enUs, v1_circled: native.v1_circled })).catch(e => e);
  expect(err).toMatchObject({ code: 'shadow_seed_fingerprint_context' });
  expect(String(err.message)).toContain('no rows were imported');
});

/** A primary that answers the probe with `row` and the whole lower()/space table with `table`. */
function withTable(row: Record<string, string>, table: Record<string, unknown>[]) {
  return async (sql: string) => (/generate_series/.test(sql) ? table : [row]);
}

test('the whole lower() and space table of PGLite matches the native fold the store uses', async () => {
  expect(await probeSeedFingerprintContext(digestQuery(pglite), { table: true })).toBe('native-v1');
});

test('the en-US fold table is glibc 2.39 en_US: the 69 code points the native table keeps, U+1680 a space, U+0085 not', async () => {
  const native = new Map((await foldReference('native-v1')).lower);
  const en = await foldReference('en-us-v1');
  const lower = new Map(en.lower);
  expect([...lower.keys()].filter(cp => native.get(cp) !== lower.get(cp)).length).toBe(69);
  expect(lower.get(0x24B6)).toBe(0x24D0);
  expect(lower.get(0x10570)).toBe(0x10597); // Vithkuqi: added in Unicode 14, lowercased by glibc 2.35 and later
  expect(lower.get(0x2C2F)).toBe(0x2C5F);
  expect(en.space).toContain(0x1680);
  expect(en.space).not.toContain(0x85);
  expect(await probeSeedFingerprintContext(withTable({ datctype: 'en_US.UTF-8', ...enUs }, foldTableRows(en)), { table: true })).toBe('en-us-v1');
});

test('an en_US primary on an older glibc, which passes the probes but keeps U+10570, refuses before import', async () => {
  // glibc 2.31 (Unicode 12.1) leaves the Vithkuqi letters alone: the probes cannot see it, the whole table does.
  const en = await foldReference('en-us-v1');
  const older = { lower: en.lower.filter(([cp]) => cp < 0x10570 || cp > 0x10595), space: en.space };
  const row = { datctype: 'en_US.utf8', ...enUs };
  expect(await probeSeedFingerprintContext(withTable(row, foldTableRows(older)))).toBe('en-us-v1'); // the cheap probe alone passes
  const err = await probeSeedFingerprintContext(withTable(row, foldTableRows(older)), { table: true }).catch(e => e);
  expect(err).toMatchObject({ code: 'shadow_seed_fingerprint_context' });
  expect(String(err.message)).toContain('U+10570');
  expect(String(err.message)).toContain('no rows were imported');
});
