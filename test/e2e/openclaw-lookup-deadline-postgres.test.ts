/**
 * The OpenClaw plugin's per-turn name lookup shares four connections with its core memory fetch. The lookup's reads run
 * in a read-only transaction with JIT off that Postgres ends at the lookup's own limit, so a lookup the turn has given
 * up on frees its connection and core memory still arrives. Runs the shipped bundle against a real Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { ContextEngine } from '../../src/core/context-engine.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { default: openclawPlugin } = await import(join(import.meta.dir, '../../plugins/gbrain-context-engine/index.js'));
const databaseUrl = requirePostgresTestDatabase();
const LOOKUP_LIMIT_MS = 1500;
const CORE_TEXT = 'Core memory for the lookup deadline test.';
const PERSON = 'people/alice-lookupdeadline';
const PROMPT = 'What did Alice Lookupdeadline say yesterday';

let admin: PostgresEngine;
let proxy: Server;
let root: string;
let env: Record<string, string | undefined>;
/** What the plugin sent, one entry per connection. */
const sent: Array<{ text: string }> = [];
const sockets = new Set<Socket>();

beforeAll(async () => {
  admin = new PostgresEngine();
  await admin.connect({ database_url: databaseUrl });
  await admin.initSchema();
  await admin.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [[PERSON, 'core/lookup-deadline']]);
  await admin.putPage(PERSON, { type: 'person', title: 'Alice Lookupdeadline', compiled_truth: 'Alice is made up.' });
  await admin.putPage('core/lookup-deadline', { type: 'note', title: 'Core', compiled_truth: CORE_TEXT, frontmatter: { always_load: true } });
  await admin.setConfig('memory.core.enabled', 'true');

  const target = new URL(databaseUrl);
  proxy = createServer((client) => {
    const entry = { text: '' };
    sent.push(entry);
    const server = connect(Number(target.port || 5432), target.hostname);
    for (const s of [client, server]) { sockets.add(s); s.on('error', () => { client.destroy(); server.destroy(); }); s.on('close', () => { client.destroy(); server.destroy(); }); }
    client.on('data', (chunk) => { entry.text += chunk.toString('latin1'); });
    client.pipe(server);
    server.pipe(client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const through = new URL(databaseUrl);
  through.hostname = '127.0.0.1';
  through.port = String((proxy.address() as { port: number }).port);

  root = mkdtempSync(join(tmpdir(), 'gbrain-lookup-deadline-'));
  mkdirSync(join(root, '.gbrain'), { recursive: true });
  mkdirSync(join(root, 'workspace'));
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: through.toString() }));
  env = { GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_POOL_SIZE: undefined };
}, 120_000);

afterAll(async () => {
  for (const s of sockets) s.destroy();
  if (proxy) await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await admin?.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [[PERSON, 'core/lookup-deadline']]);
  await admin?.unsetConfig('memory.core.enabled');
  await admin?.disconnect();
  if (root) rmSync(root, { recursive: true, force: true });
});

/** One turn in each of `sessions` sessions at once, as OpenClaw runs them; returns each turn's prompt as JSON. */
async function turns(sessions: number): Promise<string[]> {
  return withEnv(env, async () => {
    let factory: ((ctx?: { workspaceDir?: string }) => ContextEngine) | undefined;
    const workspaceDir = join(root, 'workspace');
    openclawPlugin.register({
      registerContextEngine: (_id: string, fn: typeof factory) => { factory = fn; },
      registerTool() {}, logger: { warn() {} }, config: {}, pluginConfig: { workspaceDir },
    } as never);
    return Promise.all(Array.from({ length: sessions }, async (_, i) => JSON.stringify(await factory!({ workspaceDir }).assemble({
      sessionId: `s${i}`, sessionKey: `agent:main:s${i}`, messages: [{ role: 'user', content: PROMPT }], prompt: PROMPT, tokenBudget: 100_000,
    } as never))));
  });
}

describe('OpenClaw plugin: the name lookup and core memory share four connections', () => {
  test('every page and alias read of the lookup is read-only, without JIT, and ends at the lookup limit', async () => {
    const [prompt] = await turns(1);
    expect(prompt).toContain(PERSON);
    expect(prompt).toContain(CORE_TEXT);
    for (const statement of ['lower(p.title) = ANY', 'FROM page_aliases']) {
      const before = sent.flatMap(({ text }) => text.split(statement).slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join(statement)));
      expect(before.length, `the lookup sent: ${statement}`).toBeGreaterThan(0);
      for (const text of before) {
        const open = text.slice(Math.max(0, text.lastIndexOf('BEGIN')));
        const envelope = /^BEGIN READ ONLY; SET LOCAL jit = off; SET LOCAL statement_timeout = (\d+)/.exec(open);
        expect(envelope, `no bounded read-only transaction before: ${statement}`).not.toBeNull();
        expect(open).not.toContain('COMMIT');
        expect(Number(envelope![1])).toBeLessThanOrEqual(LOOKUP_LIMIT_MS);
      }
    }
  }, 30_000);

  test('core memory arrives in every session while the lookup is blocked, and no lookup stays behind', async () => {
    const waiting = () => admin.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%page_aliases%' AND pid <> pg_backend_pid()`,
    ).then(([row]) => row!.n);
    await admin.transaction(async (tx) => {
      await tx.executeRaw('LOCK TABLE page_aliases IN ACCESS EXCLUSIVE MODE');
      const prompts = await turns(8);
      expect(prompts.map((p) => p.includes(CORE_TEXT))).toEqual(Array(8).fill(true));
      const giveUpAt = Date.now() + 10_000;
      while (await waiting() > 0 && Date.now() < giveUpAt) await Bun.sleep(50);
      expect(await waiting()).toBe(0);
    });
  }, 60_000);
});
