/**
 * `gbrain backup restore` replays the purges the brain recorded after its archive (the purge mirror). A fact purge
 * (purge_fact) removes the claim from every live store its sweep covers; the replay of that purge in the restored
 * brain must leave no more of the claim than the live purge left in the original.
 *
 * 1. Protects: after a backup, a purge_fact of a claim and a restore of that backup, the restored brain's chunks and
 *    request journal hold the claim no more than the live brain's do; the replay reports complete; the page's chunks
 *    are rebuilt from its purged body and its text projection is sealed again.
 * 2. Fails when: the replay of a fact purge rewrites the page body and drops the fact row but keeps the page's old
 *    chunks (still holding the claim, behind an unsealed projection nothing rebuilds) and the intent of the request
 *    that wrote the claim.
 * 3. File-configured PGLite brain, in process (the backup format); synthetic page.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { beliefPage, openFileBeliefBrain, withFileBeliefBrain, type BeliefBrain } from './helpers/belief-ledger.ts';

const SOURCE = 'fact-purge-replay';
const SLUG = 'companies/acme-example';
const CLAIM = 'Acme keeps the spare key under the walrus-garnet pot';
const KEPT = 'Acme sells widgets';
const purgeOp = operations.find(o => o.name === 'purge_fact')!;

async function purgeFact(b: BeliefBrain, claim: string): Promise<void> {
  const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL ORDER BY id LIMIT 1', [b.sourceId, claim]);
  const dry = await purgeOp.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, unknown>;
  await purgeOp.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
}

/** The stores of a brain that still hold `claim`. */
async function holders(engine: BrainEngine, claim: string): Promise<string[]> {
  const needle = claim.toLowerCase();
  const found: string[] = [];
  for (const [store, sql] of [
    ['facts', 'SELECT fact AS t FROM facts'],
    ['pages', "SELECT compiled_truth || COALESCE(timeline, '') AS t FROM pages"],
    ['content_chunks', 'SELECT chunk_text AS t FROM content_chunks'],
    ['persistence_requests', 'SELECT intent::text AS t FROM persistence_requests WHERE intent IS NOT NULL'],
  ] as const) {
    if ((await engine.executeRaw<{ t: string | null }>(sql)).some(r => r.t?.toLowerCase().includes(needle))) found.push(store);
  }
  return found;
}

async function pageProjection(engine: BrainEngine) {
  const [page] = await engine.executeRaw<{ sealed: boolean | null }>(
    'SELECT text_projection_revision = knowledge_revision AS sealed FROM pages WHERE slug = $1', [SLUG]);
  const chunks = await engine.executeRaw<{ t: string }>(
    'SELECT c.chunk_text AS t FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1 ORDER BY c.chunk_index', [SLUG]);
  return { sealed: page?.sealed === true, chunks: chunks.length, kept: chunks.some(c => c.t.includes(KEPT)) };
}

test('a restore replaying a fact purge leaves the claim in no chunk and no request intent, as the live purge does', async () => {
  await withFileBeliefBrain(SOURCE, async fb => {
    await fb.open(async b => {
      await b.put(SLUG, beliefPage({ prose: 'Acme.' }));
      await b.put(SLUG, beliefPage({ facts: [CLAIM, KEPT] }));
      expect(await holders(b.engine, CLAIM)).toEqual(['facts', 'pages', 'content_chunks', 'persistence_requests']);
    });
    const archive = join(fb.home, 'archive.gbrain-backup');
    await createPgliteBackup({ root: fb.home, output: archive });
    // The live purge: no store keeps the claim.
    expect(await fb.open(async b => { await purgeFact(b, CLAIM); return holders(b.engine, CLAIM); })).toEqual([]);

    const into = join(fb.home, 'restored');
    const result = await restorePgliteBackup({ archive, into });
    expect(result.purge_replay.state).toBe('complete');
    const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
    try {
      expect(await holders(brain.engine, CLAIM)).toEqual([]);
      expect(await pageProjection(brain.engine)).toEqual({ sealed: true, chunks: 1, kept: true });
    } finally { await close(); }
  });
}, 300_000);
