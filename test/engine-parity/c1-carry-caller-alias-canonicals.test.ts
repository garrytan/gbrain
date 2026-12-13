/**
 * C1 carry: aliasCanonicalRefs applies the caller page policy on every engine.
 * Authoring gate: callerless, stdio-record, stranger and member reads hide private,
 * reader-kept and folder-ruled pages. The unfiltered read must contain every hidden
 * page. A satisfied folder rule serves its page; pending coverage keeps it hidden.
 * Regression: the Rust member omits caller tiers and refuses remote records.
 * Strict: a typed refusal fails the served case. Lineage remains a pinned refusal.
 * Seam: real typed engine calls; no SQL or policy stub.
 */
import { afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();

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
  for (const backend of selected()) expect(reached.has(`${backend}:aliasCanonicalRefs`), `${backend}:aliasCanonicalRefs not reached`).toBe(true);
});

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];
const RULED = 'ruled84';
const PAGES: Array<[string, string, Record<string, unknown>]> = [
  ['default', 'notes/open', {}],
  ['default', 'notes/secret', { visibility: 'private' }],
  ['default', 'notes/kept-alice', { readable_by: ALICE }],
  ['default', 'notes/kept-charlie', { readable_by: ['member:charlie-example'] }],
  [RULED, 'notes/ruled', {}],
];
const refs = PAGES.map(([source_id, slug]) => ({ source_id, slug }));
const keys = (rows: Array<{ source_id: string; canonical_slug: string }>) =>
  rows.map(r => `${r.source_id}:${r.canonical_slug}`).sort();

async function fixture(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, RULED);
  for (const [sourceId, slug, frontmatter] of PAGES) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter }, { sourceId });
    await engine.recordRenameAlias(sourceId, `${slug}-old`, slug);
  }
  await engine.ensureAccessPolicyState(RULED);
  await engine.applyAccessRuleChanges(RULED, { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'notes/', readable_by: ALICE, covers_derived: true }], pending: ['notes/ruled'], revision: 1, actor: 'owner' });
  await engine.finishAccessRestamp(RULED);
}

parityTest('aliasCanonicalRefs hides every page the caller may not read, with non-vacuous unfiltered rows', {
  methods: ['putPage', 'recordRenameAlias', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'aliasCanonicalRefs'],
}, async (raw, backend) => {
  await fixture(raw, backend);
  const e = strict(raw, backend);
  const read = (excludePrivate: boolean) => async () => keys(await e.aliasCanonicalRefs(refs, { excludePrivate }));
  const record = await remoteCallerAccess(raw, undefined, [], 'stdio');
  const answers = {
    unfiltered: await read(false)(),
    callerless: await read(true)(),
    stdioRecord: await withCallerAccess(record, read(true)),
    stranger: await withCallerAccess({ identity: BOB, hidePrivate: true }, read(true)),
    member: await withCallerAccess({ identity: ALICE, hidePrivate: true }, read(true)),
    memberGranted: await withCallerAccess({ identity: ALICE, privateReadableSources: ['default'], hidePrivate: true }, read(true)),
    memberSatisfied: await withCallerAccess({ identity: ALICE, hidePrivate: true, satisfiedRuleIds: [`${RULED}:r-ruled`] }, read(true)),
    memberPending: await withCallerAccess({ identity: ALICE, hidePrivate: true, satisfiedRuleIds: [`${RULED}:r-ruled`], folderCoverage: [{ source_id: RULED, prefix: 'notes/' }] }, read(true)),
  };
  const open = ['default:notes/open'];
  const member = ['default:notes/kept-alice', ...open];
  expect(answers).toEqual({
    unfiltered: refs.map(r => `${r.source_id}:${r.slug}`).sort(),
    callerless: open, stdioRecord: open, stranger: open, member,
    memberGranted: [...member, 'default:notes/secret'],
    memberSatisfied: [...member, `${RULED}:notes/ruled`], memberPending: member,
  });
  return answers;
});

/** Pin the exact fail-closed lineage contract; never count a served caller refusal as parity. */
parityTest('aliasCanonicalRefs lineage keeps its exact refusal and SQL visibility', {
  methods: ['putPage', 'recordRenameAlias', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'aliasCanonicalRefs'],
}, async (engine, backend) => {
  await fixture(engine, backend);
  const read = () => withCallerAccess({ identity: ALICE, hidePrivate: true, lineage: true }, async () =>
    keys(await engine.aliasCanonicalRefs(refs, { excludePrivate: true })));
  if (backend === 'rust') {
    const outcome = await read().then(served => ({ served }), (error: unknown) => ({ error }));
    const what = 'aliasCanonicalRefs (excludePrivate for a caller whose member pages, grants or lineage widen the policy)';
    const error = 'error' in outcome ? outcome.error as Error & { code?: unknown; reason?: unknown; detail?: unknown } : null;
    expect(error ? { code: error.code, reason: error.reason, detail: error.detail, named: namedRefusalOf(error) ?? null } : outcome).toEqual({
      code: 'engine_capability_missing', reason: 'pages',
      detail: `member=${what} capability=pages outcome=none written=nothing`, named: null,
    });
    throw error;
  }
  const found = await read();
  expect(found).toEqual(['default:notes/kept-alice', 'default:notes/open']);
  return found;
});

test('the Rust arm compares the caller case and refuses only lineage', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-caller-alias-canonicals.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
