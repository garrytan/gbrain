/**
 * #14120: `gbrain sync` pays the embedding provider only for what it was asked to embed.
 *
 * Protects: `sync --all --no-embed` queues no paid job where a worker would run
 * one, and names the command that embeds later; a first sync and `--full` embed
 * the source they synced and leave the text other sources still wait with; the
 * estimate of a one-source sync counts that source's backlog.
 * Fails when: `--all` hands declined work to an embed-backfill job, a full sync
 * embeds with no source, or the estimate counts the whole brain again.
 * Why new: the cost-gate tests stop before a provider is called; none counted the
 * texts it was sent across two sources, on either engine.
 * Seams: a stand-in embedding transport that keeps every text it is sent.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSources } from '../src/commands/sources.ts';
import { runSync } from '../src/commands/sync.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) describe(`#14120 (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  let root: string, sent: string[] = [], printed: string[] = [];
  let spies: Array<{ mockRestore(): void }> = [];

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { if (close) await close(); else await engine.disconnect(); });
  beforeEach(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-fake' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      sent.push(...values);
      return { embeddings: values.map(() => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0))), usage: { tokens: values.length } };
    }) as never);
    root = mkdtempSync(join(tmpdir(), 'gbrain-no-embed-'));
    sent = []; printed = [];
    const keep = (...parts: unknown[]) => { printed.push(parts.join(' ')); };
    spies = [spyOn(console, 'log').mockImplementation(keep), spyOn(console, 'error').mockImplementation(keep),
      ...[process.stdout, process.stderr].map(stream => spyOn(stream, 'write').mockImplementation(((text: string) => { printed.push(String(text)); return true; }) as never))];
    for (const [id, notes] of [['archive', 5], ['notes', 2]] as const) await addSource(id, notes);
  });
  afterEach(async () => {
    for (const spy of spies) spy.mockRestore();
    __setEmbedTransportForTests(null); resetGateway();
    rmSync(root, { recursive: true, force: true });
    for (const sql of ['DELETE FROM minion_jobs', 'DELETE FROM pages', "DELETE FROM sources WHERE id <> 'default'"]) await engine.executeRaw(sql);
  });

  const git = (id: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: join(root, id), stdio: 'pipe' });
  function note(id: string, name: string): void {
    writeFileSync(join(root, id, 'topics', `${name}.md`), `---\ntype: concept\ntitle: ${name}\n---\n\nA note about ${id} ${name}.\n`);
    git(id, 'add', '-A'); git(id, 'commit', '-qm', name);
  }
  async function addSource(id: string, notes: number): Promise<void> {
    mkdirSync(join(root, id, 'topics'), { recursive: true });
    git(id, 'init', '-q');
    for (let i = 0; i < notes; i++) note(id, `${id}-${i}`);
    await runSources(engine, ['add', id, '--path', join(root, id), '--no-federated']);
  }
  const sync = (...args: string[]) => runSync(engine, [...args, '--no-pull']);
  const sentFrom = (id: string) => sent.filter(text => text.includes(`about ${id} `)).length;
  const jobs = () => engine.executeRaw<{ id: number }>("SELECT id FROM minion_jobs WHERE name = 'embed-backfill'");

  test('sync --all --no-embed queues no paid job and names the command for later', async () => {
    await sync('--all', '--no-embed');
    expect(await jobs()).toEqual([]);
    expect(sent).toEqual([]);
    for (const id of ['archive', 'notes']) expect(printed.join('\n')).toContain(`gbrain embed --stale --source ${id}`);
  }, 60_000);

  if (kind === 'postgres') test('without the flag, sync --all still hands the work to a job for each source', async () => {
    await sync('--all');
    expect(await jobs()).toHaveLength(2);
  }, 60_000);

  test('the first sync of one source leaves alone what another source waits with', async () => {
    await sync('--source', 'archive', '--no-embed');
    await sync('--source', 'notes');
    expect([sentFrom('archive'), sentFrom('notes')]).toEqual([0, 2]);
  }, 60_000);

  test('--full embeds and prices the backlog of its own source only', async () => {
    await sync('--source', 'archive', '--no-embed');
    await sync('--source', 'notes', '--no-embed');
    printed = [];
    await sync('--source', 'notes', '--full');
    expect([sentFrom('archive'), sentFrom('notes')]).toEqual([0, 2]);
    const waiting = await engine.sumStaleChunkChars({ sourceId: 'archive' });
    expect(waiting).toBeGreaterThan(0);
    const priced = Number(/includes ~([\d,]+) stale-backlog chars/.exec(printed.join('\n'))![1]!.replaceAll(',', ''));
    expect(priced).toBeGreaterThan(0);
    expect(priced).toBeLessThan(waiting);

    await sync('--source', 'archive', '--full');
    expect(sentFrom('archive')).toBe(5);
  }, 60_000);
});
