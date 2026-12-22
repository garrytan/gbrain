/**
 * #13182 end to end: a Telegram bot token pasted into a Hermes chat.
 *
 * 1. `gbrain transcripts ingest` of a Hermes state.db stores
 *    `<REDACTED:telegram_bot_token>`, in the page, its raw data and its chunks.
 * 2. A conversation page imported before the rule is listed by
 *    `gbrain transcripts audit-secrets`, never with the value.
 * 3. `gbrain repair secret-spans` previews that page as `redact` (it reported
 *    `clean`), the apply removes the token, and the next preview is clean.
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
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { auditTranscriptSecrets } from '../src/core/transcripts/secret-audit.ts';
import { buildHermesFixture } from './fixtures/transcripts/hermes-fixture-builder.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { FAKE_TELEGRAM_TOKEN as TOKEN, TELEGRAM_RULE } from './helpers/telegram-tokens.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MARKER = `<REDACTED:${TELEGRAM_RULE}>`;
const API = ['https:', '', 'api.telegram.org', ''].join('/');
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

describe('#13182 a Telegram bot token pasted into a Hermes chat', () => {
  test('transcripts ingest stores the marker, never the token', () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const result = await runTranscriptsIngest(engine, { paths: [hermesStore()], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt' });
      expect({ name, imported: result.pages.imported, redactions: result.redactions }).toEqual({ name, imported: 3, redactions: 3 });
      const stored = await engine.executeRaw<{ slug: string; title: string; compiled_truth: string }>(
        `SELECT slug,title,compiled_truth FROM pages WHERE compiled_truth LIKE '%acme-example bot%'`);
      expect(stored.length, name).toBe(1);
      expect(stored[0]!.compiled_truth).toContain(`the token is ${MARKER}`);
      expect(stored[0]!.compiled_truth).toContain(`${API}bot${MARKER}/getMe and wrote {"botToken":"${MARKER}"}.`);
      for (const table of ['pages', 'raw_data', 'content_chunks', 'page_versions']) {
        const hits = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} t WHERE t::text LIKE '%' || $1 || '%'`, [TOKEN]);
        expect({ name, table, hits: hits[0]!.n }).toEqual({ name, table, hits: 0 });
      }
    }
  }), 120_000);

  test('a page imported before the rule: audit-secrets lists it, repair secret-spans redacts it', () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      await engine.putPage(OLD_SLUG, {
        type: 'conversation', title: 'bot setup', compiled_truth: OLD_BODY,
        frontmatter: { transcript_import: { harness: 'hermes', session_id: 'old-13182' } },
      });
      const audit = await auditTranscriptSecrets(engine);
      expect(audit.pages, name).toEqual([{ slug: OLD_SLUG, source_id: 'default', hits: { [TELEGRAM_RULE]: 2 }, lines: [2, 4] }]);
      expect(JSON.stringify(audit)).not.toContain(TOKEN);

      const scope = await resolveRepairScope(engine, 'default');
      const run = (apply: boolean, expectHash?: string) => repairRunner(engine, { apply, logger })
        .then((runner) => runner.run('secret-spans', scope, { explicit: true, sourceFlag: 'default', slugs: [OLD_SLUG], ...(expectHash ? { expect: expectHash } : {}) }));
      const preview = await run(false);
      expect(preview.listing!.map((entry) => [entry.class, entry.item.split(' ')[0]]), name).toEqual([['redact', `default:${OLD_SLUG}`]]);
      expect(JSON.stringify(preview)).not.toContain(TOKEN);
      await run(true, preview.preview_hash);

      const page = (await engine.getPage(OLD_SLUG, { sourceId: 'default' }))!;
      expect(page.compiled_truth.replace(/:ss_[0-9a-f]{12}>/g, '>'), name).toBe(OLD_REDACTED);
      expect((await run(false)).residuals, name).toMatchObject({ pages_to_redact: 0, clean: 1 });
      expect((await auditTranscriptSecrets(engine)).pages, name).toEqual([]);
    }
  }), 120_000);
});
