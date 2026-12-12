/**
 * BrainEngine parity — a NUL byte in a bound text parameter of `listExactIdentityCandidates` (engine-sql/exact-identity.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: Postgres refuses a NUL byte in any text parameter it binds with SQLSTATE 22021 and the exact message
 *    `invalid byte sequence for encoding "UTF8": 0x00`, with no member name in front. Each probe list (titleRaw, titleKeys,
 *    basenames, aliasKeys, emails, phones) and the source ids are bound, so each one refuses the same way. With `emailsOnly`
 *    the statement leaves out the title and phone arms, so a NUL in titleRaw or a phone is never bound and the read answers [].
 *    The source ids are bound only inside a probe arm, so with no arm a NUL in a source id is never bound either.
 *  - Regression: the Rust store rejects the NUL before it builds the read, with its own code and a member-prefixed message,
 *    and it checks titleRaw, phones and the source ids even when the statement leaves them out.
 *  - Why existing coverage misses it: rank-identity-members.test.ts compares only the message text after
 *    `invalid byte sequence`, never the code or the whole message, and has no `emailsOnly` case.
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
});
