/**
 * #13182 end to end: a Telegram bot token pasted into a Hermes chat.
 *
 * 1. `gbrain transcripts ingest` of a Hermes state.db leaves the token in no
 *    table, and search, get_page and recall (agent and local callers) return
 *    `<REDACTED:telegram_bot_token>`.
 * 2. A page stored before the rule, with the token in its body, chunks, search
 *    vectors, a page version, a fact and raw data, is listed by
 *    `gbrain transcripts audit-secrets` without the value.
 * 3. `gbrain repair secret-spans` clears every one of those copies, warns about
 *    the ones it does not rewrite, and the next audit and preview are clean.
 *
 * Runs on PGLite, and on Postgres when DATABASE_URL is set. The token is
 * synthetic and assembled at runtime.
 */
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { auditTranscriptSecrets } from '../src/core/transcripts/secret-audit.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildHermesFixture } from './fixtures/transcripts/hermes-fixture-builder.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { FAKE_TELEGRAM_TOKEN as TOKEN, TELEGRAM_RULE, telegramBody, telegramToken } from './helpers/telegram-tokens.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MARKER = `<REDACTED:${TELEGRAM_RULE}>`;
const API = ['https:', '', 'api.telegram.org', ''].join('/');
const ENTITY = 'projects/acme-example-bot';
const OLD_SLUG = 'conversations/sessions/2026-01-02-hermes-aaaaaaaaaaaa';
const OLD_BODY = ['**alice-example:** the bot token is', TOKEN, '', `**assistant:** calling ${API}bot${TOKEN}/getMe`, '', 'Nothing else changes at 2026-01-02T10:11:12Z.'].join('\n');
const OLD_REDACTED = OLD_BODY.replaceAll(TOKEN, MARKER);
const logger = { info() {}, warn() {}, error() {} };

const home = mkdtempSync(join(tmpdir(), 'gbrain-telegram-13182-'));
const engines: Array<{ name: string; engine: BrainEngine; close(): Promise<void> }> = [];

beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
  const backends = testBackends();
  if (backends.includes('pglite')) {
    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    engines.push({ name: 'pglite', engine: lite, close: () => lite.disconnect() });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push({ name: 'postgres', engine: pg.engine, close: pg.close });
  }
}), 120_000);
afterAll(async () => {
  for (const { close } of engines) await close();
  rmSync(home, { recursive: true, force: true });
});

function hermesStore(): string {
  const path = buildHermesFixture(mkdtempSync(join(home, 'hermes-')));
  const db = new Database(path);
  try {
    db.run('INSERT INTO sessions (id, source, started_at, title) VALUES (?, ?, ?, ?)', ['hermes-telegram-13182', 'telegram', 1786176000, 'bot setup']);
    const say = (role: string, content: string, at: number) => db.run('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)', ['hermes-telegram-13182', role, content, at]);
    say('user', `Connect the acme-example bot, the token is ${TOKEN}`, 1786176005);
    say('assistant', `Checked ${API}bot${TOKEN}/getMe and wrote {"botToken":"${TOKEN}"}.`, 1786176010);
  } finally {
    db.close();
  }
  return path;
}

/** Tables whose rows still hold the token, whole or as the lowercase lexeme a search vector keeps. */
async function tablesHolding(engine: BrainEngine): Promise<string[]> {
  const tables = await engine.executeRaw<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1`);
  expect(tables.length).toBeGreaterThan(50);
  const holding: string[] = [];
  for (const { name } of tables) {
    const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM "${name}" t WHERE position($1 IN lower(t::text)) > 0`, [TOKEN.split(':')[1]!.toLowerCase()]);
    if (row!.n) holding.push(name);
  }
  return holding;
}

/** What agents and the local CLI get back from search, get_page and recall for this page and entity. */
async function readBack(engine: BrainEngine, slug: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const remote of [true, false]) {
    for (const [op, params] of [['search', { query: 'acme-example bot token' }], ['search', { query: TOKEN.split(':')[1]! }], ['get_page', { slug }], ['recall', { entity: ENTITY }]] as const) {
      out[`${op} ${JSON.stringify(params).length} remote=${remote}`] = JSON.stringify(await dispatchToolCall(engine, op, { ...params }, { remote, sourceId: 'default' }));
    }
  }
  return out;
}

function expectNoToken(name: string, reads: Record<string, string>): void {
  for (const [read, text] of Object.entries(reads)) expect({ name, read, leaked: text.includes(TOKEN.split(':')[1]!), error: text.includes('"isError":true') }).toEqual({ name, read, leaked: false, error: false });
}

async function repair(engine: BrainEngine, slug: string, rules?: string[]): Promise<void> {
  const scope = await resolveRepairScope(engine, 'default');
  const run = async (apply: boolean, expectHash?: string) => (await repairRunner(engine, { apply, logger }))
    .run('secret-spans', scope, { explicit: true, sourceFlag: 'default', slugs: [slug], ...(rules ? { rules } : {}), ...(expectHash ? { expect: expectHash } : {}) });
  await run(true, (await run(false)).preview_hash);
}

describe('#13182 a Telegram bot token pasted into a Hermes chat', () => {
  test('transcripts ingest: no table stores the token, and search and get_page return the marker', () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const result = await runTranscriptsIngest(engine, { paths: [hermesStore()], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt' });
      expect({ name, imported: result.pages.imported, redactions: result.redactions }).toEqual({ name, imported: 3, redactions: 3 });
      const stored = await engine.executeRaw<{ slug: string; compiled_truth: string }>(`SELECT slug,compiled_truth FROM pages WHERE compiled_truth LIKE '%acme-example bot%'`);
      expect(stored.length, name).toBe(1);
      expect(stored[0]!.compiled_truth).toContain(`the token is ${MARKER}`);
      expect(stored[0]!.compiled_truth).toContain(`${API}bot${MARKER}/getMe and wrote {"botToken":"${MARKER}"}.`);
      expect(await tablesHolding(engine), name).toEqual([]);
      const reads = await readBack(engine, stored[0]!.slug);
      expectNoToken(name, reads);
      for (const read of Object.keys(reads).filter((key) => key.startsWith('get_page'))) expect(reads[read]).toContain(MARKER);
      expect(Object.entries(reads).some(([read, text]) => read.startsWith('search') && text.includes(stored[0]!.slug)), name).toBe(true);
    }
  }), 120_000);

  test('a page imported before the rule: the audit lists it, the repair clears every live copy and says what stays', () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      await importFromContent(engine, OLD_SLUG, `---\ntype: conversation\ntitle: bot setup\ntranscript_import:\n  harness: hermes\n  session_id: old-13182\n---\n\n${OLD_BODY}\n`, { noEmbed: true, sourceId: 'default' });
      await engine.createVersion(OLD_SLUG, { sourceId: 'default' });
      await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,source_markdown_slug,fact,context,source,kind,visibility) VALUES ('default',$1,$2,$3,$4,'test','fact','world')`,
        [ENTITY, OLD_SLUG, `The bot token is ${TOKEN}`, `pasted as ${API}bot${TOKEN}/getMe`]);
      await engine.executeRaw(`INSERT INTO raw_data(page_id,source,data) SELECT id,'transcript:hermes',$2::text::jsonb FROM pages WHERE source_id='default' AND slug=$1`,
        [OLD_SLUG, JSON.stringify({ botToken: TOKEN })]);
      expect(await tablesHolding(engine), name).toEqual(expect.arrayContaining(['content_chunks', 'facts', 'page_versions', 'pages', 'raw_data']));
      // get_page and a local recall return stored text as written, for every credential kind; search and agent recall redact.
      const unrepaired = Object.fromEntries(Object.entries(await readBack(engine, OLD_SLUG)).filter(([read]) => read.startsWith('search') || (read.startsWith('recall') && read.endsWith('remote=true'))));
      expectNoToken(name, unrepaired);
      expect(Object.entries(unrepaired).find(([read]) => read.startsWith('recall'))![1], name).toContain(`The bot token is ${MARKER}`);

      const audit = await auditTranscriptSecrets(engine);
      expect(audit.pages.map((page) => [page.slug, page.hits]), name).toEqual([[OLD_SLUG, { [TELEGRAM_RULE]: 2 }]]);
      expect(JSON.stringify(audit)).not.toContain(TOKEN);

      const scope = await resolveRepairScope(engine, 'default');
      const run = (apply: boolean, expectHash?: string) => repairRunner(engine, { apply, logger })
        .then((runner) => runner.run('secret-spans', scope, { explicit: true, sourceFlag: 'default', slugs: [OLD_SLUG], ...(expectHash ? { expect: expectHash } : {}) }));
      const preview = await run(false);
      expect(preview.listing!.map((entry) => [entry.class, entry.item.split(' ')[0]]), name).toEqual([['redact', `default:${OLD_SLUG}`]]);
      const applied = await run(true, preview.preview_hash);
      for (const result of [preview, applied]) {
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        expect(result.warnings!.join('\n')).toContain('Replace each real credential where it was issued');
        expect(result.warnings!.join('\n')).toContain('Git history, database backups and exports');
      }

      expect(await tablesHolding(engine), name).toEqual([]);
      const page = (await engine.getPage(OLD_SLUG, { sourceId: 'default' }))!;
      expect(page.compiled_truth.trim().replace(/:ss_[0-9a-f]{12}>/g, '>'), name).toBe(OLD_REDACTED);
      expectNoToken(name, await readBack(engine, OLD_SLUG));
      const again = await run(false);
      expect(again.residuals, name).toMatchObject({ pages_to_redact: 0, clean: 1 });
      expect(again.warnings, name).toBeUndefined();
      expect((await auditTranscriptSecrets(engine)).pages, name).toEqual([]);
    }
  }), 120_000);

  for (const rules of [undefined, ['high_entropy_assignment', TELEGRAM_RULE], ['high_entropy_assignment']]) test(`text beside a claimed token is not rewritten here or in retained versions (rules: ${rules?.join() ?? 'default'})`, () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const token = telegramToken('9876543210', telegramBody());
      const tokenRule = !rules || rules.includes(TELEGRAM_RULE);
      const slug = `notes/bot-header-13182-${rules?.length ?? 0}`;
      const page = (body: string) => importFromContent(engine, slug, `---\ntype: note\ntitle: bot header\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
      const file = '/photos/file_1234567890abcdef.jpg', other = '/album/report_2a91d507ced3b1ff.avif', acronym = '/getHTTPResponse2027', item = '/items/3f2b8c1e-9a4d-4e21-8b7c-5d6e7f8a9b0c';
      const older = `Read https://docs.example/setup and/or /api/v1/users/profile, /sendMessage, ${file}, ${other}, ${acronym}, ${item}, /GetUserProfile2026, :error_invalid_token_401 or .example.com/v1/health before 2026/12/22.`;
      const header = [`Authorization: Bearer ${token}/`, `https://${token}@api.example/v1`, `TOKEN=${token}/`, `Bearer ${token}/api/v1/users/profile`, `Bearer ${token}:error_invalid_token_401`,
        `Bearer ${token}.example.com/v1/health`, `TOKEN=${token}/sendMessage`, `TOKEN="${token}/sendMessage"`,
        `Authorization: Bearer ${token}${file}`, `${API}file/bot${token}${file}`, `Bearer ${token}${item}`, `TOKEN=${token}/GetUserProfile2026`,
        `${API}file/bot${token}${other}`, `Bearer ${token}${acronym}`, `next=https%3A%2F%2Fapi.example%2Fbot${token}%2FgetHTTPResponse2027`].join('\n\n');
      await page(older);
      await engine.createVersion(slug, { sourceId: 'default' });
      await page(`${header}\n\n${older}`);
      await engine.createVersion(slug, { sourceId: 'default' });
      const versions = async () => (await engine.executeRaw<{ body: string }>(
        `SELECT compiled_truth AS body FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id='default' AND slug=$1) ORDER BY id`, [slug])).map((row) => row.body.trim());
      const before = await versions();
      expect(before.filter((body) => body === older).length, name).toBeGreaterThan(0);
      await repair(engine, slug, rules);
      const expected = (body: string) => tokenRule ? body.replaceAll(token, MARKER) : body;
      const plain = (body: string) => body.replace(/:ss_[0-9a-f]{12}>/g, '>');
      expect((await versions()).map(plain), name).toEqual(before.map(expected));
      expect(plain((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth.trim()), name).toBe(expected(`${header}\n\n${older}`));
      if (!tokenRule) continue;
      await repair(engine, slug, ['bearer', 'high_entropy_assignment', 'labeled_credential', TELEGRAM_RULE]);
      expect((await versions()).map(plain), name).toEqual(before.map(expected));
      expect(plain((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth.trim()), name).toBe(expected(`${header}\n\n${older}`));
    }
  }), 120_000);

  test('repairing twice and restoring every entry gives back the page byte for byte', () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const [a, b, c] = [1, 2, 3].map(() => telegramToken('9876543210', telegramBody())) as [string, string, string];
      const github = ['ghp', 'q7Rk2mZx9Lp4Vt8Nw3Bc6Hd1Jf5Gs0AyUe2T'].join('_').slice(0, 40);
      const pass = ['Super', 'Secret', '99!'].join('');
      const glued = ['xy95q7ab', 'CXLMNi12t7QR'].join('');
      const slug = 'conversations/sessions/2026-01-03-round-trip-13182';
      const body = [
        `db ${['postgres:', '', `admin:${pass}@db1.example.com`, 'prod2'].join('/')}`,
        `web ${['https:', '', `user:${pass}@api.example`, 'v1'].join('/')} and ${['https:', '', `user:${a}@api.example`, 'v1'].join('/')}`,
        `login: ${['https:', '', `${b}@example.com`].join('/')}`,
        `credentials: ${github},${a}`,
        `login: ${a}${'|'}${github}`,
        `TOKEN="${c}${'!'}${glued}"`,
        `Bearer ${a}/api/v1/users/profile`,
        `${API}bot${b}/getFile?file_id=BQACAgIAAxkBAAIBZ2a3b4c5`,
        'Nothing else changes: /api/v1/users/profile, db1.example.com/prod2 and 2026-01-03T10:11:12Z.',
      ].join('\n\n');
      await importFromContent(engine, slug, `---\ntype: conversation\ntitle: round trip\ntranscript_import: true\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
      await engine.createVersion(slug, { sourceId: 'default' });
      const read = async () => (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;
      const original = await read();
      expect((await auditTranscriptSecrets(engine)).pages.map((page) => page.slug), name).toContain(slug);
      await repair(engine, slug);
      const once = await read();
      for (const secret of [a, b, c, github, pass]) expect(once.includes(secret), name).toBe(false);
      const markers = once.match(/<REDACTED:[a-z_]+:ss_[0-9a-f]{12}>/g)!;
      await repair(engine, slug, ['high_entropy_assignment', 'labeled_credential', TELEGRAM_RULE, 'url_credentials', 'db_url_credentials', 'bearer', 'github_token']);
      const twice = await read();
      expect(twice, name).not.toContain(glued);
      expect(twice.match(/<REDACTED:[a-z_]+:ss_[0-9a-f]{12}>/g), name).toEqual(expect.arrayContaining(markers));
      expect(twice.replace(/<REDACTED:[a-z_]+:ss_[0-9a-f]{12}>/g, ''), name).not.toMatch(/REDACTED|ss_/);
      expect(twice, name).toContain('/getFile?file_id=BQACAgIAAxkBAAIBZ2a3b4c5');
      expect(twice, name).toContain('db1.example.com/prod2\n');
      expect((await auditTranscriptSecrets(engine)).pages.filter((page) => page.slug === slug), name).toEqual([]);
      for (const id of new Set(twice.match(/ss_[0-9a-f]{12}/g)!)) await applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test');
      expect(await read(), name).toBe(original);
      await engine.deletePage(slug, { sourceId: 'default' });
    }
  }), 120_000);
});
