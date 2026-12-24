/**
 * No caller can give a fact an older save date.
 *
 * Protects MARKS_SHOWN_FROM (src/core/facts/own-preferences.ts): a preference saved without an origin keeps a place on
 * the startup list only when `created_at` lies before that moment, so `created_at` must be the database's own. On PGLite
 * and Postgres, every path that writes facts stores the time of the write, whatever older date the caller, the page, the
 * file or the turn names; a brain copied to another engine or restored from an archive keeps the date each fact had.
 * The census fails when a new statement writes `facts.created_at`. (Engine graduation copies whole tables verbatim and
 * checks a digest of both sides, test/graduation-copy.test.ts.)
 * Seam: chat transport only. Invented names only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { runFactsPipeline } from '../src/core/facts/backstop.ts';
import { ownPreferenceSql } from '../src/core/facts/own-preferences.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { copyMigrationFacts } from '../src/commands/migrate-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openFileBeliefBrain, withFileBeliefBrain } from './helpers/belief-ledger.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OLD = '2019-05-01';
const PAGE = 'projects/acme-example';
const table = (claim: string) => `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${claim} | preference | 1.0 | world | medium | ${OLD} |  | chat |  |
<!--- gbrain:facts:end -->`;
const page = (claim: string) => `---\ntitle: Acme Example\ntype: project\ndate: ${OLD}\ncreated_at: ${OLD}\ncreated: ${OLD}\n---\n\nSynthetic.\n\n## Facts\n\n${table(claim)}\n`;

for (const backend of testBackends()) describe(`a fact's save date on ${backend}`, () => {
  let engine: BrainEngine;
  let target: PGLiteEngine;
  let close: (() => Promise<void>) | undefined;
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-fact-date-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; }
    target = new PGLiteEngine(); await target.connect({}); await target.initSchema();
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); if (close) await close(); else await engine.disconnect(); await target.disconnect(); rmSync(home, { recursive: true, force: true }); });

  /** Runs one write and expects every fact it added to be dated between its start and its end, by the database's clock. */
  async function savedNow(added: number, write: () => Promise<unknown>) {
    const clock = async () => (await engine.executeRaw<{ at: string; id: number }>('SELECT now()::text AS at, (SELECT COALESCE(max(id),0)::int FROM facts) AS id'))[0];
    const before = await clock();
    await withEnv({ GBRAIN_HOME: home }, write);
    const rows = await engine.executeRaw<{ fact: string; now: boolean }>(
      'SELECT fact, created_at BETWEEN $1::text::timestamptz AND now() AS now FROM facts WHERE id > $2 ORDER BY id', [before.at, before.id]);
    expect(rows).toHaveLength(added);
    expect(rows.filter(r => !r.now)).toEqual([]);
  }
  const call = async (op: string, params: Record<string, unknown>) => {
    const r = await dispatchToolCall(engine, op, params, { remote: true, sourceId: 'default' });
    const text = (r.content[0] as { text: string }).text;
    expect(r.isError === true, text).toBe(false);
    return JSON.parse(text) as Record<string, any>;
  };
  const remember = (extra: Record<string, unknown>) => call('remember', { kind: 'preference', provenance: 'said in chat', visibility: 'world', infer_entity: false, ...extra });

  test('remember, replaces and a batch, with an older valid_from', async () => {
    let id = '';
    await savedNow(1, async () => { id = String((await remember({ fact: 'I like cedar colors best', valid_from: OLD })).id); });
    await savedNow(1, () => remember({ fact: 'I like quartz colors best', replaces: id, valid_from: OLD }));
    await savedNow(2, () => call('remember', { provenance: 'said in chat', valid_from: OLD, items: [
      { fact: 'I like maple colors best', kind: 'preference', infer_entity: false }, { fact: 'I like falcon colors best', kind: 'preference', infer_entity: false }] }));
    const refused = await dispatchToolCall(engine, 'remember', { fact: 'I like ember colors best', provenance: 'x', infer_entity: false, created_at: OLD }, { remote: true, sourceId: 'default' });
    const stored = await engine.executeRaw<{ old: boolean }>(`SELECT created_at < now() - interval '1 day' AS old FROM facts WHERE fact='I like ember colors best'`);
    expect(refused.isError === true ? stored : stored.filter(r => r.old)).toEqual([]);
  }, 60_000);

  test('a facts table in a page an agent writes, and in a file a sync or an import brings in', async () => {
    await savedNow(1, () => call('put_page', { slug: PAGE, content: page('I like willow colors best') }));
    const repo = mkdtempSync(join(home, 'repo-'));
    mkdirSync(join(repo, 'projects'));
    writeFileSync(join(repo, 'projects', 'widget-example.md'), page('I like cobalt colors best').replace('Acme Example', 'Widget Example'));
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...a], { stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_DATE: `${OLD}T00:00:00Z`, GIT_COMMITTER_DATE: `${OLD}T00:00:00Z` } });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'c');
    await engine.executeRaw(`INSERT INTO sources(id,name,local_path) VALUES('synced','synced',$1)`, [repo]);
    const synced = async () => { const { runExtractFacts } = await import('../src/core/cycle/extract-facts.ts');
      await performSync(engine, { repoPath: repo, sourceId: 'synced', noPull: true, noEmbed: true, concurrency: 1 } as never);
      await runExtractFacts(engine, { sourceId: 'synced' } as never); };
    await savedNow(1, synced);
  }, 60_000);

  test('capture from a turn dated years ago', async () => {
    configureGateway({ chat_model: 'anthropic:claude-haiku-4-5', embedding_disabled: true, env: { ANTHROPIC_API_KEY: 'synthetic-only' } } as never);
    __setChatTransportForTests(async () => ({ text: JSON.stringify({ facts: [{ fact: 'I like lantern colors best', kind: 'preference', entity: null, confidence: 1, notability: 'high', attributed_to: 'user', valid_from: OLD }] }),
      blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } }));
    try {
      await savedNow(1, () => runFactsPipeline('I like lantern colors best', { engine, sourceId: 'default', sessionId: 's-old', source: 'mcp:extract_facts', mode: 'inline', remote: false, visibility: 'world', validFrom: new Date(OLD) }));
    } finally { __setChatTransportForTests(null); resetGateway(); }
  }, 60_000);

  test('a copy to another engine keeps each fact\'s own date', async () => {
    await target.executeRaw(`INSERT INTO sources(id,name) SELECT id,name FROM jsonb_to_recordset($1::text::jsonb) AS s(id text,name text) ON CONFLICT DO NOTHING`,
      [JSON.stringify(await engine.executeRaw('SELECT id,name FROM sources'))]);
    const dates = (e: BrainEngine) => e.executeRaw(`SELECT id::int AS id, date_trunc('milliseconds', created_at)::text AS at FROM facts ORDER BY id`);
    const before = await dates(engine);
    expect(before.length).toBeGreaterThan(4);
    expect((await copyMigrationFacts(engine, target)).failed).toEqual([]);
    expect(await dates(target)).toEqual(before);
  }, 60_000);
});

test('a restored archive keeps each fact\'s own date, and the next save gets today\'s', async () => {
  await withFileBeliefBrain('fact-date', async fb => {
    const claims = async (b: { engine: BrainEngine }) => b.engine.executeRaw<{ fact: string; at: string; old: boolean }>(
      `SELECT fact, created_at::text AS at, created_at < now() - interval '1 day' AS old FROM facts ORDER BY id`);
    const kept = await fb.open(async b => { await b.put(PAGE, page('I like pepper colors best')); return claims(b); });
    expect(kept).toHaveLength(1);
    const archive = join(fb.home, 'dates.gbrain-backup');
    await createPgliteBackup({ root: fb.home, output: archive });
    const into = join(fb.home, 'restored');
    await restorePgliteBackup({ archive, into });
    const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), 'fact-date', join(into, 'content'));
    try {
      expect(await claims(brain)).toEqual(kept);
      const { id } = await brain.engine.insertFact({ fact: 'I like saffron colors best', kind: 'preference', source: 'mcp:remember', valid_from: new Date(OLD) }, { source_id: 'fact-date' });
      expect(await brain.engine.executeRaw(`SELECT created_at > now() - interval '1 minute' AS now FROM facts WHERE id=$1`, [id])).toEqual([{ now: true }]);
    } finally { await close(); }
  });
}, 120_000);

test('no statement writes facts.created_at, except the copy of a whole brain', () => {
  const root = join(import.meta.dir, '..', 'src');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(1000);
  const inserts: string[] = [];
  const dated: string[] = [];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const m of text.matchAll(/INSERT INTO facts\s*\(([^)]*)\)/gi)) { inserts.push(file); if (/created_at|\$\{/.test(m[1])) dated.push(file); }
    for (const m of text.matchAll(/UPDATE facts\b(?:\s+(?:AS\s+)?[a-z]+)?\s+SET\b([\s\S]*?)\bWHERE\b/gi)) if (/\bcreated_at\s*=/.test(m[1])) dated.push(file);
  }
  expect(new Set(inserts)).toEqual(new Set(['commands/migrate-engine.ts', 'core/engine-sql/facts.ts', 'core/pglite-engine.ts', 'core/postgres-engine.ts']));
  expect(dated).toEqual(['commands/migrate-engine.ts']);
  expect(ownPreferenceSql('unmarked_before_marks')).toContain('facts.created_at <');
  expect(ownPreferenceSql('unmarked_before_marks')).not.toContain('valid_from');
});
