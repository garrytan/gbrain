/**
 * BrainEngine parity — a NUL byte in a bound text parameter of the identity reads the Rust engine serves:
 * `listExactIdentityCandidates` (engine-sql/exact-identity.ts), `findPagesByTitles` (engine-sql/alias-fanout-reads.ts) and
 * `readCanonicalTwin` (engine-sql/entity-identities.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: Postgres refuses a NUL byte in any text parameter it binds with SQLSTATE 22021 and the exact message
 *    `invalid byte sequence for encoding "UTF8": 0x00`, with no member name in front. Each probe list (titleRaw, titleKeys,
 *    basenames, aliasKeys, emails, phones) and the source ids are bound, so each one refuses the same way. With `emailsOnly`
 *    the statement leaves out the title and phone arms, so a NUL in titleRaw or a phone is never bound and the read answers [].
 *    The source ids are bound only inside a probe arm, so with no arm a NUL in a source id is never bound either. The
 *    type filter is bound whatever the probes are: `types.types`, and each `per_source` entry's `source_id` and `types`.
 *    `findPagesByTitles` binds its titles, sources and types, but answers [] before binding when any list is empty.
 *    `readCanonicalTwin` binds both of its texts. PGLite and Postgres refuse every case the same way.
 *  - Regression: the Rust store rejected the NUL with its own code (invalid_argument) and a member-prefixed message
 *    (findPagesByTitles, readCanonicalTwin), and `listExactIdentityCandidates` never looked at the type filter.
 *  - Why existing coverage misses it: rank-identity-members.test.ts compares only the message text after
 *    `invalid byte sequence`, never the code or the whole message, and has no `emailsOnly` case.
 *  - The other Rust store reads that take text (readPageTitle, resolveCaseSensitiveAliases, readPageAliasRows,
 *    listEntityKeyRows, listRestrictedIdentityMembers, applyIdentityDecisions) are not served by the Rust engine arm yet, so
 *    no arm can run them here; the store tests in rust/crates/gbrain-store pin the same error for them.
 *  - Seam: none; typed methods only. Each case compares the whole settled outcome (value, or code and message).
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

type Opts = Parameters<BrainEngine['listExactIdentityCandidates']>[0];
type Probes = Opts['probes'];

const NUL_REFUSAL = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };

const outcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};

async function seed(engine: BrainEngine) {
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'a person', timeline: '' });
}

const read = (engine: BrainEngine, probes: Partial<Probes>, extra: Partial<Opts> = {}) => outcome(() => engine.listExactIdentityCandidates({
  probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
  sourceIds: ['default'], types: { types: ['person'], per_source: [] }, limit: 10, ...extra,
}));

const typesOf = (types: Opts['types']) => ({ types });

describe('engine parity: a NUL byte in an exact identity probe', () => {
  parityTest('a NUL in any bound text parameter refuses with 22021 and the exact Postgres message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async (engine) => {
    await seed(engine);
    const view = {
      titleRaw: await read(engine, { titleRaw: 'Al\u0000ice' }),
      titleKeys: await read(engine, { titleKeys: ['al\u0000ice'] }),
      basenames: await read(engine, { basenames: ['al\u0000ice'] }),
      aliasKeys: await read(engine, { aliasKeys: ['al\u0000ice'] }),
      emails: await read(engine, { emails: ['al\u0000ice@example.com'] }),
      phones: await read(engine, { phones: ['415\u0000555'] }),
      sourceIds: await read(engine, { titleRaw: 'Alice' }, { sourceIds: ['def\u0000ault'] }),
    };
    expect(view).toEqual({
      titleRaw: NUL_REFUSAL, titleKeys: NUL_REFUSAL, basenames: NUL_REFUSAL, aliasKeys: NUL_REFUSAL,
      emails: NUL_REFUSAL, phones: NUL_REFUSAL, sourceIds: NUL_REFUSAL,
    });
    return view;
  });

  parityTest('with emailsOnly a NUL in titleRaw or a phone is never bound, and the read answers []', { methods: ['putPage', 'listExactIdentityCandidates'] }, async (engine) => {
    await seed(engine);
    const view = {
      titleRaw: await read(engine, { titleRaw: 'Al\u0000ice' }, { emailsOnly: true }),
      phones: await read(engine, { phones: ['415\u0000555'] }, { emailsOnly: true }),
    };
    expect(view).toEqual({ titleRaw: { value: [] }, phones: { value: [] } });
    return view;
  });

  parityTest('with no probe arm a NUL in a source id is never bound, and the read answers []', { methods: ['putPage', 'listExactIdentityCandidates'] }, async (engine) => {
    await seed(engine);
    const view = {
      noProbes: await read(engine, {}, { sourceIds: ['def\u0000ault'] }),
      emailsOnlyTitle: await read(engine, { titleRaw: 'Alice' }, { sourceIds: ['def\u0000ault'], emailsOnly: true }),
    };
    expect(view).toEqual({ noProbes: { value: [] }, emailsOnlyTitle: { value: [] } });
    return view;
  });

  parityTest('a NUL in the type filter is bound whatever the probes are, and refuses with 22021 and the exact Postgres message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async (engine) => {
    await seed(engine);
    const badTypes = { types: ['per\u0000son'], per_source: [] };
    const badSource = { types: ['person'], per_source: [{ source_id: 'def\u0000ault', types: ['person'] }] };
    const badSourceTypes = { types: ['person'], per_source: [{ source_id: 'default', types: ['per\u0000son'] }] };
    const view = {
      typesWithAnArm: await read(engine, { titleRaw: 'Alice' }, typesOf(badTypes)),
      typesWithNoArm: await read(engine, {}, typesOf(badTypes)),
      typesEmailsOnly: await read(engine, { titleRaw: 'Alice' }, { ...typesOf(badTypes), emailsOnly: true }),
      perSourceIdWithAnArm: await read(engine, { titleRaw: 'Alice' }, typesOf(badSource)),
      perSourceIdWithNoArm: await read(engine, {}, typesOf(badSource)),
      perSourceTypesWithAnArm: await read(engine, { titleRaw: 'Alice' }, typesOf(badSourceTypes)),
      perSourceTypesWithNoArm: await read(engine, {}, typesOf(badSourceTypes)),
    };
    expect(view).toEqual({
      typesWithAnArm: NUL_REFUSAL, typesWithNoArm: NUL_REFUSAL, typesEmailsOnly: NUL_REFUSAL,
      perSourceIdWithAnArm: NUL_REFUSAL, perSourceIdWithNoArm: NUL_REFUSAL,
      perSourceTypesWithAnArm: NUL_REFUSAL, perSourceTypesWithNoArm: NUL_REFUSAL,
    });
    return view;
  });

  parityTest('findPagesByTitles: a NUL in a title, source or type refuses with 22021; an empty list answers [] before anything is bound', { methods: ['putPage', 'findPagesByTitles'] }, async (engine) => {
    await seed(engine);
    const find = (titles: string[], sources: string[], types: string[]) => outcome(() => engine.findPagesByTitles(titles, sources, types));
    const view = {
      title: await find(['al\u0000ice example'], ['default'], ['person']),
      source: await find(['alice example'], ['def\u0000ault'], ['person']),
      type: await find(['alice example'], ['default'], ['per\u0000son']),
      noTitles: await find([], ['def\u0000ault'], ['per\u0000son']),
      noSources: await find(['al\u0000ice example'], [], ['per\u0000son']),
      noTypes: await find(['al\u0000ice example'], ['def\u0000ault'], []),
    };
    expect(view).toEqual({
      title: NUL_REFUSAL, source: NUL_REFUSAL, type: NUL_REFUSAL,
      noTitles: { value: [] }, noSources: { value: [] }, noTypes: { value: [] },
    });
    return view;
  });

  parityTest('readCanonicalTwin: a NUL in the source id or the slug refuses with 22021 and the exact Postgres message', { methods: ['putPage', 'readCanonicalTwin'] }, async (engine) => {
    await seed(engine);
    const view = {
      sourceId: await outcome(() => engine.readCanonicalTwin('def\u0000ault', 'people/alice-example')),
      slug: await outcome(() => engine.readCanonicalTwin('default', 'people/al\u0000ice-example')),
      clean: await outcome(() => engine.readCanonicalTwin('default', 'people/alice-example')),
    };
    expect(view).toEqual({ sourceId: NUL_REFUSAL, slug: NUL_REFUSAL, clean: { value: [] } });
    return view;
  });
});
