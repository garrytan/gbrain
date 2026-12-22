import { expect } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AuthInfo } from '../../src/core/operations.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { enableEpisodes, episodeStatus, queryEpisodes, purgeEpisodes, stopEpisodes } from '../../src/core/episodes/service.ts';
import { loadFixture } from '../../src/core/episodes/portable.ts';
import { syncEpisodes } from '../../src/core/episodes/sync.ts';
import type { EpisodeItem } from '../../src/core/episodes/projection-types.ts';

export async function episodeReaderContract(engine: BrainEngine) {
  const home = mkdtempSync(join(tmpdir(), 'episode-read-'));
  const prev = process.env.GBRAIN_HOME;
  process.env.GBRAIN_HOME = home;
  const scope = { source_id: 'build', project: 'demo' };
  const auth: AuthInfo = {
    token: 'synthetic', principal: { kind: 'oauth_client', id: 'reader' }, clientId: 'reader', clientName: 'Reader',
    scopes: ['read'], sourceId: 'build', allowedSources: ['build'], hasSourceGrant: true,
    allowedOperations: ['episode_query', 'whoami'], privatePages: { mode: 'granted_sources', sources: ['build'] },
    expiresAt: Math.floor(Date.now() / 1000) + 1800,
  };
  const remote = async (query: Record<string, unknown>, overrides: Partial<AuthInfo> = {}) => {
    const res = await dispatchToolCall(engine, 'episode_query', { ...scope, ...query }, {
      remote: true, transport: 'http', sourceId: 'build', auth: { ...auth, ...overrides },
    });
    return { ...JSON.parse(res.content[0]!.text), error: !!res.isError, raw: res.content[0]!.text };
  };
  try {
    await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ('build','build'),('build-alt','build-alt')`);
    const f = await loadFixture('test/fixtures/episodes/fixture.json', 'build', 'demo', '2026-01-03T00:00:00Z');
    const inputs = f.policy.inputs.map(i => ({ ...i, path: join(home, i.id + '.jsonl') }));
    for (const i of inputs) writeFileSync(i.path, '');
    const policy = { ...f.policy, inputs, readers: ['oauth_client:reader'] };
    const alt = { ...policy, source_id: 'build-alt', room: 'elsewhere', tenant: 'elsewhere', readers: [],
      inputs: [{ ...inputs[0], path: join(home, 'other.jsonl') }] };
    writeFileSync(alt.inputs[0].path, '');
    await enableEpisodes(engine, policy);
    await enableEpisodes(engine, alt);
    const other = { ...f.events.find(e => e.event_id === 'e2')!, source_id: alt.source_id, room: alt.room, tenant: alt.tenant, status: 'cancelled' };
    appendFileSync(alt.inputs[0].path, JSON.stringify(other) + '\n');
    expect(await syncEpisodes(engine, alt.source_id, alt.project)).toMatchObject({ inserted: 1, searchable: 1 });
    expect(await queryEpisodes(engine, { ...scope, source_id: alt.source_id, view: 'event', event: 'e2' }))
      .toMatchObject({ items: [expect.objectContaining({ status: 'cancelled', room: 'elsewhere' })] });
    for (const i of inputs) {
      const rows = f.events.filter(e => e.producer_stream === i.id);
      const json = rows.map(e => JSON.stringify({ ...e, debug: 'CANARY_NOT_EVIDENCE' })).join('\n');
      appendFileSync(i.path, json + '\n' + json + '\n');
      const receipt = await syncEpisodes(engine, 'build', 'demo');
      expect(receipt).toMatchObject({ inserted: rows.length, duplicate: rows.length, redacted: 2 * rows.length });
    }
    expect((await episodeStatus(engine, scope)).count).toBe(20);
    expect((await remote({})).error).toBe(true);
    await engine.setConfig('mcp.publish_episodes', 'true');
    const first = await remote({ view: 'timeline', limit: 4 });
    expect(Boolean(first.error), first.raw.slice(0, 220)).toBe(false);
    expect(first.items.map((e: EpisodeItem) => e.event_id)).toEqual(['e1', 'e3', 'e4', 'e2']);
    expect(first.raw).not.toContain('CANARY_NOT_EVIDENCE');
    expect(first.raw).not.toContain('elsewhere');
    expect(first.items[3].status).toBe('error');
    expect(first.total).toBe(20);
    const sample = { ...f.events[0], event_id: 'e501', seq: 501, occurred_at: '2026-01-01T00:00:00Z' };
    appendFileSync(inputs[0].path, JSON.stringify(sample) + '\n');
    await syncEpisodes(engine, 'build', 'demo');
    const second = await remote({ view: 'timeline', cursor: first.cursor, limit: 4 });
    expect(second.total).toBe(20);
    expect(second.items[0].event_id).toBe('e5');
    expect((await remote({ view: 'timeline', run: 'r1', cursor: first.cursor })).code).toBe('cursor_stale');
    const crossSource = await remote({ source_id: 'build-alt' }, { allowedSources: ['build', 'build-alt'],
      privatePages: { mode: 'granted_sources', sources: ['build', 'build-alt'] } });
    expect(crossSource.code).toBe('episodes_unavailable');
    const absent = await remote({ project: 'absent' });
    expect(absent.code).toBe('episodes_unavailable');
    for (const view of ['event', 'tree', 'recurrence', 'timeline', 'search']) {
      const req = { view, ...(view === 'event' || view === 'recurrence' ? { event: 'e2' } : { run: 'r1' }) };
      const denied = await remote(req, { principal: { kind: 'oauth_client', id: 'other' } });
      expect(denied.code).toBe(absent.code);
      expect(denied.message).toBe(absent.message);
      expect(denied.items).toBeUndefined();
      expect((await remote({ ...req, source_id: 'build-alt' })).code).toBe(absent.code);
      expect((await remote(req, { privatePages: undefined })).code).toBe(absent.code);
    }
    const rec = await remote({ view: 'recurrence', event: 'e2' });
    expect(rec.items.find((i: EpisodeItem) => i.event_id === 'e2').recurrence_group.later_event_ids).toEqual(['e18']);
    expect((await remote({ view: 'event', event: 'e9' })).items[0].disputed).toBe(true);
    expect((await engine.executeRaw('SELECT * FROM pages WHERE source_id=$1', ['build']))).toEqual([]);
    expect(JSON.stringify(await engine.executeRaw('SELECT data FROM episode_evidence'))).not.toContain('CANARY_NOT_EVIDENCE');
    await stopEpisodes(engine, scope, 'disabled');
    expect((await queryEpisodes(engine, { ...scope, view: 'timeline' })).total).toBe(21);
    await stopEpisodes(engine, scope, 'revoked');
    expect((await remote({ view: 'timeline', cursor: first.cursor })).code).toBe(absent.code);
    for (const s of [scope, alt]) {
      const p = await purgeEpisodes(engine, s, 'preview');
      await purgeEpisodes(engine, s, p.token!);
      expect((await episodeStatus(engine, s, p.epoch)).mode).toBe('absent');
    }
  } finally {
    if (prev === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
}
