/**
 * What a remote caller reads of the events the real writers append (slice g3, review pass 6): the fields a writer puts in an event's
 * value, beyond the ones the first grammar read, and the totals a bulk run writes over a stream's subjects.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote read of the belief history hides a `page.renamed` event whose old slug names a page the caller may not read
 *    (a private page that took the slug later) and a fallback rename that absorbed another page's lifetime (the absorbed lifetime has
 *    ended); it still answers a rename whose old slug names no page. A bulk retier summary reaches a remote caller without the
 *    `subjects` and `to` totals it holds (they count every subject of the stream, private ones too), and its value hash covers the
 *    value as sent.
 *  - Regression: the first grammar read value references only from a fact's `entity`, so a rename named a private page by `old_slug`
 *    or `new_slug`, or an ended lifetime by `absorbed_lifetime`, and passed; the scrubber dropped only a page event's `counts`.
 *  - Why existing coverage misses it: belief-history-remote-read.test.ts writes its events by hand with the fields the grammar reads.
 *    These probes run the writers (`renamePageOntoSlug`, `carryRenameIdentity`, `appendBulkRetier`) and read what they wrote.
 *  - Seam: none. PGLite, and Postgres when DATABASE_URL names a test database.
 */
import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { appendBulkRetier } from '../src/core/belief/retier.ts';
import { readBeliefHistory } from '../src/core/belief/history.ts';
import { valueHash } from '../src/core/belief/keys.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';

const remote = (b: BeliefBrain) => readBeliefHistory(b.engine, { sourceId: b.sourceId, remote: true });
const local = (b: BeliefBrain) => readBeliefHistory(b.engine, { sourceId: b.sourceId, remote: false });
const renames = (rows: Array<{ event_type: string; value: Record<string, unknown> | null }>) => rows.filter(e => e.event_type === 'page.renamed');
const priv = { visibility: 'private' };

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`remote reads of belief events with writer fields (${engineCase.name})`, () => {
    test('a rename whose old slug names a private page is hidden, and one whose old slug names no page is read', () => beliefBrain(async b => {
      await b.put('notes/old-example', beliefPage({ type: 'note', title: 'Old', facts: ['Old example has a roof'] }));
      await b.put('notes/free-example', beliefPage({ type: 'note', title: 'Free', facts: ['Free example has a door'] }));
      await renamePageOntoSlug(b.engine, { sourceId: b.sourceId, oldSlug: 'notes/old-example', newSlug: 'notes/new-example', to: 'notes/new-example.md' });
      await renamePageOntoSlug(b.engine, { sourceId: b.sourceId, oldSlug: 'notes/free-example', newSlug: 'notes/freed-example', to: 'notes/freed-example.md' });
      // A private page takes the old slug after the rename (the renamed file is gone from its old path).
      rmSync(join(b.root, 'notes/old-example.md'), { force: true });
      await b.put('notes/old-example', beliefPage({ type: 'note', title: 'Taken', frontmatter: priv }));
      expect(renames(await local(b)).map(e => e.value!.old_slug).sort()).toEqual(['notes/free-example', 'notes/old-example']);
      expect(renames(await remote(b)).map(e => e.value!.old_slug)).toEqual(['notes/free-example']);
    }, { databaseUrl: engineCase.databaseUrl }), 120_000);

    test('a fallback rename that absorbed another page lifetime is hidden: the absorbed lifetime has ended', () => beliefBrain(async b => {
      await b.put('notes/stale-example', beliefPage({ type: 'note', title: 'Stale' }));
      await b.put('notes/dest-example', beliefPage({ type: 'note', title: 'Stale' }));
      await carryRenameIdentity(b.engine, b.sourceId, 'notes/stale-example', 'notes/dest-example');
      const absorbed = renames(await local(b)).filter(e => e.value!.absorbed_lifetime !== undefined);
      expect(absorbed).toHaveLength(1);
      const read = await remote(b);
      expect(renames(read).filter(e => e.value!.absorbed_lifetime !== undefined)).toEqual([]);
      expect(JSON.stringify(read)).not.toContain(String(absorbed[0]!.value!.absorbed_lifetime));
    }, { databaseUrl: engineCase.databaseUrl }), 120_000);

    test('a bulk retier summary reaches a remote caller without the totals over the stream, and its value hash covers the value as sent', () => beliefBrain(async b => {
      await b.put('companies/acme-example', beliefPage({ facts: ['Acme sells widgets', { claim: 'Acme payroll is late', visibility: 'private' }] }));
      const ids = (await b.engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 ORDER BY id`, [b.sourceId])).map(r => Number(r.id));
      expect(ids.length).toBeGreaterThanOrEqual(2);
      await b.engine.transaction(async tx => { await appendBulkRetier(tx, ids.map(id => ({ table: 'facts', id, from: 'owner', to: 'unknown' })), 'trust_backfill'); });
      const summary = (rows: Array<{ event_type: string; value: Record<string, unknown> | null }>) => rows.filter(e => e.event_type === 'trust.retiered' && e.value?.summary === true);
      expect(summary(await local(b))).toHaveLength(1);
      expect(summary(await local(b))[0]!.value).toMatchObject({ summary: true, subjects: ids.length });
      const read = summary(await remote(b)) as Array<{ value: Record<string, unknown>; value_hash: string; prior_hash: string | null; state_hash: string }>;
      expect(read).toHaveLength(1);
      expect(Object.keys(read[0]!.value)).toEqual(['summary']);
      expect(read[0]!.value_hash).toBe(valueHash(read[0]!.value));
      expect(read[0]!.prior_hash).toBeNull();
      expect(read[0]!.state_hash).toBe('');
    }, { databaseUrl: engineCase.databaseUrl }), 120_000);
  });
}
