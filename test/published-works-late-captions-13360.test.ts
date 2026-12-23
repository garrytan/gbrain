/**
 * #13360: a video first seen before its captions exist, or whose caption request fails, is asked for them again by the
 * routine syncs that follow, a bounded number of times. Synthetic channel, faked HTTP, injected clock.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadActivePublishedWorksSource } from '../src/core/published-works/lock.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import type { HttpFetchFn } from '../src/core/published-works/types.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const HOUR = 3_600_000;
const SOURCE = 'talks';
type Captions = 'none' | 'ready' | 'track_error' | 'page_error' | 'rate_limited';

/** A channel with `ids.length` videos; `captions` is what the provider has for them now, `asked` what it was asked for. */
function channel(ids: string[]) {
  const state = { ids, captions: 'none' as Captions, asked: [] as string[] };
  const entry = (id: string) => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><title>Talk ${id}</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=${id}"/><published>2026-03-01T12:00:00Z</published></entry>`;
  const http: HttpFetchFn = async ({ url }) => {
    const reply = (body: string, type: string, status = 200, headers: Record<string, string> = {}) => ({ status, statusText: status === 200 ? 'OK' : 'ERR', ok: status === 200, url,
      headers: new Headers({ 'content-type': type, ...headers }), body: Buffer.from(body) });
    if (url.includes('feeds/videos.xml')) return reply(`<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom"><title>Acme</title>${state.ids.map(entry).join('')}</feed>`, 'application/atom+xml');
    const id = /[?&]v=([\w-]+)/.exec(url)![1]!;
    if (url.includes('timedtext')) return state.captions === 'track_error' ? reply('down', 'text/plain', 503) : reply(`<?xml version="1.0"?><transcript><text start="0" dur="2">SPOKEN_IN_${id}</text></transcript>`, 'text/xml');
    state.asked.push(id);
    if (state.captions === 'page_error') return reply('down', 'text/plain', 503);
    if (state.captions === 'rate_limited') return reply('slow down', 'text/plain', 429, { 'retry-after': '3600' });
    const playable = '"isUnlisted":false,"isPrivate":false,"playabilityStatus":{"status":"OK"}';
    return reply(`<html>${playable}${state.captions === 'none' ? '' : `,"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=${id}"}]`}</html>`, 'text/html');
  };
  return { state, http };
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`${backend}: captions that arrive after a video was saved`, () => {
    /** Runs `body` over a fresh brain with the channel; `sync(hours)` moves the clock forward, then syncs. */
    async function withChannel(ids: string[], body: (o: ReturnType<typeof channel> & { engine: BrainEngine; sync: (hours?: number) => ReturnType<typeof runPublishedWorksSync>; page: (id: string) => Promise<{ status: unknown; text: string }> }) => Promise<void>) {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await addSource(engine, { id: SOURCE, publishedWorks: { record: 'database', youtubeChannel: 'UC1234567890abcdef123456', ownership: 'solo', role: 'host' } });
        const meta = await loadActivePublishedWorksSource(engine, SOURCE);
        const cfg = parsePublishedWorksSourceConfig(meta.config, '');
        const ch = channel(ids);
        let now = Date.now();
        await body({ ...ch, engine,
          sync: (hours = 0) => { now += hours * HOUR; return runPublishedWorksSync(engine, SOURCE, cfg, {}, { http: ch.http, now: () => now }); },
          page: async (id) => {
            const [row] = await engine.executeRaw<{ status: string; text: string }>(`SELECT frontmatter->>'transcript_status' AS status, compiled_truth AS text FROM pages WHERE source_id = $1 AND frontmatter->>'work_key' = $2`, [SOURCE, `yt:${id}`]);
            return row!;
          } });
      } finally { await close(); }
    }

    for (const first of ['none', 'track_error', 'page_error'] as const) {
      test(`a video first seen with captions "${first}" gets its transcript from a later sync, and is then left alone`, () => withChannel(['latecap0001'], async ({ engine, state, sync, page }) => {
        state.captions = first;
        expect((await sync()).added).toBe(1);
        expect((await page('latecap0001')).status).toBe('unavailable');
        state.captions = 'ready';
        expect((await sync(24)).modified).toBe(1);
        expect(await page('latecap0001')).toMatchObject({ status: 'available', text: expect.stringContaining('SPOKEN_IN_latecap0001') });
        const asked = state.asked.length;
        expect((await sync(24)).modified).toBe(0);
        expect(state.asked).toHaveLength(asked);
        // Nothing is queued for a model to read, extract or embed.
        expect(await engine.executeRaw('SELECT name FROM minion_jobs')).toEqual([]);
      }), 120_000);
    }

    test('a video that never gets captions is asked for six times in all, further apart each time', () => withChannel(['silentvid01'], async ({ state, sync }) => {
      await sync();
      const askedAt: number[] = [];
      for (let hour = 1; hour <= 24 * 20; hour++) {
        const before = state.asked.length;
        if (hour > 48 && hour % 6) continue;
        expect((await sync(hour > 48 ? 6 : 1)).modified).toBe(0);
        if (state.asked.length > before) askedAt.push(hour);
      }
      expect(askedAt).toHaveLength(5);
      expect(askedAt[0]).toBe(1);
      const gaps = askedAt.slice(1).map((hour, i) => hour - askedAt[i]!);
      expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
    }), 300_000);

    test('a provider that refuses the repeated request costs neither the new video nor the run', () => withChannel(['oldvideo001', 'oldvideo002'], async ({ state, sync, page }) => {
      await sync();
      state.captions = 'rate_limited';
      state.asked.length = 0;
      expect((await sync(2)).status).toBe('synced');
      expect(state.asked).toHaveLength(1);
      state.captions = 'ready';
      state.ids.push('newvideo001');
      expect((await sync(24)).added).toBe(1);
      for (const id of state.ids) expect((await page(id)).status).toBe('available');
    }), 120_000);
  });
}
