/**
 * BrainEngine parity: a quarantine hold is tied to its page by the page's permanent id (`write_gate_holds.page_id`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite, Postgres and Rust, a hold written for a page that already exists carries that page's id (the id the
 *    writer passed, or else the page found at the slug), the same hold written again re-opens one row (seen_count up, one row in
 *    the list), the same hold written after the page was renamed still re-opens that row and takes the new slug, a hold for a slug
 *    no page has stays unbound and dedups by slug, and a page id from another source binds nothing.
 *  - Regression: the Rust engine dropped `page_id` from the input and answered `page_id: null` for every hold, so a hold on a
 *    renamed page was written a second time on Rust while the SQL engines re-opened the first.
 *  - Why existing coverage misses it: the purge and probe cases write holds by slug and never read `page_id` back, and no case
 *    renames a page between two writes of one hold.
 *  - Seam: none. Real engines, typed members only.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { PurgeStoreProbe } from '../../src/core/engine-sql/purge-verify.ts';
import { boundedProbe } from '../../src/core/facts/purge-verify.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string) => ({ type: 'note', title, compiled_truth: `${title} body`, timeline: '' }) as never;
const hold = (sourceId: string, slug: string, page_id?: number | null) => ({
  kind: 'fact' as const, source_id: sourceId, slug, fingerprint: 'fp-1', detector_version: 1, tier: 'agent_written',
  reason_families: ['prompt_injection'], reasons: ['ignore previous instructions'], detector_error: false,
  payload: { fact: 'x', kind: 'preference' }, write_origin: null, request_id: null, ...(page_id === undefined ? {} : { page_id }),
});

/** A hold as it reads back: the page binding as a comparison against the page id, never the id itself (ids differ per engine). */
async function shape(engine: BrainEngine, id: number, pageId: number) {
  const row = (await engine.getWriteGateHoldRow(id))!;
  return { slug: row.slug, bound: row.page_id === null ? null : row.page_id === pageId, candidates: row.page_candidates, seen: row.seen_count, status: row.status };
}

describe('engine parity: write gate holds follow their page id', () => {
  parityTest(
    'a hold binds to its page, re-opens one row when written again, and follows the page through a rename',
    { methods: ['putPage', 'getPage', 'updateSlug', 'upsertWriteGateHold', 'getWriteGateHoldRow', 'listWriteGateHoldRows', 'decideWriteGateHold'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work');
      await engine.putPage('notes/a', note('Alpha'));
      const a = (await engine.getPage('notes/a'))!;
      await engine.putPage('notes/other', note('Other'), { sourceId: 'work' });
      const other = (await engine.getPage('notes/other', { sourceId: 'work' }))!;
      const pageId = Number(a.id);

      // Written with the page's id.
      const byId = await engine.upsertWriteGateHold(hold('default', 'notes/a', pageId));
      const first = await shape(engine, byId, pageId);
      // The same hold again, now without the id: the page at the slug is found and the same row re-opens.
      const bySlug = await engine.upsertWriteGateHold(hold('default', 'notes/a'));
      // A decided hold is re-opened by the same content.
      await engine.decideWriteGateHold(byId, 'dropped', 'owner');
      const again = await engine.upsertWriteGateHold(hold('default', 'notes/a', pageId));
      const second = await shape(engine, byId, pageId);

      // The page is renamed; the same hold arrives under the new slug with the same page id.
      await engine.updateSlug('notes/a', 'notes/b');
      const renamed = await engine.upsertWriteGateHold(hold('default', 'notes/b', pageId));
      const third = await shape(engine, byId, pageId);
      const listed = (await engine.listWriteGateHoldRows({ status: 'all', limit: 50 })).map((r) => ({ slug: r.slug, bound: r.page_id === pageId }));

      // A hold for a slug no page has is unbound and dedups by slug.
      const loose = await engine.upsertWriteGateHold(hold('default', 'notes/none'));
      const looseAgain = await engine.upsertWriteGateHold(hold('default', 'notes/none'));
      const looseRow = await shape(engine, loose, pageId);
      // A page id of another source binds nothing: the hold is unbound at a slug no page of its source has.
      const foreign = await engine.upsertWriteGateHold(hold('default', 'notes/elsewhere', Number(other.id)));
      const foreignRow = await shape(engine, foreign, pageId);

      const out = {
        sameRow: { bySlug: bySlug === byId, again: again === byId, renamed: renamed === byId },
        first, second, third, listed,
        loose: { sameRow: loose === looseAgain, row: looseRow },
        foreign: { row: foreignRow, distinct: foreign !== byId && foreign !== loose },
      };
      expect(out.first).toEqual({ slug: 'notes/a', bound: true, candidates: null, seen: 1, status: 'held' });
      expect(out.second).toEqual({ slug: 'notes/a', bound: true, candidates: null, seen: 3, status: 'held' });
      expect(out.third).toEqual({ slug: 'notes/b', bound: true, candidates: null, seen: 4, status: 'held' });
      expect(out.sameRow).toEqual({ bySlug: true, again: true, renamed: true });
      expect(out.listed.filter((r) => r.bound)).toEqual([{ slug: 'notes/b', bound: true }]);
      expect(out.loose).toEqual({ sameRow: true, row: { slug: 'notes/none', bound: null, candidates: null, seen: 2, status: 'held' } });
      expect(out.foreign.row.bound).toBeNull();
      return out;
    },
  );

  parityTest(
    'a hold waiting for its slug binds when the page is first created there, unless its page was renamed away',
    { methods: ['putPage', 'getPage', 'updateSlug', 'upsertWriteGateHold', 'getWriteGateHoldRow'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work');
      // Written before any page has the slug: unbound.
      const waiting = await engine.upsertWriteGateHold(hold('default', 'notes/late'));
      // A hold of another source at the same slug is not this page's.
      const otherSource = await engine.upsertWriteGateHold(hold('work', 'notes/late'));
      const before = (await engine.getWriteGateHoldRow(waiting))!;
      await engine.putPage('notes/late', note('Late'));
      const page = (await engine.getPage('notes/late'))!;
      const pageId = Number(page.id);
      const bound = await shape(engine, waiting, pageId);
      const foreign = (await engine.getWriteGateHoldRow(otherSource))!;
      // The page is renamed; the same hold written under the new slug re-opens the bound row.
      await engine.updateSlug('notes/late', 'notes/late-b');
      const renamed = await engine.upsertWriteGateHold(hold('default', 'notes/late-b'));
      const afterRename = await shape(engine, waiting, pageId);

      // A page that moved away and a new page that reuses its old name: the hold written at the old name between the two stays
      // unbound (its page was renamed, not created here).
      await engine.putPage('notes/old', note('Old'));
      await engine.updateSlug('notes/old', 'notes/new');
      const reused = await engine.upsertWriteGateHold(hold('default', 'notes/old'));
      await engine.putPage('notes/old', note('Reused'));
      const reusedPage = (await engine.getPage('notes/old'))!;
      const reusedRow = await shape(engine, reused, Number(reusedPage.id));

      const out = {
        before: { unbound: before.page_id === null, slug: before.slug },
        bound, otherSource: { unbound: foreign.page_id === null },
        renamed: { sameRow: renamed === waiting }, afterRename,
        reused: reusedRow,
      };
      expect(out.before).toEqual({ unbound: true, slug: 'notes/late' });
      expect(out.bound).toEqual({ slug: 'notes/late', bound: true, candidates: null, seen: 1, status: 'held' });
      expect(out.otherSource.unbound).toBe(true);
      expect(out.renamed.sameRow).toBe(true);
      expect(out.afterRename).toEqual({ slug: 'notes/late-b', bound: true, candidates: null, seen: 2, status: 'held' });
      expect(out.reused).toEqual({ slug: 'notes/old', bound: null, candidates: null, seen: 1, status: 'held' });
      return out;
    },
  );

  parityTest(
    'a purge deletes the holds bound to the purged page wherever it was renamed to, and leaves a hold bound to another page',
    { methods: ['putPage', 'getPage', 'updateSlug', 'upsertWriteGateHold', 'getWriteGateHoldRow', 'deletePurgedSlugHolds'] },
    async (engine) => {
      const alive = async (id: number) => (await engine.getWriteGateHoldRow(id)) !== null;
      const idOf = async (slug: string) => Number((await engine.getPage(slug))!.id);
      const counts = (r: { write_gate_holds: number; write_gate_receipts: number }) => ({ holds: Number(r.write_gate_holds), receipts: Number(r.write_gate_receipts) });

      // A hold bound to page P, which is then renamed; a new page Q takes the old name.
      await engine.putPage('notes/a', note('Alpha'));
      const p = await idOf('notes/a');
      const bound = await engine.upsertWriteGateHold(hold('default', 'notes/a'));
      await engine.updateSlug('notes/a', 'notes/b');
      await engine.putPage('notes/a', note('Alpha again'));
      const q = await idOf('notes/a');
      // Purging Q at the reused name leaves the hold that is bound to P.
      const purgeReused = counts(await engine.deletePurgedSlugHolds('default', [{ slug: 'notes/a', id: q }]));
      const afterReused = await alive(bound);
      // Purging P deletes it, though the hold still carries the old slug.
      const purgeOwner = counts(await engine.deletePurgedSlugHolds('default', [{ slug: 'notes/b', id: p }]));
      const afterOwner = await alive(bound);

      // An unbound hold at a name a page was renamed away from: kept while another page is reachable, deleted with the last one.
      await engine.putPage('notes/old', note('Old'));
      await engine.updateSlug('notes/old', 'notes/new');
      const n = await idOf('notes/new');
      const loose = await engine.upsertWriteGateHold({ ...hold('default', 'notes/old'), fingerprint: 'fp-2' });
      const purgeOther = counts(await engine.deletePurgedSlugHolds('default', [{ slug: 'notes/new', id: 2_000_000 }]));
      const afterOther = await alive(loose);
      const purgeLast = counts(await engine.deletePurgedSlugHolds('default', [{ slug: 'notes/new', id: n }]));
      const afterLast = await alive(loose);

      const out = { purgeReused, afterReused, purgeOwner, afterOwner, purgeOther, afterOther, purgeLast, afterLast };
      expect(out).toEqual({
        purgeReused: { holds: 0, receipts: 0 }, afterReused: true,
        purgeOwner: { holds: 1, receipts: 0 }, afterOwner: false,
        purgeOther: { holds: 0, receipts: 0 }, afterOther: true,
        purgeLast: { holds: 1, receipts: 0 }, afterLast: false,
      });
      return out;
    },
  );

  parityTest(
    'a page purge sweep deletes the holds bound to that page and leaves a hold bound to a page that took the name before',
    { methods: ['putPage', 'getPage', 'updateSlug', 'upsertWriteGateHold', 'getWriteGateHoldRow', 'deletePurgedPageHolds'] },
    async (engine) => {
      const alive = async (id: number) => (await engine.getWriteGateHoldRow(id)) !== null;
      const idOf = async (slug: string) => Number((await engine.getPage(slug))!.id);
      await engine.putPage('notes/p', note('P'));
      const p = await idOf('notes/p');
      const first = await engine.upsertWriteGateHold(hold('default', 'notes/p'));
      await engine.updateSlug('notes/p', 'notes/q');
      await engine.putPage('notes/p', note('P again'));
      const r = await idOf('notes/p');
      const second = await engine.upsertWriteGateHold(hold('default', 'notes/p'));
      const reused = (await engine.deletePurgedPageHolds('default', 'notes/p', r)).length;
      const afterReused = { first: await alive(first), second: await alive(second) };
      const owner = (await engine.deletePurgedPageHolds('default', 'notes/q', p)).length;
      const afterOwner = { first: await alive(first), second: await alive(second) };
      const out = { distinct: first !== second, reused, afterReused, owner, afterOwner };
      expect(out).toEqual({ distinct: true, reused: 1, afterReused: { first: true, second: false }, owner: 1, afterOwner: { first: false, second: false } });
      return out;
    },
  );

  parityTest(
    'the readers that look a hold up by slug find a bound hold through its page after a rename',
    {
      methods: ['putPage', 'getPage', 'updateSlug', 'upsertWriteGateHold', 'readFenceOverlayRows', 'readConceptStatedKinds', 'transaction', 'countPurgeProbe',
        'setPurgeProbeTimeout'],
    },
    async (engine) => {
      const idOf = async (slug: string) => Number((await engine.getPage(slug))!.id);
      const factHold = (slug: string, fingerprint: string, extra: Record<string, unknown> = {}) =>
        ({ ...hold('default', slug), fingerprint, payload: { row_num: 1, fact: 'x' }, ...extra });
      await engine.putPage('notes/a', note('Alpha'));
      const p = await idOf('notes/a');
      await engine.upsertWriteGateHold(factHold('notes/a', 'fp-1'));
      await engine.updateSlug('notes/a', 'notes/b');
      // A new page takes the old name.
      await engine.putPage('notes/a', note('Alpha again'));
      const q = await idOf('notes/a');

      // The fence overlay: is the row's fingerprint held on the page at this slug.
      const incoming = [{ row_num: 1, claim: 'x', visibility: 'world', fp: 'fp-1' }];
      const overlayHeld = async (slug: string) => (await engine.readFenceOverlayRows({ sourceId: 'default', slug }, incoming, { hideHeld: true }))[0]!.held;
      const overlay = { renamed: await overlayHeld('notes/b'), reusedName: await overlayHeld('notes/a') };

      // The stated-row check of a concept rebuild.
      const lists = { derivedLinkSources: ['markdown'], statedLabelKeys: ['access'], synthesisKeys: ['type', 'title'] };
      const stated = async (id: number, slug: string) => (await engine.readConceptStatedKinds(id, 'default', slug, lists)).kinds!.includes('write_gate_holds');
      const concept = { renamed: await stated(p, 'notes/b'), reusedName: await stated(q, 'notes/a') };

      // The purge receipt's probe: what a purge of the page at this slug would leave behind.
      const residue = async (slug: string, pageId?: number) => {
        const probe: PurgeStoreProbe = { kind: 'slug_key', store: 'write_gate_holds', sourceId: 'default', slug, ...(pageId === undefined ? {} : { pageId }) };
        const result = await boundedProbe(engine, probe, performance.now() + 60_000);
        return 'unverified' in result ? result.unverified : result.count;
      };
      // An unbound hold at a name a page was renamed away from.
      await engine.putPage('notes/old', note('Old'));
      await engine.updateSlug('notes/old', 'notes/new');
      const n = await idOf('notes/new');
      await engine.upsertWriteGateHold(factHold('notes/old', 'fp-2'));
      const probe = {
        renamed: await residue('notes/b', p), reusedName: await residue('notes/a', q), noId: await residue('notes/b'),
        unboundOwner: await residue('notes/new', n), unboundKept: await residue('notes/new', 2_000_000),
      };

      const out = { overlay, concept, probe };
      expect(out).toEqual({
        overlay: { renamed: true, reusedName: false },
        concept: { renamed: true, reusedName: false },
        probe: { renamed: 1, reusedName: 0, noId: 0, unboundOwner: 1, unboundKept: 0 },
      });
      return out;
    },
  );
});
