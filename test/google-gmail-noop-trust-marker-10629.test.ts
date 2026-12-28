import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { createConnectorFixture, options, json, googleConfig, withGoogleAccount, settleConnectorWrites } from './helpers/connector-fixture.ts';

/**
 * #10629: a Gmail page imported before #9676 stamped `trust_tier: external_untrusted` has no marker line in its stored
 * frontmatter or its canonical file. A re-fetch of the unchanged thread is a content no-op (CEO-21 reads the marker the
 * import stamped as no change), but the prepared file target carried the stamped marker, so the no-op check admitted
 * the thread as `canonical_file_differs` on every sweep: a no-op publication never rewrites the file, so one receipt per
 * thread per sweep, forever. The no-op's file target now keeps the stored marker (or its absence).
 *
 * Protects: an unchanged re-fetch of such a page admits no receipt; a thread whose content changed is still admitted
 * and its file then gains the marker. Seams: the real managed Gmail importer with a fake Gmail API, PGLite always and
 * Postgres with DATABASE_URL (test/e2e/google-gmail-noop-trust-marker-10629.test.ts).
 */
const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const b64url = (s: string) => Buffer.from(s, 'utf-8').toString('base64url');
const NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const DAY = 86_400_000;
const config = { ...googleConfig, g_services: 'gmail', g_history_days: 400 };
const THREADS = Array.from({ length: 3 }, (_, i) => ({ tid: `19bb0000000c${String(i).padStart(4, '0')}`, ms: NOW_MS - (30 + i * 20) * DAY }));

/** Fake Gmail: the backfill lists every thread; once `touch` is set, each history listing names every thread again. */
function fakeGmail(account: string, world: { historyId: number; touch: boolean; body: (tid: string) => string }) {
  const fetcher = async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: account, historyId: String(world.historyId) });
    if (u.pathname.endsWith('/users/me/messages')) {
      const q = u.searchParams.get('q') ?? '';
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0);
      const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity);
      const hits = THREADS.filter(t => t.ms / 1000 >= after && t.ms / 1000 < before).sort((a, b) => b.ms - a.ms);
      return json({ messages: hits.map(t => ({ id: `m-${t.tid}`, threadId: t.tid })) });
    }
    if (u.pathname.endsWith('/users/me/history')) {
      if (!world.touch) return json({ historyId: String(world.historyId), history: [] });
      world.historyId++;
      return json({ historyId: String(world.historyId), history: THREADS.map((t, i) => ({ id: String(world.historyId * 10 + i),
        labelsAdded: [{ message: { id: `m-${t.tid}`, threadId: t.tid }, labelIds: ['IMPORTANT'] }] })) });
    }
    const m = u.pathname.match(/\/users\/me\/threads\/([^/]+)$/);
    if (m) {
      const t = THREADS.find(x => x.tid === m[1])!;
      return json({ id: t.tid, messages: [{ id: `m-${t.tid}`, threadId: t.tid, labelIds: [], internalDate: String(t.ms),
        payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Bob Example <bob@example.com>' }, { name: 'To', value: account },
          { name: 'Subject', value: `Planning ${t.tid}` }], body: { data: b64url(world.body(t.tid)) } } }] });
    }
    return json({ error: { message: 'unexpected fixture route' } }, 400);
  };
  return withGoogleAccount(fetcher, account);
}

const receipts = async (engine: BrainEngine, sourceId: string) => Object.fromEntries((await engine.executeRaw<{ slug: string; n: number }>(
  `SELECT slug, count(*)::int AS n FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='connector_v2_import' GROUP BY slug ORDER BY slug`,
  [sourceId])).map(r => [r.slug, r.n]));

const pageFiles = (dir: string) => (readdirSync(dir, { recursive: true }) as string[])
  .filter(p => p.endsWith('.md') && !p.split('/').some(s => s.startsWith('.'))).map(p => join(dir, p));

/** Rewinds every page of the source to how an import before #9676 left it: no trust_tier line in the row or the file. */
async function dropMarkers(engine: BrainEngine, sourceId: string, dir: string) {
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter - 'trust_tier' WHERE source_id=$1", [sourceId]);
  // The marker is not part of the page text, so the stored projection is as current as it was before the edit.
  await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id=$1', [sourceId]);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const files = pageFiles(dir);
  expect(files).toHaveLength(THREADS.length);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^trust_tier: external_untrusted$/m);
    writeFileSync(file, text.replace(/^trust_tier:.*\n/m, ''));
  }
}

test('#10629: an unchanged re-fetch of a Gmail page whose file has no trust_tier line admits no receipt', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const cfg = parseGoogleSourceConfig(config, f.dir);
    const edited = new Set<string>();
    const world = { historyId: 1000, touch: false, body: (tid: string) => edited.has(tid) ? `Revised agenda for ${tid}.` : `Agenda for ${tid}.` };
    const sweep = async () => {
      await runGoogleSync(engine, f.id, cfg, options, fakeGmail(cfg.account, world));
      await settleConnectorWrites(engine, f.id);
      await disposePersistenceConsumer(engine);
    };
    await sweep();
    const first = await receipts(engine, f.id);
    expect(Object.values(first)).toEqual(THREADS.map(() => 1));
    await dropMarkers(engine, f.id, f.dir);

    world.touch = true;
    await sweep();
    await sweep();
    expect(await receipts(engine, f.id)).toEqual(first);
    expect(pageFiles(f.dir).filter(file => /^trust_tier:/m.test(readFileSync(file, 'utf8')))).toEqual([]);

    edited.add(THREADS[0]!.tid);
    await sweep();
    const after = await receipts(engine, f.id);
    const changed = Object.entries(after).filter(([slug, n]) => n !== first[slug]);
    expect(changed).toEqual([[changed[0]![0], 2]]);
    const [page] = await engine.executeRaw<{ compiled_truth: string; marker: string | null }>(
      "SELECT compiled_truth, frontmatter->>'trust_tier' AS marker FROM pages WHERE source_id=$1 AND slug=$2", [f.id, changed[0]![0]]);
    expect(page!.compiled_truth).toContain('Revised agenda');
    expect(page!.marker).toBe('external_untrusted');
    expect(pageFiles(f.dir).filter(file => /^trust_tier: external_untrusted$/m.test(readFileSync(file, 'utf8')))).toHaveLength(1);
  }
}), 240_000);
