/**
 * #14769: a take saved or resolved without a date is dated with the brain's calendar day (brain.timezone), not the UTC day.
 *
 * Fails when: a take added or graded shortly after local midnight carries the day before; an explicit date changes; a
 * brain without a timezone stops using the UTC day.
 * Real seams: both engines (Postgres with DATABASE_URL), the page file and the takes index. Made-up names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseTakesFence } from '../src/core/takes-fence.ts';
import { addTakeToPage, resolveTakeOnPage } from '../src/core/takes-write.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const JUST_AFTER_MIDNIGHT_IN_TOKYO = new Date('2027-02-28T15:15:00Z');

for (const backend of testBackends()) describe(`the default day of a take (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let repo: string;
  let cli: LocalRegistration;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    cli = await registerLocalWriter(engine, 'cli');
    repo = mkdtempSync(join(tmpdir(), 'gbrain-take-day-'));
    await engine.setConfig('sync.repo_path', repo);
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repo]);
    await claimWorktree(engine, 'default', repo);
  }, 120_000);
  afterEach(() => { setSystemTime(); });
  afterAll(async () => {
    setSystemTime();
    await disposePersistenceConsumer(engine);
    await close();
    rmSync(repo, { recursive: true, force: true });
  });

  async function call(operation: string, params: Record<string, unknown>) {
    const request = { request_id: randomUUID(), ...params };
    for (;;) {
      const answer = await withVerifiedLocalRegistration(engine, cli, () =>
        dispatchToolCall(engine, operation, request, { config: { engine: backend, embedding_disabled: true } as never, remote: false, sourceId: 'default' }));
      const body = JSON.parse(answer.content[0]!.text);
      if (body.error === 'write_pending') continue;
      expect(answer.isError ?? false, answer.content[0]!.text).toBe(false);
      return body;
    }
  }
  async function seed(slug: string, sourceId = 'default', dir = repo) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `About ${slug}.` }, { sourceId });
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId }))!;
    const path = join(dir, `${slug}.md`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, serializePageToMarkdown(snapshot.page, snapshot.tags));
  }
  const onPage = (slug: string, dir = repo) => parseTakesFence(readFileSync(join(dir, `${slug}.md`), 'utf8')).takes
    .map(t => ({ since: t.sinceDate, resolved: t.resolvedAt?.slice(0, 10) }));
  const inIndex = async (slug: string) => (await engine.executeRaw<{ since_date: string }>(
    `SELECT k.since_date FROM takes k JOIN pages p ON p.id = k.page_id WHERE p.slug = $1 AND p.source_id = 'default' ORDER BY k.row_num`, [slug])).map(r => r.since_date);
  const take = (slug: string, claim: string) => ({ slug, claim, kind: 'bet', holder: 'world' });

  for (const [zone, day] of [['Asia/Tokyo', '2027-03-01'], ['America/Los_Angeles', '2027-02-28'], ['', '2027-02-28'], ['Not/A_Zone', '2027-02-28']] as const) {
    test(`with brain.timezone "${zone}" it is ${day}`, async () => {
      const slug = `notes/garden-plan-${zone.toLowerCase().replace(/[^a-z]+/g, '-') || 'unset'}`;
      await engine.setConfig('brain.timezone', zone);
      await seed(slug);
      setSystemTime(JUST_AFTER_MIDNIGHT_IN_TOKYO);
      await call('takes_add', take(slug, 'Basil flowers within 6 months'));
      await call('takes_add', { ...take(slug, 'Mint spreads to the path'), since: '2026-05-04' });
      await call('takes_resolve', { slug, row_num: 1, quality: 'correct' });
      expect(onPage(slug)).toEqual([{ since: day, resolved: day }, { since: '2026-05-04', resolved: undefined }]);
      expect(await inIndex(slug)).toEqual([day, '2026-05-04']);
    }, 60_000);
  }

  test('a take resolved through the page writer gets the same day', async () => {
    const slug = 'notes/garden-direct';
    const dir = join(repo, '..', `${basename(repo)}-direct`);
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('direct', 'direct', $1)`, [dir]);
      await engine.setConfig('brain.timezone', 'Asia/Tokyo');
      await seed(slug, 'direct', dir);
      const target = { engine, slug, brainDir: dir, sourceId: 'direct' };
      await addTakeToPage(target, { claim: 'Tomatoes ripen in July', kind: 'bet', holder: 'world', weight: 0.7 });
      setSystemTime(JUST_AFTER_MIDNIGHT_IN_TOKYO);
      await resolveTakeOnPage(target, 1, { quality: 'correct', resolvedBy: 'world' });
      expect(onPage(slug, dir)[0]!.resolved).toBe('2027-03-01');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
