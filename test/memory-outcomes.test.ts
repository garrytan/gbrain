/**
 * memory_outcome: what an agent says about a memory gbrain pushed to it.
 *
 * 1. Protects: an answer is stored on its own delivery and nowhere else; no page, fact, link or ranking weight changes
 *    after any of the four; an unknown id, another client, another session, a private page, a deleted page and an
 *    unreadable source all get one identical refusal; statistics keep unknown apart from no_change and neither name
 *    nor count a page the caller cannot read; purging the page or removing its source removes the answer; the answer
 *    never reaches usage telemetry.
 * 2. Fails when: a refusal differs by reason, an owner or session check is skipped, a report touches another table, a
 *    remote caller's counts include a hidden page, or an outcome outlives its page.
 * 3. Existing coverage: volunteer-context.test.ts pins delivery logging and the opened-later join only.
 * 4. Real seams: the volunteer_context and memory_outcome operations through MCP dispatch, on PGLite and, with
 *    DATABASE_URL, Postgres (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { formatResult } from '../src/cli/main.ts';
import {
  DELIVERY_ID_RE, MEMORY_OUTCOMES, MEMORY_OUTCOMES_KEY, mintDeliveryId, outcomeLine,
} from '../src/core/context/memory-outcomes.ts';
import { awaitPendingVolunteerEventWrites } from '../src/core/context/volunteer-events.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { flushCounts, setTier, telemetryDir } from '../src/core/telemetry/client.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
const HIDDEN = 'people/charlie-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-memory-outcomes-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;

const auth = (clientId: string, over: Partial<AuthInfo> = {}): AuthInfo =>
  ({ token: 't', clientId, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], ...over }) as AuthInfo;
const http = (clientId: string, over: Partial<AuthInfo> = {}, sessionId?: string): DispatchOpts =>
  ({ remote: true, transport: 'http', sourceId: 'default', auth: auth(clientId, over), ...(sessionId ? { sessionId } : {}) });
const LOCAL: DispatchOpts = { remote: false, sourceId: 'default' };

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, opts: DispatchOpts = LOCAL) {
  const res = await dispatchToolCall(engine, name, params, opts);
  return { isError: res.isError === true, text: res.content[0]!.text as string, json: JSON.parse(res.content[0]!.text as string) };
}

async function deliver(engine: BrainEngine, names: string, opts: DispatchOpts = LOCAL, params: Record<string, unknown> = {}) {
  const res = await call(engine, 'volunteer_context', { window: `user: what do we know about ${names}?`, ...params }, opts);
  await awaitPendingVolunteerEventWrites(10_000);
  return res.json as { pages: Array<{ slug: string }>; report_outcome?: { id: string; line: string } };
}

const outcomes = async (engine: BrainEngine, id: string) =>
  (await engine.executeRaw<{ slug: string; outcome: string | null }>('SELECT slug, outcome FROM context_volunteer_events WHERE delivery_id = $1 ORDER BY slug', [id]))
    .map(r => `${r.slug}=${r.outcome}`);

async function seed(engine: BrainEngine) {
  for (const t of ['context_volunteer_events', 'retrieval_weights', 'facts', 'pages']) await engine.executeRaw(`DELETE FROM ${t}`);
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other', 'other') ON CONFLICT DO NOTHING`);
  await engine.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice is an early founder.', timeline: '' });
  await engine.putPage(ACME, { type: 'company', title: 'Acme Example', compiled_truth: 'Acme makes widgets.', timeline: '' });
  await engine.putPage(HIDDEN, { type: 'person', title: 'Charlie Example', compiled_truth: 'Charlie is an investor.', timeline: '' });
}

const both = (name: string, body: (engine: BrainEngine) => Promise<void>) => test(name, () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const engine of engines) { await seed(engine); await body(engine); }
}), 120_000);

beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const backends = testBackends();
  if (backends.includes('pglite')) { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.push(lite); }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
  for (const engine of engines) await registerLocalWriter(engine, 'cli');
}), 180_000);
afterAll(async () => {
  for (const engine of engines) await disposePersistenceConsumer(engine);
  await engines.find(e => e.kind === 'pglite')?.disconnect(); await closePostgres?.(); rmSync(home, { recursive: true, force: true });
}, 60_000);
beforeEach(async () => { for (const engine of engines) await engine.unsetConfig(MEMORY_OUTCOMES_KEY); });

describe('the line that asks', () => {
  test('is one short line, leaves ref out for a single entry, and says silence is fine', () => {
    const id = mintDeliveryId();
    expect(id).toMatch(DELIVERY_ID_RE);
    const many = outcomeLine(id, 3, false);
    for (const line of [many, outcomeLine(id, 1, false), outcomeLine(id, 3, true)]) {
      expect(line).not.toContain('\n');
      expect(line.length).toBeLessThanOrEqual(175);
      expect(line).toContain('No answer is fine.');
    }
    expect(many).toContain('ref:');
    expect(outcomeLine(id, 1, false)).not.toContain('ref:');
  });

  both('a delivery carries the id; a caller that could not report is not asked', async engine => {
    const local = await deliver(engine, 'Alice Example');
    expect(local.report_outcome?.id).toMatch(DELIVERY_ID_RE);
    expect(local.report_outcome?.line).toContain('gbrain memory-outcome');
    expect((await deliver(engine, 'Alice Example', http('agent-a'))).report_outcome?.line).toContain('memory_outcome {id:');
    const reader = await deliver(engine, 'Alice Example', http('agent-r', { scopes: ['read'] }));
    expect(reader.pages).toHaveLength(1);
    expect(reader.report_outcome).toBeUndefined();
    expect((await deliver(engine, 'Nobody Known')).report_outcome).toBeUndefined();
  });

  both('context.memory_outcomes=false stops the asking and the recording, and deliveries are still logged', async engine => {
    const before = await deliver(engine, 'Alice Example');
    await engine.setConfig(MEMORY_OUTCOMES_KEY, 'false');
    expect((await deliver(engine, 'Alice Example')).report_outcome).toBeUndefined();
    const refused = await call(engine, 'memory_outcome', { id: before.report_outcome!.id, outcome: 'used' });
    expect(refused.isError).toBe(true);
    expect(refused.json.code).toBe('memory_outcomes_off');
    const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM context_volunteer_events');
    expect(Number(row!.n)).toBe(2);
  });
});

describe('recording', () => {
  both('each answer lands on its own delivery and changes no page, fact, link or ranking weight', async engine => {
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('default', $1, 'Alice works at Acme.', 'fact', 'world', 'test')`, [ALICE]);
    await engine.executeRaw(`INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight, updates) VALUES ('default', 'page', $1, 0.5, 0)`, [ALICE]);
    const state = async () => {
      const out: Record<string, unknown> = {};
      for (const t of ['pages', 'facts', 'links', 'retrieval_weights', 'retrieval_feedback', 'content_chunks', 'page_versions', 'timeline_entries']) {
        out[t] = (await engine.executeRaw<{ r: string }>(`SELECT to_jsonb(x)::text AS r FROM ${t} x ORDER BY 1`)).map(r => r.r);
      }
      return out;
    };
    const search = async () => (await call(engine, 'search', { query: 'Alice founder' })).json;
    const ranked = (rows: Array<{ slug: string; score: number }>) => rows.map(r => [r.slug, r.score]);
    const rankedBefore = ranked(await search());
    const before = await state();
    for (const outcome of MEMORY_OUTCOMES) {
      const d = await deliver(engine, 'Alice Example');
      const res = await call(engine, 'memory_outcome', { id: d.report_outcome!.id, outcome });
      expect(res.isError).toBe(false);
      expect(res.json.recorded).toEqual([{ ref: `default:${ALICE}`, outcome }]);
      expect(res.json.note).toContain(outcome === 'outdated' ? 'The memory itself is unchanged' : 'Nothing else changed');
      expect(await outcomes(engine, d.report_outcome!.id)).toEqual([`${ALICE}=${outcome}`]);
      expect(await state()).toEqual(before);
    }
    expect(ranked(await search())).toEqual(rankedBefore);
  });

  both('a block of several entries: used and outdated need a ref, knew covers all, and a later answer replaces the first', async engine => {
    const id = (await deliver(engine, 'Alice Example and Acme Example')).report_outcome!.id;
    for (const outcome of ['used', 'outdated']) {
      const res = await call(engine, 'memory_outcome', { id, outcome });
      expect(res.json.code).toBe('invalid_params');
    }
    expect(await outcomes(engine, id)).toEqual([`${ACME}=null`, `${ALICE}=null`]);
    await call(engine, 'memory_outcome', { id, outcome: 'knew' });
    expect(await outcomes(engine, id)).toEqual([`${ACME}=knew`, `${ALICE}=knew`]);
    await call(engine, 'memory_outcome', { id, outcome: 'outdated', ref: ALICE });
    await call(engine, 'memory_outcome', { id, outcome: 'used', ref: `default:${ACME}` });
    expect(await outcomes(engine, id)).toEqual([`${ACME}=used`, `${ALICE}=outdated`]);
    expect((await call(engine, 'memory_outcome', { id, outcome: 'great', ref: ALICE })).json.code).toBe('invalid_params');
  });
});

describe('who can report', () => {
  both('every reason a memory cannot be reported on gives the same answer', async engine => {
    const mine = http('agent-a', {}, 'session-1');
    const id = (await deliver(engine, 'Alice Example', mine)).report_outcome!.id;
    const ask = (reportId: string, opts: DispatchOpts, ref?: string) => call(engine, 'memory_outcome', { id: reportId, outcome: 'used', ...(ref ? { ref } : {}) }, opts);
    const unknown = await ask(mintDeliveryId(), mine);
    expect(unknown.json.code).toBe('memory_outcome_not_found');

    const answers: Record<string, string> = {
      'not an id': (await ask('nonsense', mine)).text,
      'another client': (await ask(id, http('agent-b', {}, 'session-1'))).text,
      'another session': (await ask(id, http('agent-a', {}, 'session-2'))).text,
      'a page the block did not hold': (await ask(id, mine, ACME)).text,
      'a source the caller cannot read': (await ask(id, http('agent-a', { sourceId: 'other', allowedSources: ['other'] }, 'session-1'))).text,
    };
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{"visibility":"private"}'::jsonb WHERE slug = $1`, [ALICE]);
    answers['a page that became private'] = (await ask(id, mine)).text;
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{}'::jsonb, deleted_at = now() WHERE slug = $1`, [ALICE]);
    answers['a deleted page'] = (await ask(id, mine)).text;
    for (const [why, text] of Object.entries(answers)) expect(`${why}: ${text}`).toBe(`${why}: ${unknown.text}`);
    expect(await outcomes(engine, id)).toEqual([`${ALICE}=null`]);

    await engine.executeRaw('UPDATE pages SET deleted_at = NULL WHERE slug = $1', [ALICE]);
    expect((await ask(id, mine)).isError).toBe(false);
  });

  both('a client named "local" cannot report on what the owner\'s own machine was given', async engine => {
    const id = (await deliver(engine, 'Alice Example')).report_outcome!.id;
    expect((await call(engine, 'memory_outcome', { id, outcome: 'used' }, http('local'))).json.code).toBe('memory_outcome_not_found');
    expect((await call(engine, 'memory_outcome', { id, outcome: 'used' }, { remote: true, transport: 'stdio', sourceId: 'default' })).isError).toBe(false);
  });
});

describe('statistics', () => {
  both('delivered, asked, answered and unknown stay apart, and opened-later stands beside them', async engine => {
    const [a, b] = [await deliver(engine, 'Alice Example'), await deliver(engine, 'Alice Example')];
    await deliver(engine, 'Acme Example', http('agent-r', { scopes: ['read'] }));
    await call(engine, 'memory_outcome', { id: a.report_outcome!.id, outcome: 'outdated' });
    await call(engine, 'memory_outcome', { id: b.report_outcome!.id, outcome: 'no_change' });
    await deliver(engine, 'Alice Example');
    await engine.executeRaw(`UPDATE pages SET last_retrieved_at = now() + interval '1 minute' WHERE slug = $1`, [ALICE]);
    const stats = (await call(engine, 'volunteer_context', { stats: true })).json;
    expect(stats.outcomes).toMatchObject({ delivered: 4, asked: 3, answered: 2, unknown: 1, used: 0, knew: 0, no_change: 1, outdated: 1, opened_later: 3 });
    expect(stats.outcomes.by_arm).toHaveLength(1);
    expect(stats).toMatchObject({ total_volunteered: 4, total_used: 3 });
    expect(stats.outcomes.reported_outdated.map((r: { ref: string }) => r.ref)).toEqual([`default:${ALICE}`]);
    const text = formatResult('volunteer_context', stats);
    expect(text).toContain('total: 4 delivered, 3 asked, 2 answered, 1 unknown; 0 used, 0 already knew, 1 no change, 1 outdated');
    expect(text).toContain(`reported outdated: default:${ALICE}`);
    expect(text).toContain('total: 4 volunteered, 3 used');
  });

  both('a caller learns nothing about a page it cannot read, by name or by count', async engine => {
    for (const names of ['Alice Example', 'Charlie Example']) {
      const d = await deliver(engine, names);
      await call(engine, 'memory_outcome', { id: d.report_outcome!.id, outcome: 'outdated' });
    }
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{"visibility":"private"}'::jsonb WHERE slug = $1`, [HIDDEN]);
    const remote = await call(engine, 'volunteer_context', { stats: true }, http('agent-a'));
    expect(remote.text).not.toContain('charlie');
    expect(remote.json).toMatchObject({ total_volunteered: 1, outcomes: { delivered: 1, asked: 1, answered: 1, outdated: 1 } });
    expect(remote.json.by_arm.reduce((s: number, a: { volunteered: number }) => s + a.volunteered, 0)).toBe(1);
    const elsewhere = await call(engine, 'volunteer_context', { stats: true }, { ...http('agent-b', { sourceId: 'other', allowedSources: ['other'] }), sourceId: 'other' });
    expect(elsewhere.json.outcomes).toMatchObject({ delivered: 0, answered: 0, reported_outdated: [] });
    expect((await call(engine, 'volunteer_context', { stats: true })).json.outcomes).toMatchObject({ delivered: 2, outdated: 2 });
  });
});

describe('the answer lives and dies with its event', () => {
  both('purging the page removes its delivery and its answer, and no other', async engine => {
    const erin = 'people/erin-example';
    await engine.putPage(erin, { type: 'person', title: 'Erin Example', compiled_truth: 'Erin sells boats.', timeline: '' });
    const [gone, kept] = [await deliver(engine, 'Erin Example'), await deliver(engine, 'Acme Example')];
    for (const d of [gone, kept]) await call(engine, 'memory_outcome', { id: d.report_outcome!.id, outcome: 'outdated' });
    const snapshot = await engine.readPageSnapshot(erin, { sourceId: 'default' });
    const purge = await call(engine, 'delete_page', { slug: erin, purge: true, request_id: randomUUID(), expected_revision: snapshot!.revision });
    expect(purge.isError).toBe(false);
    expect(await engine.executeRaw('SELECT 1 FROM context_volunteer_events WHERE delivery_id = $1 OR slug = $2', [gone.report_outcome!.id, erin])).toHaveLength(0);
    expect(await outcomes(engine, kept.report_outcome!.id)).toEqual([`${ACME}=outdated`]);
  });

  both('removing the source removes them too', async engine => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('gone', 'gone') ON CONFLICT DO NOTHING`);
    await engine.putPage('people/dana-example', { type: 'person', title: 'Dana Example', compiled_truth: 'Dana runs a fund.', timeline: '' }, { sourceId: 'gone' });
    const d = await deliver(engine, 'Dana Example', { ...LOCAL, sourceId: 'gone' });
    expect((await call(engine, 'memory_outcome', { id: d.report_outcome!.id, outcome: 'used' }, { ...LOCAL, sourceId: 'gone' })).isError).toBe(false);
    await deleteSourceRow(engine, 'gone');
    expect(await engine.executeRaw(`SELECT 1 FROM context_volunteer_events WHERE source_id = 'gone'`)).toHaveLength(0);
  });

  both('with usage telemetry on, no file under it holds the answer, the id or the page', async engine => {
    await withEnv({ GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9', GBRAIN_TELEMETRY: undefined }, async () => {
      setTier('community');
      const mine = http('agent-a');
      const id = (await deliver(engine, 'Alice Example', mine)).report_outcome!.id;
      expect((await call(engine, 'memory_outcome', { id, outcome: 'no_change' }, mine)).isError).toBe(false);
      flushCounts();
      expect(existsSync(telemetryDir())).toBe(true);
      const files = readdirSync(telemetryDir(), { recursive: true, withFileTypes: true }).filter(f => f.isFile());
      const text = files.map(f => readFileSync(join(f.parentPath, f.name), 'utf8')).join('\n');
      expect(text).toContain('volunteer_context');
      for (const secret of ['no_change', id, 'alice', 'agent-a']) expect(text.toLowerCase()).not.toContain(secret);
    });
  });
});
