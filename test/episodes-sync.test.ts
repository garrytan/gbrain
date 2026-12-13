import { expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importFixture, episodeStatus, purgeEpisodes, enableEpisodes, stopEpisodes } from '../src/core/episodes/service.ts';
import { historicalSlice, syncEpisodes, episodesDue, syncDueEpisodes } from '../src/core/episodes/sync.ts';
import { eventBase } from '../src/core/episodes/identity.ts';
import type { EpisodeRead, EpisodePolicy } from '../src/core/episodes/types.ts';
import { episodeTransaction } from '../src/core/engine-sql/episodes.ts';

test('native directory enrollment fences undated snapshots and advances both streams under quota', async () => {
  const engine = new PGLiteEngine();
  const home = mkdtempSync(join(tmpdir(), 'episode-exports-'));
  const previous = process.env.GBRAIN_HOME;
  process.env.GBRAIN_HOME = home;
  try {
    await engine.connect({});
    await engine.initSchema();
    const scope = { source_id: 'default', tenant: 'lab', project: 'demo', room: 'dev' };
    const inputs = (['agentrun', 'capy'] as const).map(origin => ({
      id: origin, origin, producer: origin, principal: origin, path: join(home, origin),
      worker_id: 'w1', run_id: 'r1', session_id: 's1',
    }));
    for (const input of inputs) mkdirSync(input.path);
    const save = (n: number, name: string, doc: unknown) => writeFileSync(
      join(inputs[n].path, `${name}-CANARY_EXTERNAL_NAME.json`), JSON.stringify(doc));
    save(0, '01', { run_id: 'previous', status: 'completed' });
    await enableEpisodes(engine, { ...scope, dictionary: ['approval'], readers: [], inputs, daily_events: 2 });
    save(0, '02', { run_id: 'native', status: 'waiting', pending: { kind: 'approval', detail: 'CANARY_EXTERNAL_DETAIL' } });
    save(1, '02', { items: [{ id: 'external', source: 'tool', tool: 'bash', text: 'CANARY_EXTERNAL_SUMMARY' }], cursor: null });
    for (const input of inputs) {
      const result = await syncDueEpisodes(engine, new Date(), Date.now() + 3000);
      expect(result).toMatchObject({ inserted: 1, input: input.id });
    }
    const rows = await episodeTransaction(engine, async store => {
      const e = (await store.enrollment('default'))!;
      expect(JSON.stringify(e.state)).not.toContain('CANARY_EXTERNAL');
      return store.read(e, e.revision);
    });
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.runtime === 'agentrun')).toMatchObject({ status: 'waiting', result: { has_pending: true } });
    expect(rows.find(r => r.runtime === 'capy')).toMatchObject({ tool: 'bash', kind: 'tool_call' });
    expect(JSON.stringify(rows)).not.toContain('CANARY_EXTERNAL');
    expect(await syncEpisodes(engine, 'default', 'demo')).toMatchObject({ code: 'episodes_limit', effects: 'none' });
    expect((await episodeStatus(engine, scope)).count).toBe(2);
  } finally {
    await engine.disconnect();
    if (previous === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

test('publication resumes only the original release and cannot purge a changed generation', async () => {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ database_url: '' });
    await engine.initSchema();
    const scope = { source_id: 'default', tenant: 'lab', project: 'demo', room: 'dev' };
    const input = { id: 'main', origin: 'portable' as const, principal: 'job', producer: 'ci' };
    const policy: EpisodePolicy = { ...scope, inputs: [input], dictionary: [], readers: [] };
    const req = { scope, input } as EpisodeRead;
    const events = Array.from({ length: 101 }, (_, i) => ({ ...eventBase(req, 'run', String(i)), seq: i + 1 }));
    const fixture = { policy, fingerprint: 'a', events, available: new Map(events.map(e => [e.event_id, '2026-01-01T00:00:00Z'])) };
    await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ('occupied','occupied')`);
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth)
      VALUES ('occupied','notes/example','note','Example','Synthetic')`);
    await expect(importFixture(engine, { ...fixture, policy: { ...policy, source_id: 'occupied' },
      events: events.map(event => ({ ...event, source_id: 'occupied' })) })).rejects.toThrow('episodes_invalid');
    const first = await importFixture(engine, fixture);
    expect(first.more).toBe(true);
    const preview = await purgeEpisodes(engine, scope, 'preview');
    await expect(importFixture(engine, { ...fixture, fingerprint: 'b' }, first.receipt)).rejects.toThrow('episodes_generation_changed');
    const second = await importFixture(engine, fixture, first.receipt);
    expect(second.more).toBe(false);
    expect((await episodeStatus(engine, scope)).count).toBe(101);
    await expect(purgeEpisodes(engine, scope, preview.token!)).rejects.toThrow('episodes_confirmation');
    expect((await importFixture(engine, fixture)).inserted).toBe(0);
  } finally { await engine.disconnect(); }
}, 60000);

test('live starts at enrollment, bounded history preview cannot write, maintenance drains and a disabled stream stays silent', async () => {
  const engine = new PGLiteEngine();
  const home = mkdtempSync(join(tmpdir(), 'episodes-sync-'));
  const previous = process.env.GBRAIN_HOME;
  process.env.GBRAIN_HOME = home;
  try {
    await engine.connect({ database_url: '' });
    await engine.initSchema();
    const scope = { source_id: 'default', tenant: 'lab', project: 'demo', room: 'dev' };
    const input = { id: 'main', origin: 'portable' as const, principal: 'job', producer: 'ci', path: join(home, 'events.jsonl') };
    const policy: EpisodePolicy = { ...scope, inputs: [input], dictionary: [], readers: [] };
    const req = { scope, input } as EpisodeRead;
    const sample = (n: number) => JSON.stringify({
      ...eventBase(req, 'run', String(n)), seq: n, occurred_at: '2026-01-01T12:00:00Z',
      prompt: 'inert-never-saved', payload: { note: 'inert-never-saved' },
    }) + '\n';
    writeFileSync(input.path, sample(1));
    expect(await episodesDue(engine, new Date())).toBe(false);
    await enableEpisodes(engine, policy);
    appendFileSync(input.path, sample(2));
    expect(await episodesDue(engine, new Date())).toBe(true);
    expect((await syncDueEpisodes(engine, new Date(), Date.now() + 2500)).code).toBe('ok');
    expect((await episodeStatus(engine, scope)).count).toBe(1);
    const before = await episodeStatus(engine, scope);
    const range = ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'] as const;
    await historicalSlice(engine, policy, ...range, false);
    expect(await episodeStatus(engine, scope)).toEqual(before);
    await historicalSlice(engine, policy, ...range, true);
    expect((await episodeStatus(engine, scope)).count).toBe(2);
    for (const table of ['episode_evidence', 'episode_enrollments']) {
      expect(JSON.stringify(await engine.executeRaw(`SELECT * FROM ${table}`))).not.toContain('inert-never-saved');
    }
    await stopEpisodes(engine, scope, 'disabled');
    expect(await episodesDue(engine, new Date())).toBe(false);
    await expect(syncEpisodes(engine, scope.source_id, scope.project)).rejects.toThrow('episodes_disabled');
  } finally {
    await engine.disconnect();
    if (previous === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
