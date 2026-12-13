import { expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importFixture, episodeStatus, purgeEpisodes, enableEpisodes, stopEpisodes } from '../src/core/episodes/service.ts';
import { historicalSlice, syncEpisodes, episodesDue, syncDueEpisodes } from '../src/core/episodes/sync.ts';
import { eventBase } from '../src/core/episodes/identity.ts';
import type { EpisodeRead, EpisodePolicy } from '../src/core/episodes/types.ts';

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
