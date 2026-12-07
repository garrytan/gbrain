/**
 * BrainEngine parity: the page visibility guards a remote page write runs (`readPageWorldVisible`,
 * `readPageHiddenFromCaller`, `readCallerPageAccess`, `readPrivateOnlySlugs`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm, a page is world-visible only when it is live and passes the anonymous page policy with
 *    privacy: a page under a pending folder prefix is not world-visible when the caller has no access record (the live
 *    `access_pending_coverage` rows decide), and a caller record that names its own coverage is judged by that coverage.
 *    The `access` part (member access alone) of a caller on a brain that names no readers (`restricted: false`, the short
 *    form) hides every page that names readers, whoever the identity is, as the SQL does.
 *  - Regression: the Rust member wrapped the world read in a fresh caller record even outside one, so a page under a
 *    pending prefix read as world-visible; and its `access` policy dropped `open` and `callerRecord`, so a page that names
 *    readers read as readable to a member of them.
 *  - Why existing coverage misses it: engine-surface-coverage.test.ts calls each member once on a plain page with no
 *    caller record, no pending prefix and no page that names readers.
 *  - Seam: the pending prefix is written with the SQL arms' own insert and, on the Rust arm, the store's own
 *    putAccessPendingCoverage (BrainEngine has no typed member for it).
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { withCallerAccess, type CallerAccess } from '../../src/core/search/private-visibility.ts';
import { createSource, parityArms, sorted, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'member:alice-example';
const BOB = 'member:bob-example';

/** A pending prefix on `prefix` of `sourceId`: the SQL arms' row, or the store's own record on the Rust arm. */
async function pendingPrefix(engine: BrainEngine, backend: ParityBackend, sourceId: string, prefix: string): Promise<void> {
  if (backend === 'rust') {
    const brain = (engine as unknown as RustEngine).openStore('restrictFolder').brain as unknown as {
      putAccessPolicyState(sourceId: string): Promise<void>;
      putAccessPendingCoverage(row: Record<string, unknown>): Promise<void>;
    };
    await brain.putAccessPolicyState(sourceId);
    await brain.putAccessPendingCoverage({ source_id: sourceId, prefix, reason: 'pending' });
    return;
  }
  await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
  await engine.executeRaw(`INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ($1, $2, 'pending')`, [sourceId, prefix]);
}

const note = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: `About ${title}.`, timeline: '', frontmatter });

/** The pages every case reads; `secret/` is made pending after they are written. */
const SLUGS = ['notes/open', 'notes/private', 'notes/readers', 'secret/pending', 'notes/gone', 'notes/missing'];

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, 'other');
  await engine.putPage('notes/open', note('open'));
  await engine.putPage('notes/private', note('private', { visibility: 'private' }));
  await engine.putPage('notes/readers', note('readers', { readable_by: ['alice-example'] }));
  await engine.putPage('secret/pending', note('pending'));
  await engine.putPage('notes/gone', note('gone'));
  await engine.softDeletePage('notes/gone');
  await engine.putPage('notes/open', note('open in other'), { sourceId: 'other' });
  await engine.putPage('notes/readers', note('readers in other'), { sourceId: 'other' });
  await pendingPrefix(engine, backend, 'default', 'secret/');
}

const SHORT_FORM = 'a member on a brain that names no readers';

/** The caller records the cases read under; `none` is no record at all. */
const CALLERS: Array<{ name: string; access: Partial<CallerAccess> | null }> = [
  { name: 'none', access: null },
  { name: 'a member of the readers', access: { identity: [ALICE], hidePrivate: true } },
  { name: 'another member', access: { identity: [BOB], hidePrivate: true } },
  { name: SHORT_FORM, access: { identity: [ALICE], hidePrivate: true, restricted: false } },
  { name: 'a record that names the secret prefix', access: { identity: [ALICE], hidePrivate: true, folderCoverage: [{ source_id: 'default', prefix: 'secret/' }] } },
  { name: 'a record that names no coverage', access: { identity: [BOB], hidePrivate: true, folderCoverage: [] } },
];

/**
 * The slugs a caller's `policy` part is asked about. The `read` part of a caller on a brain that names no readers is not asked
 * about the page under a pending prefix: the short form reads no pending prefix, while the store, whose restriction flag is set
 * by the pages that name readers, also applies the live prefix. That is the store's documented stricter answer (private-provenance.ts,
 * the `open` flag), not a rule this case holds to PGLite's bytes.
 */
const askedAbout = (c: { name: string }, policy: 'read' | 'access', slugs: readonly string[]): string[] =>
  slugs.filter(slug => !(c.name === SHORT_FORM && policy === 'read' && slug === 'secret/pending'));

const as = <T>(access: Partial<CallerAccess> | null, run: () => Promise<T>): Promise<T> => access === null ? run() : withCallerAccess(access, run);

describe('engine parity: page visibility guards', () => {
  parityTest('readPageWorldVisible is false for a page under a pending prefix, a hidden, a deleted and a missing page, per caller',
    { methods: ['putPage', 'softDeletePage', 'readPageWorldVisible'] }, async (engine, backend) => {
      await seed(engine, backend);
      const out: Record<string, Record<string, boolean>> = {};
      for (const c of CALLERS) {
        out[c.name] = {};
        for (const slug of SLUGS) out[c.name]![slug] = await as(c.access, () => engine.readPageWorldVisible('default', slug));
        out[c.name]!['other:notes/open'] = await as(c.access, () => engine.readPageWorldVisible('other', 'notes/open'));
      }
      // No record: the live pending prefix hides the page (the bug read it as visible on the Rust arm).
      expect(out.none!['secret/pending']).toBe(false);
      expect(out.none!['notes/open']).toBe(true);
      expect(out.none!['notes/readers']).toBe(false);
      expect(out.none!['notes/gone']).toBe(false);
      // A record's coverage is the whole pending test: one that does not name the prefix hides nothing there.
      expect(out['a record that names the secret prefix']!['secret/pending']).toBe(false);
      return out;
    });

  parityTest('readPageHiddenFromCaller judges the read and access parts per caller, including the short form',
    { methods: ['putPage', 'softDeletePage', 'readPageHiddenFromCaller'] }, async (engine, backend) => {
      await seed(engine, backend);
      const out: Record<string, Record<string, boolean>> = {};
      for (const c of CALLERS) {
        for (const policy of ['read', 'access'] as const) {
          const key = `${c.name} / ${policy}`;
          out[key] = {};
          for (const slug of askedAbout(c, policy, SLUGS)) out[key]![slug] = await as(c.access, () => engine.readPageHiddenFromCaller('default', slug, { policy }));
        }
      }
      // A member on a brain that names no readers: the short form hides a page that names readers, even from a member of them.
      expect(out[`${SHORT_FORM} / access`]!['notes/readers']).toBe(true);
      expect(out['a member of the readers / access']!['notes/readers']).toBe(false);
      return out;
    });

  parityTest('readCallerPageAccess reports a page that names readers as unreadable to a member on a brain that names no readers',
    { methods: ['putPage', 'softDeletePage', 'readCallerPageAccess'] }, async (engine, backend) => {
      await seed(engine, backend);
      const pages = [...SLUGS.map(slug => ({ source_id: 'default', slug })), { source_id: 'other', slug: 'notes/open' }, { source_id: 'other', slug: 'notes/readers' }];
      const out: Record<string, string[]> = {};
      for (const c of CALLERS) {
        for (const policy of ['read', 'access'] as const) {
          const asked = askedAbout(c, policy, SLUGS);
          const rows = await as(c.access, () => engine.readCallerPageAccess(pages.filter(p => p.source_id !== 'default' || asked.includes(p.slug)), { policy }));
          out[`${c.name} / ${policy}`] = sorted(rows.map(r => `${r.source_id}:${r.slug}=${r.readable}`));
        }
      }
      expect(out[`${SHORT_FORM} / access`]).toContain('default:notes/readers=false');
      expect(out['a member of the readers / access']).toContain('default:notes/readers=true');
      return out;
    });

  parityTest('readPrivateOnlySlugs names the slugs whose every in-scope row the caller policy hides, by scope and deleted rows',
    { methods: ['putPage', 'softDeletePage', 'readPrivateOnlySlugs'] }, async (engine, backend) => {
      await seed(engine, backend);
      const out: Record<string, string[]> = {};
      for (const c of CALLERS) {
        const slugs = askedAbout(c, 'read', SLUGS);
        const read = (scope?: { sourceId?: string; sourceIds?: string[] }, opts?: { includeDeleted?: boolean }) =>
          as(c.access, async () => sorted(await engine.readPrivateOnlySlugs(slugs, scope, opts)));
        out[`${c.name} / every source`] = await read();
        out[`${c.name} / other`] = await read({ sourceId: 'other' });
        out[`${c.name} / federated`] = await read({ sourceIds: ['default', 'other'] }, { includeDeleted: true });
      }
      expect(out['none / every source']).toContain('notes/private');
      expect(out['none / every source']).toContain('secret/pending');
      return out;
    });
});
