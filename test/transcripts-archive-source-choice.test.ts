// A source kept out of default search (`gbrain sources add <id> --path <dir> --no-federated`) must stay out of it:
// the conversation archive must not copy the sessions worked inside its checkout into a source unqualified searches read.
// When the archive source itself is kept out of default search, nothing leaks and the session is archived as before.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { localFederatedSourceIds } from '../src/core/source-resolver.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveConversation } from '../src/core/transcripts/archive.ts';
import { staticReader } from './helpers/transcript-archive.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine | PostgresEngine;
const home = mkdtempSync(join(tmpdir(), 'archive-isolated-'));
const newsDesk = join(home, 'news-desk');
const wiki = join(home, 'wiki');
beforeAll(() => { mkdirSync(join(newsDesk, 'drafts'), { recursive: true }); mkdirSync(wiki, { recursive: true }); });
afterAll(() => rmSync(home, { recursive: true, force: true }));
const session = (key: string, cwd: string, text: string): ArchiveConversation => ({ harness: 'claude-code', conversationKey: key,
  session: { meta: { harness: 'claude-code', sessionId: key, cwd, startedAt: '2026-11-10T08:00:00.000Z' },
    messages: [{ role: 'user', timestamp: '2026-11-10T08:00:00.000Z', text }, { role: 'assistant', timestamp: '2026-11-10T08:01:00.000Z', text: 'Noted.' }] } });
const archive = (convs: ArchiveConversation[]) => withEnv({ GBRAIN_HOME: home }, () =>
  runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', convs)], now: new Date('2026-11-10T12:00:00Z') }));
async function unqualifiedSearch(q: string): Promise<string[]> {
  const fed = await localFederatedSourceIds(engine, 'default', 'seed_default');
  const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default', localFederatedSourceIds: fed } as OperationContext;
  const res = await operationsByName['search']!.handler(ctx, { query: q }) as unknown;
  const rows = (Array.isArray(res) ? res : ((res as Record<string, unknown>).results ?? [])) as Array<Record<string, unknown>>;
  return rows.map(r => `${r.source_id}:${r.slug}`);
}

describe.each(testBackends())('%s', backend => {
let close: () => Promise<void>;
beforeAll(async () => {
  if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
  else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
}, 120_000);
afterAll(() => close());
beforeEach(async () => {
  if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
  else await engine.executeRaw("DELETE FROM pages; DELETE FROM sources WHERE id <> 'default'; DELETE FROM config WHERE key LIKE 'transcripts.archive.%'");
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('news-desk', 'news-desk', $1, '{"federated":false}'::jsonb), ('wiki', 'wiki', $2, '{"federated":true}'::jsonb)`, [newsDesk, wiki]);
}, 60_000);

test('a session worked in an isolated source\'s checkout does not answer unqualified searches through the archive', async () => {
  await archive([session('session-news-example', join(newsDesk, 'drafts'), 'ISOCANARYONE embargoed story about acme-example, draft two.')]);
  expect(await unqualifiedSearch('ISOCANARYONE')).toEqual([]);
}, 60_000);

test('control: a session in a federated source\'s checkout is archived and found', async () => {
  await archive([session('session-wiki-example', wiki, 'ISOCANARYTWO wiki outline for acme-example.')]);
  const hits = await unqualifiedSearch('ISOCANARYTWO');
  expect(hits.length).toBe(1);
  expect(hits[0]!.startsWith('conversations:conversations/claude-code/2026-11-10/')).toBe(true);
}, 60_000);

test('the checkout of a source that is archived stays kept out', async () => {
  await engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() WHERE id = 'news-desk'");
  await archive([session('session-news-archived', newsDesk, 'ISOCANARYFIVE embargoed story about acme-example.')]);
  expect(await unqualifiedSearch('ISOCANARYFIVE')).toEqual([]);
}, 60_000);

test('a page an earlier run wrote before the source was isolated is named, not deleted', async () => {
  const conv = session('session-news-before', newsDesk, 'ISOCANARYSIX story about acme-example.');
  await engine.executeRaw(`UPDATE sources SET config = '{"federated":true}'::jsonb WHERE id = 'news-desk'`);
  const [slug] = (await archive([conv])).days.map(d => d.slug!);
  await engine.executeRaw(`UPDATE sources SET config = '{"federated":false}'::jsonb WHERE id = 'news-desk'`);
  const again = await archive([conv]);
  expect(again.days).toMatchObject([{ status: 'kept', code: 'archive_source_not_searched', slug }]);
  expect(again.info.join('\n')).toContain('searchable until you delete them: ' + slug);
}, 60_000);

test('days that hold only kept-out sessions do not use up the backfill cap', async () => {
  await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
  const on = (day: string, conv: ArchiveConversation): ArchiveConversation => ({ ...conv, session: { ...conv.session,
    messages: conv.session.messages.map(m => ({ ...m, timestamp: m.timestamp.replace('2026-11-10', day) })) } });
  const convs = [on('2026-11-05', session('session-news-late', newsDesk, 'Embargoed.')), on('2026-11-04', session('session-news-early', newsDesk, 'Embargoed.')),
    on('2026-11-03', session('session-wiki-old', wiki, 'WIKICANARYSEVEN notes about acme-example.'))];
  const result = await withEnv({ GBRAIN_HOME: home }, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-11-01', to: '2026-11-07', readers: [staticReader('claude-code', convs)], now: new Date('2026-11-10T12:00:00Z') }));
  expect(result).toMatchObject({ written: 1, deferred_days: [] });
}, 60_000);

test('a private source, a folder deleted since, a longer link to an outer folder and a Gateway copy change nothing', async () => {
  const outer = join(home, 'm'), inner = join(outer, 'secret'), link = join(home, 'a-much-longer-name-for-the-same-folder');
  mkdirSync(join(inner, 'gone'), { recursive: true }); mkdirSync(join(outer, 'open'), { recursive: true });
  if (!existsSync(link)) symlinkSync(outer, link);
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('mono', 'mono', $1, '{"federated":true}'::jsonb), ('secret', 'secret', $2, '{"private_to":"owner"}'::jsonb)`, [link, inner]);
  const deleted = session('session-gone', join(link, 'secret', 'gone'), 'ISOCANARYEIGHT embargoed.');
  rmSync(join(inner, 'gone'), { recursive: true });
  await archive([session('session-linked', join(link, 'secret'), 'ISOCANARYEIGHT embargoed.'), deleted, session('session-open', join(outer, 'open'), 'ISOCANARYNINE open notes.')]);
  expect(await unqualifiedSearch('ISOCANARYEIGHT')).toEqual([]);
  expect((await unqualifiedSearch('ISOCANARYNINE')).length).toBe(1);

  const file = session('session-gateway', newsDesk, 'ISOCANARYTEN embargoed.');
  file.harness = 'openclaw'; file.session.meta.harness = 'openclaw';
  const { cwd: _cwd, ...meta } = file.session.meta;
  const gateway = { ...staticReader('openclaw', [{ ...file, session: { ...file.session, meta }, via: 'gateway' as const }]), name: 'openclaw-gateway' };
  const files = staticReader('openclaw', [{ ...file, via: 'file' as const }]);
  const result = await withEnv({ GBRAIN_HOME: home }, () => runTranscriptArchive(engine, { mode: 'run', readers: [gateway, files], now: new Date('2026-11-10T12:00:00Z') }));
  expect(result.days).toMatchObject([{ status: 'kept', code: 'archive_source_not_searched' }]);
}, 60_000);

test('control: the isolated source\'s own pages stay out of unqualified search', async () => {
  await importFromContent(engine, 'notes/embargo', '---\ntype: note\ntitle: Embargo\n---\nISOCANARYTHREE embargoed story.\n', { sourceId: 'news-desk', noEmbed: true });
  expect(await unqualifiedSearch('ISOCANARYTHREE')).toEqual([]);
}, 60_000);

test('control: with the archive source kept out of default search, the session is archived there and stays out of unqualified search', async () => {
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('conversations', 'Conversation archive', '{"federated":false}'::jsonb)`);
  await archive([session('session-news-kept', join(newsDesk, 'drafts'), 'ISOCANARYFOUR embargoed story about acme-example, draft four.')]);
  expect(await unqualifiedSearch('ISOCANARYFOUR')).toEqual([]);
  const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE source_id = 'conversations' AND slug LIKE 'conversations/claude-code/2026-11-10/%' AND deleted_at IS NULL");
  expect(row!.n).toBe(1);
}, 60_000);
});
