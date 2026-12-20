import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { episodeTransaction } from '../../src/core/engine-sql/episodes.ts';
import { eventBase } from '../../src/core/episodes/identity.ts';
import { episodeStatus, importFixture, purgeEpisodes, stopEpisodes } from '../../src/core/episodes/service.ts';
import type { EpisodePolicy, EpisodeRead } from '../../src/core/episodes/types.ts';

export async function episodeStorageContract(engine: BrainEngine) {
  const input = { id: 'main', origin: 'portable' as const, principal: 'job', producer: 'ci' };
  const scope = { source_id: 'default', tenant: 'lab', project: 'demo', room: 'dev' };
  const policy: EpisodePolicy = { ...scope, inputs: [input], dictionary: [], readers: [] };
  const events = Array.from({ length: 101 }, (_, n) => ({
    ...eventBase({ input, scope } as EpisodeRead, 'tool_result', `${n}`), seq: n + 1,
    event_id: `e${n}`, run_id: 'r1', status: 'error' as const, tool: 'test',
  }));
  const fixture = { policy, fingerprint: 'fixture', events, available: new Map(events.map(row => [row.event_id, '2026-01-01T00:00:00Z'])) };
  const first = await importFixture(engine, fixture);
  expect(first.searchable).toBe(100);
  const second = await importFixture(engine, fixture, first.receipt);
  expect(second.searchable).toBe(101);
  expect((await importFixture(engine, fixture)).inserted).toBe(0);
  await episodeTransaction(engine, async store => {
    const e = (await store.enrollment('default'))!;
    expect(e.project).toBe('demo');
    expect((await store.read(e, 1)).length).toBe(100);
    const rows = await store.read(e, e.revision);
    expect(rows.map(r => r.event_id).sort()).toEqual(events.map(x => x.event_id).sort());
    expect(rows[0].tool).toBe('test');
  });
  await engine.executeRaw(`UPDATE episode_evidence SET expires_at=now() - interval '1 day'
    WHERE epoch=$1 AND event_id IN ('e10','e12')`, [first.epoch]);
  await episodeTransaction(engine, async store => {
    const e = (await store.enrollment('default', 'write'))!;
    const [row] = await store.read(e, e.revision);
    expect(await store.prune(e)).toBe(2);
    const replay = await store.append(e, [
      { ...row, event_id: 'e10', seq: 10, producer_stream: 'check' },
      { ...row, event_id: 'e12', seq: 12 },
      { ...row, event_id: 'e111', seq: 11 },
    ]);
    expect(replay.inserted).toBe(1);
    await store.save(e);
    const remaining = await store.read(e, e.revision);
    expect(remaining.some(r => r.event_id === 'e111')).toBe(true);
    expect(remaining.some(r => r.event_id === 'e10' || r.event_id === 'e12')).toBe(false);
  });
  const preview = await purgeEpisodes(engine, scope, 'preview');
  await stopEpisodes(engine, scope, 'revoked');
  await expect(purgeEpisodes(engine, scope, preview.token!)).rejects.toThrow('episodes_confirmation');
  const next = await purgeEpisodes(engine, scope, 'preview');
  await purgeEpisodes(engine, scope, next.token!);
  expect((await episodeStatus(engine, scope, first.epoch)).mode).toBe('absent');
  expect(await engine.executeRaw('SELECT 1 FROM episode_evidence WHERE epoch=$1', [first.epoch])).toEqual([]);
  expect(await engine.executeRaw('SELECT 1 FROM episode_replay_seals WHERE epoch=$1', [first.epoch])).toEqual([]);
}
