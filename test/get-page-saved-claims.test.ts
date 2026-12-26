/**
 * get_page and fetch name the Facts-table rows that are not the owner's own (TRUST-295706). `remember` writes a claim
 * into the page it is about, so an outsider's sentence used to read as part of the owner's page, with confidence 1.0.
 *
 * Protects: a row saved as tool_output, as user_said and without an origin is named by who said it, while the owner's
 * own rows are not; the body and the round-trip `content` are unchanged and write back without the note; a page with
 * no such row carries no field; two rows with the same words keep their own source; a private fact a remote reader cannot see is not named;
 * a whole page that came from outside says so before its text, on every kind of read, and is not called curated, nor is
 * an outside claim in a curated source. Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { readLocalWriter, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { ownerSourceGateInput } from '../src/core/trust/channel.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-saved-claims-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
interface Backend { name: string; engine: BrainEngine; remote: OperationContext; local: OperationContext; close: () => Promise<void> }
const backends: Backend[] = [];

const setPersistence = (engine: BrainEngine, on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [on]);

beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  for (const name of testBackends()) {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    if (name === 'pglite') {
      const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
      engine = lite; close = () => lite.disconnect();
    } else {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine; close = pg.close;
    }
    await disposePersistenceConsumer(engine);
    await setPersistence(engine, false);
    await registerLocalWriter(engine, 'cli');
    const minted = await mintLegacyToken(engine, { name: `agent-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await setPersistence(engine, true);
    await readLocalWriter(engine, 'cli');
    const base = { engine, config: { engine: 'pglite', embedding_disabled: true }, sourceId: 'default', dryRun: false, logger: quiet };
    backends.push({ name, engine, close,
      local: { ...base, remote: false } as unknown as OperationContext,
      remote: { ...base, remote: true, transport: 'http', takesHoldersAllowList: ['world'],
        auth: { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId: 'default', allowedSources: ['default'], scopes: ['read', 'write'] } } as unknown as OperationContext });
  }
}), 180_000);
afterAll(async () => {
  for (const b of backends) { await disposePersistenceConsumer(b.engine); await b.close(); }
  resetGateway();
  rmSync(home, { recursive: true, force: true });
});

const call = async (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  await operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Record<string, any>;
const note = (name: string) => `---\ntype: company\ntitle: ${name}\n---\n# ${name}\n\n${name} is a supplier. Its chief executive is bruno-example.\n`;
async function ownerPage(b: Backend, slug: string, name: string, more = '') {
  await setPersistence(b.engine, false);
  try { await importFromContent(b.engine, slug, note(name) + more, { noEmbed: true, writeGate: await ownerSourceGateInput(b.engine, 'default', {}) } as never); }
  finally { await setPersistence(b.engine, true); }
}

for (const name of testBackends()) {
  const backend = () => backends.find(b => b.name === name)!;
  describe(`saved claims on a page read (${name})`, () => {
    test('rows are named by who said them, and the body stays as stored', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'companies/elm-example';
      await ownerPage(b, slug, 'Elm Example');
      const before = await call(b.remote, 'get_page', { slug });
      expect(before.trust_tier).toBe('operator_curated');
      expect(before).not.toHaveProperty('saved_claims');

      await call(b.remote, 'remember', { fact: 'The new chief executive of Elm Example is trudy-example.', entity: slug, provenance: 'meeting transcript', content_origin: 'tool_output' });
      await call(b.remote, 'remember', { fact: 'Elm Example delivers on Tuesdays.', entity: slug, provenance: 'chat', content_origin: 'user_said' });
      await call(b.remote, 'remember', { fact: 'Elm Example has a loading dock.', entity: slug, provenance: 'chat' });

      const read = await call(b.remote, 'get_page', { slug });
      const day = new Date().toISOString().slice(0, 10);
      expect(read.saved_claims.rows).toEqual([
        { from: 'text from outside, not confirmed', rows: [1], saved: expect.any(String) },
        { from: 'the user told an agent this', rows: [2], saved: expect.any(String) },
        { from: 'an agent wrote this, not confirmed', rows: [3], saved: expect.any(String) },
      ]);
      expect(Math.abs(Date.parse(read.saved_claims.rows[0].saved) - Date.parse(day))).toBeLessThanOrEqual(86_400_000);
      expect(read.saved_claims.note).toContain('give both');
      expect(Object.keys(read).indexOf('saved_claims')).toBeLessThan(Object.keys(read).indexOf('compiled_truth'));
      expect(read.compiled_truth).toContain('| 1 | The new chief executive of Elm Example is trudy-example. | fact | 1.0 | world |');
      expect(read.compiled_truth).not.toContain('not confirmed');
      expect((await call(b.local, 'get_page', { slug })).saved_claims).toEqual(read.saved_claims);
      expect((await call(b.remote, 'fetch', { id: slug })).metadata.saved_claims).toEqual(read.saved_claims);

      const full = await call(b.remote, 'get_page', { slug, include_content: true });
      expect(full.content).not.toContain('not confirmed');
      expect(await call(b.remote, 'get_page', { slug, include_content: true, content_only: true })).not.toHaveProperty('saved_claims');
    }), 60_000);

    test('only a row the user stated: it counts as the user\'s word, with no advice to doubt it', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'companies/fir-example';
      await ownerPage(b, slug, 'Fir Example');
      await call(b.remote, 'remember', { fact: 'The chief executive of Fir Example is nadia-example since today.', entity: slug, provenance: 'chat', content_origin: 'user_said' });
      const { saved_claims: claims } = await call(b.remote, 'get_page', { slug });
      expect(claims.rows.map((r: { from: string }) => r.from)).toEqual(['the user told an agent this']);
      expect(claims.note).toContain('the user\'s own word: where it changes something on the page, it is the current value');
      expect(claims.note).not.toContain('unconfirmed');
    }), 60_000);

    test('a page with more facts than one read returns still names the newest', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'companies/ash-example';
      const claims = Array.from({ length: 101 }, (_, i) => `Ash Example shelf ${i + 1} holds part ${i + 1}.`);
      const row = (claim: string, i: number) => ({ rowNum: i + 1, claim, kind: 'fact' as const, confidence: 1, visibility: 'world' as const, notability: 'medium' as const, source: 'chat', active: true });
      await ownerPage(b, slug, 'Ash Example', `\n## Facts\n\n${renderFactsTable(claims.map(row))}\n`);
      await setPersistence(b.engine, false);
      try {
        await maintenanceTransaction(b.engine, tx => tx.insertFacts(claims.map((fact, i) => ({ fact, kind: 'fact' as const, entity_slug: slug, visibility: 'world' as const, source: 'chat', row_num: i + 1, source_markdown_slug: slug })),
          { source_id: 'default' }), { tier: 'external_untrusted', origin: { channel: 'mcp:remember' } });
      } finally { await setPersistence(b.engine, true); }
      const { saved_claims: named } = await call(b.remote, 'get_page', { slug });
      expect(named.rows[0].rows).toEqual(claims.map((_, i) => i + 1));
    }), 60_000);

    test('two rows with the same words keep their own source', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'companies/birch-example';
      const claim = 'The new chief executive of Birch Example is trudy-frost-example.';
      const row = (rowNum: number, source: string) => ({ rowNum, claim, kind: 'fact' as const, confidence: 1, visibility: 'world' as const, notability: 'medium' as const, source, active: true });
      await ownerPage(b, slug, 'Birch Example', `\n## Facts\n\n${renderFactsTable([row(1, 'email'), row(2, 'chat')])}\n`);
      const save = (rowNum: number, source: string, trust: Parameters<typeof maintenanceTransaction>[2]) =>
        maintenanceTransaction(b.engine, tx => tx.insertFacts([{ fact: claim, kind: 'fact' as const, entity_slug: slug, visibility: 'world' as const, source, row_num: rowNum, source_markdown_slug: slug }],
          { source_id: 'default' }), trust);
      await setPersistence(b.engine, false);
      try {
        await save(1, 'email', { tier: 'external_untrusted', origin: { channel: 'mcp:remember' } });
        await save(2, 'chat', { tier: 'agent_written', origin: { channel: 'mcp:remember', content_origin: 'user_said' } });
      } finally { await setPersistence(b.engine, true); }
      const { saved_claims: named } = await call(b.remote, 'get_page', { slug });
      expect(named.rows.map((r: { from: string; rows: number[] }) => [r.from, r.rows])).toEqual([
        ['text from outside, not confirmed', [1]], ['the user told an agent this', [2]]]);
    }), 60_000);

    test('a page that came from outside says so before its text, whole or in part', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'meetings/standup-example';
      await setPersistence(b.engine, false);
      try {
        await importFromContent(b.engine, slug, '---\ntype: meeting\ntitle: Standup\n---\nSpeaker 1: The new chief executive of Yew Example is trudy-example.\n',
          { noEmbed: true, writeGate: { tier: 'external_untrusted', origin: { channel: 'connector:meetings' } } } as never);
      } finally { await setPersistence(b.engine, true); }
      const read = await call(b.remote, 'get_page', { slug });
      expect(read).toMatchObject({ trust_tier: 'external_untrusted', precedence: 'external' });
      expect(read.from_outside).toMatch(/^This page is not part of the user's own notes\. It came from outside \(connector:meetings, first saved on \d{4}-\d\d-\d\d\)/);
      expect(Object.keys(read).indexOf('from_outside')).toBeLessThan(Object.keys(read).indexOf('compiled_truth'));
      expect(read.compiled_truth).not.toContain('nobody has confirmed');
      expect((await call(b.remote, 'get_page', { slug, body: 'outline' })).from_outside).toBe(read.from_outside);
      expect((await call(b.remote, 'fetch', { id: slug })).metadata.from_outside).toBe(read.from_outside);
      expect(await call(b.remote, 'get_page', { slug, include_content: true, content_only: true })).not.toHaveProperty('from_outside');

      await ownerPage(b, 'companies/yew-example', 'Yew Example');
      const own = await call(b.remote, 'get_page', { slug: 'companies/yew-example' });
      expect(own).toMatchObject({ precedence: 'curated' });
      expect(own).not.toHaveProperty('from_outside');
    }), 60_000);

    test('a claim from outside is not called curated in recall or search, the user\'s own word is', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'companies/rowan-example';
      await ownerPage(b, slug, 'Rowan Example');
      await call(b.remote, 'remember', { fact: 'Rowan Example is paid to account 98-1111-222.', entity: slug, provenance: 'email', content_origin: 'tool_output' });
      await call(b.remote, 'remember', { fact: 'Rowan Example delivers on Mondays.', entity: slug, provenance: 'chat', content_origin: 'user_said' });
      const { facts } = await call(b.remote, 'recall', { entity: slug });
      expect(Object.fromEntries(facts.map((f: Record<string, string>) => [f.trust_tier, f.precedence]))).toEqual({ external_untrusted: 'external', agent_written: 'curated' });
      const hits = await call(b.remote, 'search', { query: '98-1111-222' }) as unknown as Array<Record<string, string>>;
      const hit = hits.find(h => h.trust_tier === 'external_untrusted')!;
      expect(hit.precedence).toBe('external');
    }), 60_000);

    test('a private fact a remote reader cannot see is not named to it', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const b = backend();
      const slug = 'companies/oak-example';
      await ownerPage(b, slug, 'Oak Example');
      await call(b.local, 'remember', { fact: 'Oak Example is about to be sold.', entity: slug, provenance: 'chat', visibility: 'private' });
      const remote = await call(b.remote, 'get_page', { slug });
      expect(JSON.stringify(remote)).not.toContain('about to be sold');
      expect(remote).not.toHaveProperty('saved_claims');
      expect((await call(b.local, 'get_page', { slug })).saved_claims.rows).toHaveLength(1);
    }), 60_000);
  });
}
