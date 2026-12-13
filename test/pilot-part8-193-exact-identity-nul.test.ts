/**
 * part8-193 verifier (Astra audit 2): `listExactIdentityCandidates` refuses a NUL byte in a probe with the same error on
 * every engine: Postgres's own SQLSTATE 22021 and its unprefixed message, as the TypeScript reference raises it on PGLite
 * and Postgres (src/core/engine-sql/exact-identity.ts). The Rust store must not return a member-prefixed
 * invalid_argument error instead (rust/crates/gbrain-store/src/alias_fanout_reads.rs reject_nul).
 *
 * Authoring gate (docs/TESTING.md): (1) protects callers that branch on the error code (22021) and the user-visible
 * message of whois / identity lookups on the Rust engine. (2) Fails when any arm returns another code, adds a prefix to
 * the message, or returns rows. (3) test/engine-parity/rank-identity-members.test.ts strips the message prefix and never
 * compares the code, so it cannot fail on this defect. (4) Real PGLite, real Postgres with DATABASE_URL, and the Rust
 * arm with GBRAIN_TEST_RUST_ARM=1; the complete code and message are compared across arms and pinned to the reference.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

type Probes = Parameters<BrainEngine['listExactIdentityCandidates']>[0]['probes'];
const REFERENCE = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };

const refusal = (engine: BrainEngine, probes: Partial<Probes>) => engine.listExactIdentityCandidates({
  probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
  sourceIds: ['default'], types: { types: ['person'], per_source: [] }, limit: 10,
}).then(
  rows => ({ rows: rows.length }),
  (e: unknown) => ({ code: (e as { code?: unknown }).code, message: (e as Error).message }),
);

describe('part8-193: exact-identity NUL refusal matches the SQL error on every engine', () => {
  parityTest('listExactIdentityCandidates with a NUL in titleRaw returns SQLSTATE 22021 and the unprefixed SQL message', { methods: ['listExactIdentityCandidates'] }, async (engine) => {
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'a person', frontmatter: {} });
    const got = await refusal(engine, { titleRaw: 'Al\u0000ice' });
    expect(got).toEqual(REFERENCE);
    return got;
  });

  parityTest('listExactIdentityCandidates with a NUL in an alias key returns SQLSTATE 22021 and the unprefixed SQL message', { methods: ['listExactIdentityCandidates'] }, async (engine) => {
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'a person', frontmatter: {} });
    const got = await refusal(engine, { aliasKeys: ['al\u0000ice'] });
    expect(got).toEqual(REFERENCE);
    return got;
  });
});
