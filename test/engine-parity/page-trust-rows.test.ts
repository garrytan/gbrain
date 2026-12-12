/**
 * Page trust rows parity: readPageTrustRows on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readPageTrustRows returns the same rows on every arm: pages by id (a soft-deleted one too) and by
 *    (source, slug) (a soft-deleted one only with includeDeleted), a page in a guest source marked guest, an unknown
 *    id (a negative one too, in a batch with valid ids) or key returning nothing, and an empty lookup returning [].
 *  - Regression: on a Rust brain readPageTrustRows stopped with a typed `engine_capability_missing` (pages), so every
 *    caller that stamps trust on result rows (search and query output, get, import) stopped on it, although the native
 *    store and its N-API member already served it.
 *  - Why existing coverage misses it: cli-reads-import.test.ts counts the Rust refusal as an expected stop.
 *  - Seam: none. Real engines and the typed member; the guest source is created with SQL on the SQL arms and the
 *    native store on the Rust arm (harness.ts createSource).
 *
 * Strict: a typed `engine_capability_missing` anywhere in the case is a failure, and the completion check below proves
 * every selected arm reached the member.
 */
import { afterAll, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure. */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
}

afterAll(() => {
  for (const backend of selected()) expect(reached.has(`${backend}:readPageTrustRows`), `${backend}:readPageTrustRows not reached`).toBe(true);
});

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '' });

parityTest('readPageTrustRows reads pages by id (deleted ones too) and by key (a deleted page only with includeDeleted), a guest source flagged', {
  methods: ['putPage', 'softDeletePage', 'readPageTrustRows'],
}, async (raw, backend) => {
  const e = strict(raw, backend);
  await createSource(raw, backend, 'guest-a', { guest: true });
  const a = await e.putPage('notes/a', note('A'));
  const b = await e.putPage('notes/b', note('B'));
  const g = await e.putPage('notes/g', note('G'), { sourceId: 'guest-a' });
  await e.softDeletePage('notes/b');
  const label: Record<string, string> = { [String(a.id)]: 'a', [String(b.id)]: 'b', [String(g.id)]: 'g' };
  const view = (rows: Awaited<ReturnType<BrainEngine['readPageTrustRows']>>) =>
    sorted(rows.map(r => ({ ...r, id: label[String(r.id)] ?? `unlabelled:${r.id}` })), r => `${r.byId}|${r.source_id}|${r.slug}`);
  const keys = [{ source_id: 'default', slug: 'notes/a' }, { source_id: 'default', slug: 'notes/b' }, { source_id: 'guest-a', slug: 'notes/g' },
    { source_id: 'default', slug: 'notes/missing' }];
  const live = view(await e.readPageTrustRows({ ids: [Number(a.id), Number(b.id), 999999, -1], keys }));
  const withDeleted = view(await e.readPageTrustRows({ ids: [Number(b.id)], keys: [{ source_id: 'default', slug: 'notes/b' }], includeDeleted: true }));
  const none = await e.readPageTrustRows({});
  expect(live.map(r => `${r.id}:${r.byId}:${r.guest}`)).toEqual(['a:false:false', 'g:false:true', 'a:true:false', 'b:true:false']);
  expect(withDeleted.map(r => `${r.id}:${r.byId}`)).toEqual(['b:false', 'b:true']);
  expect(none).toEqual([]);
  return { live, withDeleted, none };
});
