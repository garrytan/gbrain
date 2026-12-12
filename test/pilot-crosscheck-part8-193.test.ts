/**
 * Pilot cross-check for part8-193 (reference: pilot/reference/part8-193.json on vorflux/pilot-neon-reference @
 * 57f41f4054ae, observed on real PGLite 0.4.3 and PostgreSQL 16.14).
 *
 * `listExactIdentityCandidates` with a NUL byte in any BOUND parameter must fail with SQLSTATE 22021 and the exact
 * 47-byte Postgres message, with no member prefix, on every engine (7 cases). With `emailsOnly: true` the title and phone
 * arms are not bound, and the reference returns [] with no error; that case is a known adjacent difference on Rust
 * (cli_reads/reads.rs checks title_raw and phones unconditionally), pinned here to the reference so the run reports it.
 *
 * Arms: real PGLite, real Postgres with DATABASE_URL, and the Rust arm with GBRAIN_TEST_RUST_ARM=1.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { parityArms } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

type Input = Parameters<BrainEngine['listExactIdentityCandidates']>[0];
type Probes = Input['probes'];
const MESSAGE = 'invalid byte sequence for encoding "UTF8": 0x00';
const MESSAGE_HEX = '696e76616c696420627974652073657175656e636520666f7220656e636f64696e67202255544638223a2030783030';
const REFERENCE = { threw: true, code: '22021', message: MESSAGE, message_utf8_bytes_hex: MESSAGE_HEX, message_byte_length: 47 };

const input = (probes: Partial<Probes>, extra: Partial<Input> = {}): Input => ({
  probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
  sourceIds: ['default'], types: { types: ['person'], per_source: [] }, limit: 10, ...extra,
});

async function call(engine: BrainEngine, label: string, args: Input) {
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'a person', frontmatter: {} });
  const got = await engine.listExactIdentityCandidates(args).then(
    rows => ({ threw: false, result: rows }),
    (e: unknown) => {
      const message = (e as Error).message;
      const bytes = Buffer.from(String(message), 'utf8');
      return { threw: true, code: (e as { code?: unknown }).code, message, message_utf8_bytes_hex: bytes.toString('hex'), message_byte_length: bytes.length };
    },
  );
  console.log(`[part8-193 ${label}] ${JSON.stringify(got)}`);
  return got;
}

describe('part8-193 reference cases: exact-identity NUL refusal', () => {
  parityTest('repro_titleRaw_nul: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'repro_titleRaw_nul', input({ titleRaw: 'Al\u0000ice' }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('aliasKeys_nul: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'aliasKeys_nul', input({ aliasKeys: ['al\u0000ice'] }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('titleKeys_nul: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'titleKeys_nul', input({ titleKeys: ['al\u0000ice'] }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('basenames_nul: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'basenames_nul', input({ basenames: ['al\u0000ice'] }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('emails_nul: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'emails_nul', input({ emails: ['al\u0000ice@example.com'] }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('phones_nul: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'phones_nul', input({ phones: ['415\u0000555'] }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('sourceIds_nul_with_titleRaw: 22021 and the exact 47-byte message', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'sourceIds_nul_with_titleRaw', input({ titleRaw: 'Alice' }, { sourceIds: ['def\u0000ault'] }));
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('emailsOnly_true_titleRaw_nul: no error and [] (known adjacent difference on Rust)', { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const got = await call(engine, 'emailsOnly_true_titleRaw_nul', input({ titleRaw: 'Al\u0000ice' }, { emailsOnly: true }));
    expect(got).toEqual({ threw: false, result: [] });
    return got;
  });
});
