/**
 * C1 carry parity: the empty-scope check an unscoped remote read runs first (src/core/sources-not-readable.ts
 * assertUnscopedReadReachesPages -> `readSourcesNotReadable`), for a remote caller with a reader identity, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `excludePrivate` the check counts only the pages the remote read floor (`remoteReadFloorSql('p')`)
 *    keeps, on both sides. The floor counts no page kept to named readers and no private page, for any caller, so a
 *    member whose identity a page's readers name, a stranger, a caller record of an unrestricted brain and a caller
 *    with a private-readable grant all get the same answer: a scope with only such pages reads as empty while another
 *    source holds an open page, and a scope with an open page does not. Every arm gives the same answer.
 *  - Regression: the Rust store member sent the caller record form without the caller's readers, so the policy check
 *    refused every remote caller with a reader identity ("excludePrivate for a caller whose member pages, grants or
 *    lineage widen the policy"), and an unscoped MCP search on a Rust brain stopped on that refusal.
 *  - Why existing coverage misses it: test/engine-parity/part8-83-served.test.ts calls the member with no caller
 *    record only, and test/mcp-sources-not-readable.test.ts runs on PGLite and Postgres only.
 *  - Seam: none. Real engines and the typed member. The SQL text is pinned in test/part8-83-master-sql-pin.test.ts.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure, and the completion check below proves every
 * selected arm reached the member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readSourcesNotReadable'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure. */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure: ${(error as Error).message}`);
          throw error;
        });
      };
    },
  });
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const page = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note', title, compiled_truth: `${title} body.`, timeline: '', frontmatter }) as Parameters<BrainEngine['putPage']>[1];

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];

describe('C1 carry: the empty-scope check for a remote caller with readers', () => {
  parityTest('readSourcesNotReadable counts the pages the caller reads, on every arm', {
    methods: ['putPage', 'readSourcesNotReadable'],
  }, async (raw, backend) => {
    // The default source holds only a page kept to alice and a private page; another source holds an open page.
    await raw.putPage('notes/team', page('Team plan', { readable_by: ['member:alice-example'] }));
    await raw.putPage('notes/secret', page('Secret plan', { visibility: 'private' }));
    await createSource(raw, backend, 'other83', {});
    await raw.putPage('notes/open', page('Open plan'), { sourceId: 'other83' });
    const e = strict(raw, backend);
    const check = (access: Parameters<typeof withCallerAccess>[0]) => withCallerAccess(access, async () => ({
      keptOnly: await e.readSourcesNotReadable(['default'], { facts: false, excludePrivate: true }),
      open: await e.readSourcesNotReadable(['other83'], { facts: true, excludePrivate: true }),
    }));
    const answers = {
      reader: await check({ identity: ALICE, hidePrivate: true }),
      readerOpen: await check({ identity: ALICE, hidePrivate: true, restricted: false }),
      stranger: await check({ identity: BOB, hidePrivate: true }),
      strangerOpen: await check({ identity: BOB, hidePrivate: true, restricted: false }),
      strangerGranted: await check({ identity: BOB, privateReadableSources: ['default'], hidePrivate: true }),
      noIdentity: await check({ hidePrivate: true }),
    };
    // The floor counts no page kept to named readers and no private page, for any caller: a scope holding only those
    // reads as empty while another source holds an open page, and a scope holding an open page does not.
    const each = { keptOnly: true, open: false };
    expect(answers).toEqual({ reader: each, readerOpen: each, stranger: each, strangerOpen: each, strangerGranted: each, noIdentity: each });
    return answers;
  });

  // Lineage: a source holding only a page a folder rule keeps. The floor counts no folder-ruled page for any caller,
  // so the source reads as empty for every caller, the one whose record satisfies the rule included.
  parityTest('readSourcesNotReadable counts no folder-ruled page, on every arm', {
    methods: ['putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'readSourcesNotReadable'],
  }, async (raw, backend) => {
    await createSource(raw, backend, 'ruled83', {});
    await raw.putPage('notes/ruled', page('Ruled plan'), { sourceId: 'ruled83' });
    await raw.ensureAccessPolicyState('ruled83');
    await raw.applyAccessRuleChanges('ruled83', { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'notes/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/ruled'], revision: 1, actor: 'owner' });
    await raw.finishAccessRestamp('ruled83');
    await createSource(raw, backend, 'other83', {});
    await raw.putPage('notes/open', page('Open plan'), { sourceId: 'other83' });
    const e = strict(raw, backend);
    const check = (access: Parameters<typeof withCallerAccess>[0]) => withCallerAccess(access, async () => ({
      ruledOnly: await e.readSourcesNotReadable(['ruled83'], { facts: false, excludePrivate: true }),
      open: await e.readSourcesNotReadable(['other83'], { facts: true, excludePrivate: true }),
    }));
    const covered = { satisfiedRuleIds: ['ruled83:r-ruled'], folderCoverage: [{ source_id: 'ruled83', prefix: 'notes/' }] };
    const answers = {
      reader: await check({ identity: ALICE, hidePrivate: true, ...covered }),
      readerOpen: await check({ identity: ALICE, hidePrivate: true, restricted: false, ...covered }),
      stranger: await check({ identity: BOB, hidePrivate: true, folderCoverage: covered.folderCoverage }),
      strangerOpen: await check({ identity: BOB, hidePrivate: true, restricted: false }),
      strangerGranted: await check({ identity: BOB, privateReadableSources: ['ruled83'], hidePrivate: true, folderCoverage: covered.folderCoverage }),
      noIdentity: await check({ hidePrivate: true }),
    };
    const each = { ruledOnly: true, open: false };
    expect(answers).toEqual({ reader: each, readerOpen: each, stranger: each, strangerOpen: each, strangerGranted: each, noIdentity: each });
    return answers;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-sources-not-readable.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
