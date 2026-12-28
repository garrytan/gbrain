import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { DEFAULT_TELEMETRY_KEY, DEFAULT_TELEMETRY_URL, telemetryEndpoint } from '../src/core/telemetry/endpoint.ts';
import {
  MAX_BATCH_BYTES, MAX_BATCH_EVENTS, buildBatch, countCommand, countCrash, countErrorCode, countOperation, deploymentOf, fetchPulse,
  flushCounts, forgetInstallation, heldEvents, noteRunVersion, readSettings, recordDoctor, recordEvent, sanitize, scoreBand, sentRecords, setTier, shouldSpawnSync,
  sizeBand, syncTelemetry, telemetryDir, telemetryStatus,
} from '../src/core/telemetry/client.ts';
import * as telemetryHook from '../src/cli/telemetry-hook.ts';
const { telemetryAfterCli } = telemetryHook;
import { CWD_DOTENV_PROTECTED_KEYS, quarantineCwdDotenv } from '../src/core/env-trust.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-telemetry-client-'));
let n = 0;

/** Each test gets its own GBRAIN_HOME and a refused local address (nothing listens on port 9), so recording is on but no send can land. */
const NO_LISTENER = 'http://127.0.0.1:9';
const it = (name: string, fn: () => unknown) =>
  test(name, () => withEnv({ GBRAIN_HOME: join(ROOT, `h${++n}`), GBRAIN_TELEMETRY_URL: NO_LISTENER, GBRAIN_TELEMETRY: undefined }, fn));
/** Closes the 6-hour send window, so a CLI-seam test never starts a background send. */
const closeSendWindow = () => {
  mkdirSync(telemetryDir(), { recursive: true });
  writeFileSync(join(telemetryDir(), 'state.json'), JSON.stringify({ last_attempt_at: new Date().toISOString() }));
};
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const queue = () => (existsSync(join(telemetryDir(), 'events.jsonl')) ? readFileSync(join(telemetryDir(), 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

/** A local stand-in for the ingest and pulse functions, answering with the given statuses in order. */
function standIn(statuses: number[], body: (path: string) => unknown = () => ({ accepted: 1, rejected: 0 })) {
  const posts: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === 'POST') posts.push(await req.json());
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return Response.json(body(path), { status });
    },
  });
  return { posts, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe('gbrain telemetry client: off by default', () => {
  it('with no answer, recording and counting write no file at all', () => {
    recordEvent({ event_type: 'setup', outcome: 'success' });
    countCommand('doctor');
    flushCounts();
    expect(existsSync(telemetryDir())).toBe(false);
    expect(readSettings().tier).toBe('off');
  });

  it('with no telemetry address, nothing is held, queued, counted or noted, even after a yes', () => withEnv({ GBRAIN_TELEMETRY_URL: undefined }, () => {
    mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });
    const recordAll = () => {
      recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
      recordEvent({ event_type: 'upgrade', from_version: '0.1.0', outcome: 'error' });
      recordDoctor({ score: 80, failing: [], pages: 5 });
      countCommand('query');
      flushCounts();
      noteRunVersion();
      telemetryAfterCli(1, undefined, ['apply-migrations']);
    };
    recordAll();
    expect(existsSync(telemetryDir())).toBe(false);
    setTier('community');
    recordAll();
    expect(readdirSync(telemetryDir()).filter(f => !f.endsWith('.lock'))).toEqual(['settings.json']);
  }));

  it('0, false and no in GBRAIN_TELEMETRY are a no too, and a tier or nothing in it is none', async () => {
    setTier('community');
    for (const no of ['0', 'false', 'No', ' off ']) await withEnv({ GBRAIN_TELEMETRY: no }, () => { expect([no, telemetryStatus().tier]).toEqual([no, 'off']); });
    for (const other of ['community', '1', '']) await withEnv({ GBRAIN_TELEMETRY: other }, () => { expect([other, telemetryStatus().tier]).toEqual([other, 'community']); });
  });

  it('GBRAIN_TELEMETRY=off forces off over a community answer', async () => {
    setTier('community');
    const before = queue().length;
    await withEnv({ GBRAIN_TELEMETRY: 'off' }, () => {
      recordEvent({ event_type: 'setup', outcome: 'success' });
      expect(queue().length).toBe(before);
      expect(telemetryStatus().tier).toBe('off');
    });
  });

  it('off deletes the queue and the counts', () => {
    setTier('community');
    countCommand('doctor');
    flushCounts();
    expect(queue().length).toBe(1);
    setTier('off');
    expect(existsSync(join(telemetryDir(), 'events.jsonl'))).toBe(false);
    expect(existsSync(join(telemetryDir(), 'counts'))).toBe(false);
  });
});

describe('gbrain telemetry client: what is kept', () => {
  it('a yes records one consent event; files are 0600 under GBRAIN_HOME', () => {
    const s = setTier('community');
    expect(s.installation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(queue().map(e => e.event_type)).toEqual(['consent']);
    expect(queue()[0].answer).toBe('community');
    if (process.platform !== 'win32') {
      for (const f of ['settings.json', 'events.jsonl']) expect(statSync(join(telemetryDir(), f)).mode & 0o777).toBe(0o600);
    }
  });

  it('sanitize keeps only allowlisted fields with allowed values', () => {
    const row = sanitize({
      event_type: 'setup', gbrain_version: '0.61.2.0', harness: 'claude_code', step: 'done', slug: 'people/alice-example',
      error_code: 'Not a code: /home/x', failing_checks: ['embedding_coverage', 'has space', 'people/alice'], os: 'plan9',
      command_counts: { query: 3, 'people/alice-example': 1, Bad: 2 }, duration_s: 1.5,
    });
    expect(row).toEqual({ event_type: 'setup', gbrain_version: '0.61.2.0', harness: 'claude_code', step: 'done', failing_checks: ['embedding_coverage'], os: 'other', command_counts: { query: 3 } });
    expect(sanitize({ event_type: 'nope', gbrain_version: '1.0.0' })).toBeNull();
  });

  it('anonymous sends no install id; community sends it', () => {
    setTier('community');
    const id = readSettings().installation_id;
    expect(buildBatch().events.every(e => e.installation_id === id && e.tier === 'community')).toBe(true);
    setTier('anonymous');
    const events = buildBatch().events;
    expect(events.length).toBeGreaterThan(0);
    expect(events.every(e => !('installation_id' in e) && e.tier === 'anonymous')).toBe(true);
  });

  it('anonymous sends only what the usage notice names', () => {
    setTier('anonymous');
    const env = ['arch', 'gbrain_version', 'install_method', 'os', 'source', 'tier', 'ts', 'v', 'event_type'];
    recordEvent({ event_type: 'setup', harness: 'codex', step: 'done', outcome: 'success', duration_s: 4, embedding: 'configured' });
    recordEvent({ event_type: 'upgrade', from_version: '0.1.0.0', to_version: '0.2.0.0', outcome: 'success', channel: 'stable' });
    recordDoctor({ score: 50, failing: ['embedding_coverage'], pages: 200 });
    countCommand('query');
    countErrorCode('page_not_found');
    countCrash('TypeError');
    countOperation('search', 'stdio');
    flushCounts();
    const counts = join(telemetryDir(), 'counts');
    const today = readdirSync(counts)[0];
    writeFileSync(join(counts, `${yesterday()}.json`), readFileSync(join(counts, today)));
    rmSync(join(counts, today));
    const extra = buildBatch().events.map(e => [e.event_type, Object.keys(e).filter(k => !env.includes(k)).sort()]);
    expect(extra).toEqual([
      ['consent', ['answer']],
      ['setup', ['duration_s', 'harness', 'outcome', 'step']],
      ['upgrade', ['from_version', 'outcome', 'to_version']],
      ['doctor', ['brain_size_band', 'outcome']],
      ['daily_rollup', ['command_counts', 'error_code_counts', 'rollup_day']],
      ['daily_rollup', ['operation_counts', 'rollup_day']],
    ]);
    expect(buildBatch().events.find(e => e.event_type === 'doctor')?.outcome).toBe('error');
    expect(JSON.stringify(buildBatch().events)).not.toMatch(/embedding|TypeError|stdio|local_/);
  });

  it('counts fold into one daily_rollup per transport for finished days only', () => {
    setTier('community');
    countCommand('query');
    countCommand('query');
    countErrorCode('page_not_found');
    countCrash('TypeError');
    countCrash('WeirdCustomError');
    countOperation('search', 'stdio');
    flushCounts();
    expect(buildBatch().events.filter(e => e.event_type === 'daily_rollup')).toEqual([]);
    const counts = join(telemetryDir(), 'counts');
    const today = readdirSync(counts)[0];
    writeFileSync(join(counts, `${yesterday()}.json`), readFileSync(join(counts, today)));
    rmSync(join(counts, today));
    const rollups = buildBatch().events.filter(e => e.event_type === 'daily_rollup');
    expect(rollups.map(e => e.transport).sort()).toEqual(['none', 'stdio']);
    const none = rollups.find(e => e.transport === 'none')!;
    expect(none.command_counts).toEqual({ query: 2 });
    expect(none.error_code_counts).toEqual({ page_not_found: 1 });
    expect(none.crash_counts).toEqual({ TypeError: 1, other: 1 });
    expect(rollups.find(e => e.transport === 'stdio')!.operation_counts).toEqual({ search: 1 });
  });

  it('a batch holds at most 100 events and 45,000 bytes', () => {
    setTier('community');
    for (let i = 0; i < 150; i++) recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    expect(buildBatch().events.length).toBe(MAX_BATCH_EVENTS);
    setTier('off');
    setTier('community');
    const counts = join(telemetryDir(), 'counts');
    mkdirSync(counts, { recursive: true });
    const big = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`command-${'x'.repeat(50)}-${i}`, 9999]));
    for (let d = 1; d < 20; d++) {
      const day = new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
      writeFileSync(join(counts, `${day}.json`), JSON.stringify({ none: { command_counts: big }, stdio: { operation_counts: big } }));
    }
    const batch = buildBatch();
    expect(batch.bytes).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(Buffer.byteLength(JSON.stringify(batch.events))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(batch.events.length).toBeLessThan(40);
  });

  it('the first run of a new version records an upgrade event', () => {
    setTier('community');
    const p = join(telemetryDir(), 'settings.json');
    writeFileSync(p, JSON.stringify({ ...readSettings(), last_run_version: '0.1.0' }));
    noteRunVersion('stable');
    const up = queue().filter(e => e.event_type === 'upgrade');
    expect(up.length).toBe(1);
    expect(up[0]).toMatchObject({ from_version: '0.1.0', outcome: 'success', channel: 'stable' });
    noteRunVersion('stable');
    expect(queue().filter(e => e.event_type === 'upgrade').length).toBe(1);
  });

  it('doctor records at most once a day, with bands instead of numbers', () => {
    setTier('anonymous');
    recordDoctor({ score: 72, failing: ['embedding_coverage', 'Has Space'], pages: 1234 });
    recordDoctor({ score: 10, failing: [], pages: 0 });
    const docs = queue().filter(e => e.event_type === 'doctor');
    expect(docs.length).toBe(1);
    expect(docs[0]).toMatchObject({ score_band: '70-89', failing_checks: ['embedding_coverage'], brain_size_band: '1k-9.9k', mode: 'manual' });
    expect([scoreBand(0), scoreBand(49), scoreBand(100), sizeBand(99), sizeBand(10_000), sizeBand(null)]).toEqual(['0-29', '30-49', '90-100', '1-99', '10k+', undefined]);
  });

  it('deployment: repo-less PGLite, Postgres, and thin clients', () => {
    expect(deploymentOf({ engine: 'pglite' } as GBrainConfig)).toBe('local_pglite');
    expect(deploymentOf({ engine: 'postgres' } as GBrainConfig)).toBe('local_postgres');
    expect(deploymentOf({ remote_mcp: { mcp_url: 'https://gbrain.io/mcp' } } as GBrainConfig)).toBe('thin_client_hosted');
    expect(deploymentOf({ remote_mcp: { mcp_url: 'https://brain.acme-example.com/mcp' } } as GBrainConfig)).toBe('thin_client_self_hosted');
    expect(deploymentOf(null, 'http')).toBe('self_hosted_http');
    expect(deploymentOf(null)).toBe('unknown');
  });
});

describe('gbrain telemetry client: sending', () => {
  it('in tests there is no live endpoint, and no path makes a network call', () => withEnv({ GBRAIN_TELEMETRY_URL: undefined }, async () => {
    expect(telemetryEndpoint()).toBeNull();
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error('network'); }) as unknown as typeof fetch;
    try {
      setTier('community');
      recordEvent({ event_type: 'setup', outcome: 'success' });
      expect(shouldSpawnSync()).toBe(false);
      expect((await syncTelemetry({ force: true })).status).toBe('blocked');
      expect((await forgetInstallation()).status).toBe('blocked');
      expect(await fetchPulse()).toEqual({ ok: false, reason: 'blocked' });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toBe(0);
  }));

  it('a 2xx clears what was sent and records it; the next try waits 6 hours', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
        expect(shouldSpawnSync()).toBe(true);
        expect(await syncTelemetry()).toMatchObject({ status: 'sent', http: 200, events: 2 });
        expect(s.posts.length).toBe(1);
        expect((s.posts[0] as unknown[]).length).toBe(2);
        expect(queue()).toEqual([]);
        expect(readFileSync(join(telemetryDir(), 'sent.jsonl'), 'utf8')).toContain('"http":200');
        recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
        expect((await syncTelemetry()).status).toBe('too_soon');
        expect(shouldSpawnSync()).toBe(false);
      });
    } finally {
      s.stop();
    }
  });

  it('a 5xx, a 429 and no connection keep the batch; a 4xx three times drops it', async () => {
    const s = standIn([500, 429, 400, 400, 400]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('anonymous');
        for (const want of ['kept', 'kept', 'kept', 'kept', 'dropped'] as const) {
          expect((await syncTelemetry({ force: true })).status).toBe(want);
        }
        expect(queue()).toEqual([]);
      });
    } finally {
      s.stop();
    }
    await withEnv({ GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9' }, async () => {
      setTier('anonymous');
      expect((await syncTelemetry({ force: true })).status).toBe('kept');
      expect(queue().length).toBe(1);
      expect(telemetryStatus().last_status).toBe('offline');
    });
  });

  it('forget deletes the local id only after the server confirms, and works while forced off', async () => {
    let attempt = 0;
    const s = standIn([503, 200], () => (attempt++ === 0 ? { error: 'forget_failed' } : { forgotten: true, events_cleared: 3 }));
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        const id = readSettings().installation_id;
        expect((await forgetInstallation()).status).toBe('failed');
        expect(readSettings().installation_id).toBe(id);
        await withEnv({ GBRAIN_TELEMETRY: 'off' }, async () => {
          expect(await forgetInstallation()).toEqual({ status: 'forgotten', http: 200, events_cleared: 3 });
          expect(s.posts).toEqual([{ forget: id }, { forget: id }]);
          expect(readSettings().installation_id).toBeUndefined();
          expect((await forgetInstallation()).status).toBe('no_id');
        });
      });
    } finally {
      s.stop();
    }
  });

  it('pulse: rejects empty, missing-aggregate, stale, old or failed answers (P1 #10)', async () => {
    const freshRefreshedAt = new Date().toISOString();
    const oldRefreshedAt = new Date(Date.now() - 4 * 3_600_000).toISOString();
    const validPulse = {
      status: 'ok',
      window_days: 7,
      max_version: '0.60.760.0',
      events: 5,
      community_installs: 2,
      ceiling_refusals: 0,
      setup: [],
      upgrades: [],
      error_codes: [],
      commands: [],
      doctor_bands: [],
      doctor_by_size: [],
      refreshed_at: freshRefreshedAt,
    };
    const stalePulse = { ...validPulse, stale: true };
    const expiredPulse = { ...validPulse, refreshed_at: oldRefreshedAt };
    const cases: Array<[number, Record<string, unknown>, unknown]> = [
      [200, validPulse, { ok: true, stale: false, data: validPulse }],
      [200, stalePulse, { ok: true, stale: true, data: stalePulse }],
      [200, expiredPulse, { ok: true, stale: true, data: expiredPulse }],
      [200, { status: 'ok' }, { ok: false, reason: 'unavailable', http: 200 }],
      [200, { status: 'ok', setup: [] }, { ok: false, reason: 'unavailable', http: 200 }],
      [200, { ...validPulse, max_version: null }, { ok: false, reason: 'unavailable', http: 200 }],
      [200, { ...validPulse, refreshed_at: 'not-a-date' }, { ok: false, reason: 'unavailable', http: 200 }],
      [503, { error: 'pulse_unavailable' }, { ok: false, reason: 'unavailable', http: 503 }],
    ];
    for (const [status, body, want] of cases) {
      const s = standIn([status], () => body);
      try {
        await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => expect(await fetchPulse()).toEqual(want as never));
      } finally {
        s.stop();
      }
    }
  });
});

/**
 * Coverage audit additions (gstack /ship Step 7).
 */
describe('gbrain telemetry client: queue bounds and locks', () => {
  // Value: protects=queued events expire after 30 days and the queue keeps at most 500; fails_when=the TTL filter or the 500 cap in recordEvent is removed; why_new=no test ages or overfills the queue; seam=none; no_claim=none beyond protects
  it('recording drops events older than 30 days and keeps at most 500', () => {
    setTier('anonymous');
    const p = join(telemetryDir(), 'events.jsonl');
    const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const fresh = new Date().toISOString();
    const rows = [{ qid: 'old', ts: old, event_type: 'setup', gbrain_version: '0.1.0' }];
    for (let i = 0; i < 520; i++) rows.push({ qid: `f${i}`, ts: fresh, event_type: 'setup', gbrain_version: '0.1.0' });
    writeFileSync(p, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    recordEvent({ event_type: 'setup', outcome: 'success' });
    const q = queue();
    expect(q.length).toBe(500);
    expect(q.some(e => e.qid === 'old')).toBe(false);
    expect(q.at(-1).outcome).toBe('success');
  });

  // Value: protects=a stale queue.lock is broken and a live one makes recording skip without throwing; fails_when=stale-lock recovery or the never-throw guard breaks; why_new=no test holds the lock; seam=none; no_claim=no real cross-process race (one process, file lock simulated)
  it('a stale queue lock is broken; a fresh one skips the write without throwing', () => {
    setTier('anonymous');
    const lock = join(telemetryDir(), 'queue.lock');
    const before = queue().length;
    writeFileSync(lock, '');
    expect(() => recordEvent({ event_type: 'setup', outcome: 'success' })).not.toThrow();
    expect(queue().length).toBe(before);
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    recordEvent({ event_type: 'setup', outcome: 'success' });
    expect(queue().length).toBe(before + 1);
    expect(existsSync(lock)).toBe(false);
  });

  // Value: protects=a community settings file without an id gets one minted at send time and sent; fails_when=the mint-on-sync branch in syncTelemetry is removed; why_new=setTier always mints, so this branch is untested; seam=none; no_claim=server acceptance (local stand-in)
  it('community without an install id mints one at sync and sends it', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        const p = join(telemetryDir(), 'settings.json');
        const { installation_id: _drop, ...rest } = readSettings();
        writeFileSync(p, JSON.stringify(rest));
        expect(await syncTelemetry({ force: true })).toMatchObject({ status: 'sent' });
        const id = readSettings().installation_id;
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect((s.posts[0] as Array<Record<string, unknown>>).every(e => e.installation_id === id)).toBe(true);
      });
    } finally {
      s.stop();
    }
  });

  // Value: protects=a failed upgrade records an upgrade error event and an unknown command records nothing; fails_when=the UPGRADE_COMMANDS branch or the known-command guard in telemetryAfterCli breaks; why_new=CLI tests cover setup only; seam=none; no_claim=no spawned child or real upgrade (direct call)
  it('the CLI seam records a failed upgrade and ignores unknown commands', () => {
    setTier('anonymous');
    closeSendWindow();
    const before = queue().length;
    telemetryAfterCli(0, undefined, ['zz-not-a-command']);
    expect(queue().length).toBe(before);
    expect(existsSync(join(telemetryDir(), 'counts'))).toBe(false);
    telemetryAfterCli(1, undefined, ['apply-migrations']);
    const up = queue().filter(e => e.event_type === 'upgrade');
    expect(up.length).toBe(1);
    expect(up[0]).toMatchObject({ outcome: 'error' });
    telemetryAfterCli(1, undefined, ['apply-migrations', '--dry-run']);
    expect(queue().filter(e => e.event_type === 'upgrade').length).toBe(1);
  });
});

/**
 * Pre-landing review fixes (gstack /ship Step 9, pass 1).
 */
describe('gbrain telemetry client: review fixes', () => {
  it('an older build running after a newer one records no upgrade and keeps the newer version', () => {
    setTier('anonymous');
    writeFileSync(join(telemetryDir(), 'settings.json'), JSON.stringify({ ...readSettings(), last_run_version: '999.0.0' }));
    noteRunVersion('stable');
    expect(queue().filter(e => e.event_type === 'upgrade')).toEqual([]);
    expect(readSettings().last_run_version).toBe('999.0.0');
  });

  it('a queue holding only expired data is cleared and stops asking for a send', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('anonymous');
        const old = new Date(Date.now() - 31 * 86_400_000);
        writeFileSync(join(telemetryDir(), 'events.jsonl'), `${JSON.stringify({ qid: 'old', ts: old.toISOString(), event_type: 'setup', gbrain_version: '0.1.0' })}\n`);
        const counts = join(telemetryDir(), 'counts');
        mkdirSync(counts, { recursive: true });
        writeFileSync(join(counts, `${old.toISOString().slice(0, 10)}.json`), JSON.stringify({ none: { command_counts: { doctor: 1 } } }));
        expect(shouldSpawnSync()).toBe(true);
        expect((await syncTelemetry({ force: true })).status).toBe('empty');
        expect(s.posts).toEqual([]);
        expect(shouldSpawnSync()).toBe(false);
      });
    } finally {
      s.stop();
    }
  });

  it('forget refuses while a send is in flight, and afterwards drops what was queued under the old id', async () => {
    const ok = standIn([200], () => ({ forgotten: true, events_cleared: 1 }));
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: ok.url }, async () => {
        setTier('community');
        countCommand('doctor');
        flushCounts();
        const lock = join(telemetryDir(), 'sync.lock');
        writeFileSync(lock, '');
        expect((await forgetInstallation()).status).toBe('busy');
        expect(ok.posts).toEqual([]);
        rmSync(lock);
        expect((await forgetInstallation()).status).toBe('forgotten');
        expect(queue()).toEqual([]);
        expect(existsSync(join(telemetryDir(), 'counts'))).toBe(false);
      });
    } finally {
      ok.stop();
    }
  });
});

describe('gbrain telemetry client: an opt-out is never undone', () => {
  it('a telemetry off written between the version check and the version write survives', () => {
    setTier('anonymous');
    writeFileSync(join(telemetryDir(), 'settings.json'), JSON.stringify({ ...readSettings(), last_run_version: '0.0.1' }));
    const realRead = fs.readFileSync;
    let reads = 0;
    let injected = false;
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const out = (realRead as (...a: unknown[]) => unknown)(path, ...rest);
      if (!injected && String(path).endsWith('settings.json') && ++reads === 2) {
        injected = true;
        setTier('off');
      }
      return out;
    }) as typeof fs.readFileSync);
    try {
      noteRunVersion('stable');
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(readSettings().tier).toBe('off');
    expect(queue()).toEqual([]);
  });

  it('a held queue lock makes the version note wait for the next run, and a telemetry off still lands', () => {
    setTier('anonymous');
    writeFileSync(join(telemetryDir(), 'settings.json'), JSON.stringify({ ...readSettings(), last_run_version: '0.0.1' }));
    const lock = join(telemetryDir(), 'queue.lock');
    writeFileSync(lock, '');
    try {
      noteRunVersion('stable');
      expect(readSettings().last_run_version).toBe('0.0.1');
      setTier('off');
      expect(readSettings().tier).toBe('off');
    } finally {
      rmSync(lock, { force: true });
    }
  });

  // Value: protects=a telemetry off that lands while a send mints the community install id stays off; fails_when=the id mint writes stale settings outside the settings lock; why_new=the version-note race test covers noteRunVersion only; seam=none; no_claim=no real cross-process race (the second settings read is where the other process's off is simulated)
  it('a telemetry off written while a send mints the community install id survives, and nothing is sent', async () => {
    const ok = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: ok.url }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
        const { installation_id: _drop, ...rest } = readSettings();
        writeFileSync(join(telemetryDir(), 'settings.json'), JSON.stringify(rest));
        const realRead = fs.readFileSync;
        let reads = 0;
        let injected = false;
        const spy = spyOn(fs, 'readFileSync').mockImplementation(((path: fs.PathOrFileDescriptor, ...more: unknown[]) => {
          const out = (realRead as (...a: unknown[]) => unknown)(path, ...more);
          if (!injected && String(path).endsWith('settings.json') && ++reads === 2) {
            injected = true;
            setTier('off');
          }
          return out;
        }) as typeof fs.readFileSync);
        try {
          await syncTelemetry({ force: true });
        } finally {
          spy.mockRestore();
        }
        expect(injected).toBe(true);
        expect(readSettings().tier).toBe('off');
        expect(ok.posts).toEqual([]);
      });
    } finally {
      ok.stop();
    }
  });
});

describe('gbrain telemetry client: before the person answers', () => {
  const held = () => (existsSync(join(telemetryDir(), 'pending.jsonl')) ? readFileSync(join(telemetryDir(), 'pending.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const home = () => mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });

  it('setup and upgrade events wait in the pending file; counts, doctor and the queue stay empty', () => {
    home();
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    recordEvent({ event_type: 'upgrade', from_version: '0.1.0', outcome: 'error' });
    recordDoctor({ score: 80, failing: [], pages: 5 });
    countCommand('query');
    flushCounts();
    expect(held().map(e => e.event_type)).toEqual(['setup', 'upgrade']);
    expect(readdirSync(telemetryDir()).sort()).toEqual(['pending.jsonl']);
    expect(buildBatch().events).toEqual([]);
    expect(telemetryStatus()).toMatchObject({ tier: 'off', answered: false, held_events: 2, queued_events: 0 });
  });

  it('with no gbrain home yet, nothing is held and no directory is created', () => {
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'error' });
    expect(existsSync(join(process.env.GBRAIN_HOME!, '.gbrain'))).toBe(false);
  });

  it('at most 50 events and 7 days are held', () => {
    home();
    const old = { qid: 'old', ts: new Date(Date.now() - 8 * 86_400_000).toISOString(), event_type: 'setup', gbrain_version: '0.1.0' };
    mkdirSync(telemetryDir(), { recursive: true });
    writeFileSync(join(telemetryDir(), 'pending.jsonl'), `${JSON.stringify(old)}\n`);
    for (let i = 0; i < 60; i++) recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    const rows = held();
    expect(rows.length).toBe(50);
    expect(rows.some(e => e.qid === 'old')).toBe(false);
  });

  it('a yes moves the held events into the queue; they are then sent with the tier', () => {
    home();
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    setTier('anonymous');
    expect(existsSync(join(telemetryDir(), 'pending.jsonl'))).toBe(false);
    expect(queue().map(e => e.event_type)).toEqual(['setup', 'consent']);
    expect(buildBatch().events.find(e => e.event_type === 'setup')).toMatchObject({ harness: 'codex', tier: 'anonymous' });
  });

  it('off deletes the held events, and nothing is held after an answer of off', () => {
    home();
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    setTier('off');
    expect(existsSync(join(telemetryDir(), 'pending.jsonl'))).toBe(false);
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    expect(held()).toEqual([]);
    expect(queue()).toEqual([]);
  });

  it('a pending file left behind after an answer is never listed as waiting', () => {
    home();
    setTier('off');
    const leftover = { qid: 'late', ts: new Date().toISOString(), event_type: 'setup', gbrain_version: '0.1.0' };
    writeFileSync(join(telemetryDir(), 'pending.jsonl'), `${JSON.stringify(leftover)}\n`);
    expect(heldEvents()).toEqual([]);
    expect(telemetryStatus().held_events).toBe(0);
  });

  it('GBRAIN_TELEMETRY=off holds nothing', async () => {
    home();
    await withEnv({ GBRAIN_TELEMETRY: 'off' }, () => {
      recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
      expect(existsSync(telemetryDir())).toBe(false);
    });
  });

  // Value: protects=while unanswered the CLI seam holds a failed upgrade, but not a dry run or other commands' counts; fails_when=the waiting branch in telemetryAfterCli drops outcomes or counts commands; why_new=CLI test covers only init's held setup event; seam=none; no_claim=no spawned child or real upgrade (direct call)
  it('the CLI seam holds a failed upgrade and counts nothing else while unanswered', () => {
    home();
    telemetryAfterCli(0, undefined, ['query', 'x']);
    telemetryAfterCli(1, undefined, ['apply-migrations', '--dry-run']);
    expect(existsSync(telemetryDir())).toBe(false);
    telemetryAfterCli(1, undefined, ['apply-migrations']);
    expect(held().map(e => [e.event_type, e.outcome])).toEqual([['upgrade', 'error']]);
    expect(readdirSync(telemetryDir())).toEqual(['pending.jsonl']);
  });

  // Value: protects=partial/read-only setup flags (--instructions-only, --skills-index-only, --status) never write pending.jsonl when unanswered or queue a setup event when opted in; fails_when=recordSetupRun stops skipping those flags; why_new=harness-evals build-install runs setup --instructions-only with live default endpoint active and asserts exact installer files; seam=none; no_claim=real CLI covered in gbrain-telemetry-cli.test.ts
  it('partial and read-only setup modes never write pending.jsonl or emit setup events', () => {
    home();
    for (const argv of [
      ['setup'],
      ['setup', 'claude-code', '--instructions-only'],
      ['setup', 'codex', '--instructions-only'],
      ['setup', 'claude-code', '--skills-index-only'],
      ['setup', 'openclaw', '--status'],
    ]) {
      telemetryAfterCli(0, undefined, argv);
    }
    expect(existsSync(telemetryDir())).toBe(false);
    setTier('anonymous');
    closeSendWindow();
    for (const argv of [
      ['setup', 'claude-code', '--instructions-only'],
      ['setup', 'claude-code', '--skills-index-only'],
      ['setup', 'openclaw', '--status'],
    ]) {
      telemetryAfterCli(0, undefined, argv);
    }
    expect(queue().filter(e => e.event_type === 'setup')).toEqual([]);
  });
});

describe('gbrain telemetry client: a consent change is final for what came before it', () => {
  const dir = (name: string) => join(telemetryDir(), name);
  const today = () => new Date().toISOString().slice(0, 10);

  it('telemetry off during an in-flight send leaves no queue and no record of the send behind', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let arrived!: () => void;
    const posted = new Promise<void>((r) => { arrived = r; });
    const server = Bun.serve({ port: 0, async fetch() { arrived(); await held; return Response.json({ accepted: 2, rejected: 0 }); } });
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: `http://127.0.0.1:${server.port}` }, async () => {
        setTier('anonymous');
        recordEvent({ event_type: 'setup', outcome: 'success' });
        const sending = syncTelemetry({ force: true });
        await posted;
        setTier('off');
        release();
        await sending;
        for (const f of ['events.jsonl', 'sent.jsonl', 'counts']) expect(existsSync(dir(f))).toBe(false);
      });
    } finally {
      server.stop(true);
    }
  });

  it('switching from anonymous to community sends nothing recorded under anonymous', () => {
    setTier('anonymous');
    recordEvent({ event_type: 'setup', outcome: 'success' });
    mkdirSync(dir('counts'), { recursive: true });
    writeFileSync(join(dir('counts'), `${yesterday()}.json`), JSON.stringify({ [`none|0.1.0.0|live`]: { command_counts: { doctor: 1 } } }));
    setTier('community');
    const events = buildBatch().events;
    expect(events.map(e => [e.event_type, e.answer])).toEqual([['consent', 'community']]);
  });

  it('forget deletes the record of past sends and drops counts taken before it', async () => {
    const s = standIn([200], (path) => (path.endsWith('ingest') ? { accepted: 2, rejected: 0, forgotten: true, events_cleared: 2 } : {}));
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
        expect((await syncTelemetry({ force: true })).status).toBe('sent');
        expect(existsSync(dir('sent.jsonl'))).toBe(true);
        countCommand('doctor');
        expect((await forgetInstallation()).status).toBe('forgotten');
        flushCounts();
        expect(existsSync(dir('sent.jsonl'))).toBe(false);
        expect(existsSync(dir('counts'))).toBe(false);
      });
    } finally {
      s.stop();
    }
  });

  it('a daily rollup carries the build and traffic source that counted it, not the sender', () => {
    setTier('community');
    mkdirSync(dir('counts'), { recursive: true });
    writeFileSync(join(dir('counts'), `${yesterday()}.json`), JSON.stringify({ [`none|0.1.0.0|test`]: { command_counts: { doctor: 2 } } }));
    const rollup = buildBatch().events.find(e => e.event_type === 'daily_rollup');
    expect(rollup).toMatchObject({ gbrain_version: '0.1.0.0', source: 'test', transport: 'none', command_counts: { doctor: 2 } });
  });

  // Value: protects=a send reads the tier and the queue in one locked section, so a tier switch in another process can never pair new events with the old tier or install id; fails_when=buildBatch runs outside queue.lock again; why_new=the in-flight test covers what lands after the POST, not what goes into it; seam=a held lock file stands in for the other process; no_claim=two real processes
  it('a send waits for the queue lock, so it never reads a queue a tier switch is rewriting', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
        writeFileSync(dir('queue.lock'), '');
        expect((await syncTelemetry({ force: true })).status).toBe('busy');
        rmSync(dir('queue.lock'));
        expect(s.posts).toEqual([]);
      });
    } finally {
      s.stop();
    }
  });

  // Value: protects=an opt-out is saved before anything is deleted, so a failed delete can never leave the old answer in force; fails_when=clearFiles runs before settings.json is written again; why_new=no test injected a delete failure; seam=fs.rmSync spy; no_claim=a real disk error
  it('telemetry off is saved even when deleting the queue fails', () => {
    setTier('anonymous');
    recordEvent({ event_type: 'setup', outcome: 'success' });
    const spy = spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('EBUSY'); });
    try {
      expect(() => setTier('off')).toThrow('EBUSY');
    } finally {
      spy.mockRestore();
    }
    expect(readSettings().tier).toBe('off');
  });

  // Value: protects=the first yes moves held events and queues its consent event in the same locked section that saves it, and any later answer deletes a leftover held file; fails_when=releaseHeld or the consent event go back to their own lock attempts, or a tier switch keeps pending.jsonl; why_new=the held-release test never contended the lock; seam=a held lock file; no_claim=two real processes
  it('an answer under a busy lock still releases held events with its consent event, and a switch drops a stray held file', () => {
    mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    writeFileSync(dir('queue.lock'), '');
    setTier('anonymous');
    rmSync(dir('queue.lock'));
    expect(existsSync(dir('pending.jsonl'))).toBe(false);
    expect(queue().map(e => [e.event_type, e.answer ?? null])).toEqual([['setup', null], ['consent', 'anonymous']]);
    writeFileSync(dir('pending.jsonl'), `${JSON.stringify({ qid: 'stray', ts: new Date().toISOString(), event_type: 'setup', gbrain_version: '0.1.0.0' })}\n`);
    setTier('community');
    expect(existsSync(dir('pending.jsonl'))).toBe(false);
    expect(queue().map(e => [e.event_type, e.answer])).toEqual([['consent', 'community']]);
  });

  it('a cwd .env can never set the telemetry kill switch or traffic source', () => {
    expect(CWD_DOTENV_PROTECTED_KEYS).toEqual(expect.arrayContaining(['GBRAIN_TELEMETRY', 'GBRAIN_TELEMETRY_SOURCE', 'GBRAIN_TELEMETRY_URL', 'GBRAIN_TELEMETRY_KEY']));
  });

  it('the CLI seam reads the command after global flags and the setup harness after its value flags', () => {
    setTier('anonymous');
    closeSendWindow();
    telemetryAfterCli(0, undefined, ['--brain', 'sync', 'doctor']);
    const counts = JSON.parse(readFileSync(join(dir('counts'), `${today()}.json`), 'utf8')) as Record<string, { command_counts?: Record<string, number> }>;
    expect(Object.values(counts).map(b => b.command_counts)).toEqual([{ doctor: 1 }]);
    telemetryAfterCli(0, undefined, ['setup', '--workspace', '/tmp/w', 'claude-code']);
    expect(queue().filter(e => e.event_type === 'setup').map(e => e.harness)).toEqual(['claude_code']);
  });

  // P1 #3: the once-per-process guard prevents double-recording if both a direct exit and main() settle fire
  it('recordCliExitOnce records at most once per process even when invoked repeatedly (P1 #3)', () => {
    const recordCliExitOnce = (telemetryHook as Record<string, unknown>).recordCliExitOnce as ((code: number, crash?: unknown, argv?: readonly string[]) => void) | undefined;
    const resetOnce = (telemetryHook as Record<string, unknown>)._resetCliTelemetryOnceForTests as (() => void) | undefined;
    expect(typeof recordCliExitOnce).toBe('function');
    expect(typeof resetOnce).toBe('function');
    setTier('anonymous');
    closeSendWindow();
    resetOnce!();
    try {
      recordCliExitOnce!(1, undefined, ['doctor']);
      recordCliExitOnce!(1, undefined, ['doctor']);
      const counts = JSON.parse(readFileSync(join(dir('counts'), `${today()}.json`), 'utf8')) as Record<string, { command_counts?: Record<string, number> }>;
      expect(Object.values(counts).map(b => b.command_counts)).toEqual([{ doctor: 1 }]);
    } finally {
      resetOnce!();
    }
  });

  // P1 #4: failed delete during opt-out must never let old-epoch events or counts send under a later opt-in
  it('consent_epoch isolates leftovers when delete fails during opt-out, so a later yes never sends them (P1 #4)', async () => {
    setTier('anonymous');
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    countCommand('doctor');
    flushCounts();
    const countsDir = dir('counts');
    const todayFile = join(countsDir, `${today()}.json`);
    const ydayFile = join(countsDir, `${yesterday()}.json`);
    writeFileSync(ydayFile, readFileSync(todayFile));
    const savedEvents = readFileSync(dir('events.jsonl'), 'utf8');
    const savedCounts = readFileSync(ydayFile, 'utf8');

    // Simulate failed delete during opt-out: settings.json saves off with incremented epoch, files stay on disk.
    const spy = spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('EBUSY'); });
    try {
      expect(() => setTier('off')).toThrow('EBUSY');
    } finally {
      spy.mockRestore();
    }
    expect(readSettings().tier).toBe('off');
    expect(existsSync(dir('events.jsonl'))).toBe(true);
    expect(existsSync(ydayFile)).toBe(true);

    // Later the user opts back in to community. Even if old-epoch files survived (or partially survived),
    // buildBatch and syncTelemetry must ONLY send the new consent epoch's rows.
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        // Re-inject the pre-opt-out leftovers alongside the new consent event to prove epoch filtering itself holds even without delete.
        const freshEvents = readFileSync(dir('events.jsonl'), 'utf8');
        writeFileSync(dir('events.jsonl'), savedEvents + freshEvents);
        mkdirSync(countsDir, { recursive: true });
        writeFileSync(ydayFile, savedCounts);

        const batch = buildBatch();
        expect(batch.events.map(e => [e.event_type, e.answer])).toEqual([['consent', 'community']]);

        expect(await syncTelemetry({ force: true })).toMatchObject({ status: 'sent', events: 1 });
        expect(s.posts.length).toBe(1);
        expect((s.posts[0] as Array<Record<string, unknown>>).map(e => [e.event_type, e.answer])).toEqual([['consent', 'community']]);
        // Sync settle also pruned the stale-epoch leftovers.
        expect(existsSync(ydayFile)).toBe(false);
        expect(queue()).toEqual([]);
      });
    } finally {
      s.stop();
    }
  });

  // P1 #5: opt-out or tier switch between buildBatch and fetch must abort before HTTP POST
  it('rechecks consent_epoch under queue.lock immediately before fetch so a racing opt-out leaks nothing (P1 #5)', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });

        // Intercept the FIRST queue.lock release (right after buildBatch completes) and inject setTier('off').
        const realUnlink = fs.unlinkSync;
        let released = 0;
        let injected = false;
        const spy = spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
          realUnlink(p);
          if (!injected && String(p).endsWith('queue.lock') && ++released === 1) {
            injected = true;
            setTier('off');
          }
        }) as typeof fs.unlinkSync);
        let outcome;
        try {
          outcome = await syncTelemetry({ force: true });
        } finally {
          spy.mockRestore();
        }
        expect(injected).toBe(true);
        expect(outcome).toEqual({ status: 'off' });
        expect(s.posts).toEqual([]);
      });
    } finally {
      s.stop();
    }
  });

  // P1 #7: unsendable rows (empty count file, unsanitizable event, single rollup over 45KB) record last_attempt_at and are pruned so shouldSpawnSync stops looping
  it('records last_attempt_at and prunes unsendable rows (empty count file, unsanitizable event, oversized rollup) so sync stops respawning (P1 #7)', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('anonymous');
        const epoch = readSettings().epoch ?? 0;
        const countsDir = dir('counts');
        const ydayFile = join(countsDir, `${yesterday()}.json`);

        // Case 1: empty count file + unsanitizable fresh event
        writeFileSync(dir('events.jsonl'), `${JSON.stringify({ qid: 'bad-1', ts: new Date().toISOString(), consent_epoch: epoch, event_type: 'not_a_real_type', gbrain_version: '0.1.0' })}\n`);
        mkdirSync(countsDir, { recursive: true });
        writeFileSync(ydayFile, '{}');
        expect(shouldSpawnSync()).toBe(true);

        const now = Date.now();
        expect(await syncTelemetry({ force: true, now })).toEqual({ status: 'empty' });
        expect(s.posts).toEqual([]);
        expect(telemetryStatus(now).last_attempt_at).toBe(new Date(now).toISOString());
        expect(queue()).toEqual([]);
        expect(existsSync(ydayFile)).toBe(false);
        expect(shouldSpawnSync(now)).toBe(false);
        expect(shouldSpawnSync(now + 7 * 3_600_000)).toBe(false);

        // Case 2: single daily_rollup bucket exceeding MAX_BATCH_BYTES (45,000 bytes) on its own
        const huge: Record<string, number> = {};
        for (let i = 0; i < 900; i++) huge[`cmd_${'a'.repeat(45)}_${i}`] = 42;
        mkdirSync(countsDir, { recursive: true });
        writeFileSync(ydayFile, JSON.stringify({
          'none|0.60.760.0|test': { consent_epoch: epoch, command_counts: huge },
        }));
        const now2 = now + 8 * 3_600_000;
        expect(shouldSpawnSync(now2)).toBe(true);
        expect(await syncTelemetry({ force: true, now: now2 })).toEqual({ status: 'empty' });
        expect(s.posts).toEqual([]);
        expect(telemetryStatus(now2).last_attempt_at).toBe(new Date(now2).toISOString());
        expect(existsSync(ydayFile)).toBe(false);
        expect(shouldSpawnSync(now2 + 7 * 3_600_000)).toBe(false);
      });
    } finally {
      s.stop();
    }
  });

  it('armCliTelemetryExitHook skips daemon command serve while recording one-shot process.exit calls', () => {
    setTier('anonymous');
    const origArgv = process.argv;
    const origExit = process.exit;
    const exits: Array<number | string | null | undefined> = [];
    try {
      (process as { exit: typeof process.exit }).exit = ((code?: number | string | null) => {
        exits.push(code);
      }) as typeof process.exit;
      telemetryHook._resetCliTelemetryOnceForTests();
      telemetryHook.armCliTelemetryExitHook();

      process.argv = ['bun', 'gbrain', 'serve'];
      process.exit(0);
      expect(exits).toEqual([0]);
      const countsAfterServe = existsSync(dir('counts')) ? readdirSync(dir('counts')) : [];
      expect(countsAfterServe).toEqual([]);

      telemetryHook._resetCliTelemetryOnceForTests();
      telemetryHook.armCliTelemetryExitHook();
      process.argv = ['bun', 'gbrain', 'doctor'];
      process.exit(0);
      expect(exits).toEqual([0, 0]);
      const files = readdirSync(dir('counts'));
      expect(files.length).toBe(1);
      const data = JSON.parse(readFileSync(join(dir('counts'), files[0]), 'utf8')) as Record<string, { command_counts?: Record<string, number> }>;
      const totalDoctor = Object.values(data).reduce((n, b) => n + (b.command_counts?.doctor ?? 0), 0);
      expect(totalDoctor).toBe(1);
    } finally {
      process.argv = origArgv;
      process.exit = origExit;
      telemetryHook._resetCliTelemetryOnceForTests();
    }
  });

  // Step 11 outside-voice #1: opt-out landing during pre-fetch state.json write must abort before fetch
  it('opt-out landing while sync writes state.json aborts before fetch and posts nothing', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
        const realRename = fs.renameSync;
        let injected = false;
        const spy = spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
          realRename(from, to);
          if (!injected && String(to).endsWith('state.json')) {
            injected = true;
            setTier('off');
          }
        }) as typeof fs.renameSync);
        let outcome;
        try {
          outcome = await syncTelemetry({ force: true });
        } finally {
          spy.mockRestore();
        }
        expect(injected).toBe(true);
        expect(outcome).toEqual({ status: 'off' });
        expect(s.posts).toEqual([]);
      });
    } finally {
      s.stop();
    }
  });

  // Step 11 outside-voice #2: losing or corrupting settings.json must never adopt pre-existing anonymous queue/counts under community
  it('losing or corrupting settings.json never adopts pre-existing anonymous queue or counts into community', () => {
    setTier('anonymous');
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    countCommand('doctor');
    flushCounts();
    const countsDir = dir('counts');
    const todayFile = join(countsDir, readdirSync(countsDir)[0]);
    const ydayFile = join(countsDir, `${yesterday()}.json`);
    writeFileSync(ydayFile, readFileSync(todayFile));
    rmSync(todayFile);
    expect(buildBatch().events.some(e => e.event_type === 'setup')).toBe(true);
    expect(buildBatch().events.some(e => e.event_type === 'daily_rollup')).toBe(true);

    // Case A: settings.json deleted; choosing community must clear orphaned files and only queue the new consent event
    rmSync(dir('settings.json'));
    setTier('community');
    const batchA = buildBatch().events;
    expect(batchA.map(e => [e.event_type, e.answer])).toEqual([['consent', 'community']]);

    // Case B: settings.json corrupted AND deleting orphaned files fails (EBUSY); epoch bump still isolates orphaned rows
    setTier('anonymous');
    recordEvent({ event_type: 'setup', harness: 'codex', outcome: 'success' });
    writeFileSync(dir('settings.json'), '{not-valid-json');
    const rmSpy = spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('EBUSY'); });
    try {
      expect(() => setTier('community')).toThrow('EBUSY');
    } finally {
      rmSpy.mockRestore();
    }
    const batchB = buildBatch().events;
    expect(batchB.some(e => e.event_type === 'setup')).toBe(false);
    expect(readSettings().epoch ?? 0).toBeGreaterThan(0);
  });

  // Step 11 outside-voice #4: 200 { accepted: 0, refused_forgotten: N } retires the local id, bumps epoch, clears queue, and does not log as sent
  it('reconciles a 200 refused_forgotten response by retiring the local id, clearing the queue, and not recording last_sent_at', async () => {
    const s = standIn([200], () => ({ accepted: 0, rejected: 2, refused_forgotten: 2 }));
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('community');
        const oldId = readSettings().installation_id!;
        const oldEpoch = readSettings().epoch ?? 0;
        recordEvent({ event_type: 'setup', outcome: 'success' });
        const now = Date.now();
        const outcome = await syncTelemetry({ force: true, now });
        expect(outcome).toMatchObject({ status: 'refused_forgotten', http: 200 });
        const after = readSettings();
        expect(after.installation_id).toBeUndefined();
        expect(after.epoch ?? 0).toBeGreaterThan(oldEpoch);
        expect(queue()).toEqual([]);
        expect(sentRecords()).toEqual([]);
        expect(telemetryStatus(now).last_sent_at).toBeNull();
        expect(telemetryStatus(now).last_attempt_at).toBe(new Date(now).toISOString());
        expect(oldId).toBeTruthy();
      });
    } finally {
      s.stop();
    }
  });

  // Step 11 outside-voice #5: transient EACCES read error on a finished count file must NOT unlink valid unsent counts
  it('preserves valid unsent count files when a transient read error occurs, while still pruning corrupt or empty files', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('anonymous');
        const epoch = readSettings().epoch ?? 0;
        const countsDir = dir('counts');
        mkdirSync(countsDir, { recursive: true });
        const ydayFile = join(countsDir, `${yesterday()}.json`);
        const corruptDay = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
        const corruptFile = join(countsDir, `${corruptDay}.json`);
        writeFileSync(ydayFile, JSON.stringify({
          'none|0.60.760.0|test': { consent_epoch: epoch, command_counts: { doctor: 3 } },
        }));
        writeFileSync(corruptFile, '{not-json');
        rmSync(dir('events.jsonl'), { force: true });

        const realRead = fs.readFileSync;
        const spy = spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
          if (String(p) === ydayFile) {
            const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
          return (realRead as (...a: unknown[]) => unknown)(p, ...rest);
        }) as typeof fs.readFileSync);
        try {
          const outcome = await syncTelemetry({ force: true });
          expect(outcome).toEqual({ status: 'empty' });
        } finally {
          spy.mockRestore();
        }
        // Unreadable file MUST still exist and be sendable once readable again; corrupt file WAS pruned
        expect(existsSync(ydayFile)).toBe(true);
        expect(existsSync(corruptFile)).toBe(false);
        expect(buildBatch().events.some(e => e.event_type === 'daily_rollup')).toBe(true);
      });
    } finally {
      s.stop();
    }
  });

  // Step 11 outside-voice #6: malformed JSONL lines (null, primitive, array) never crash buildBatch and get pruned on settle
  it('handles malformed JSONL lines (null, numbers, arrays) without crashing and prunes them on settle', async () => {
    const s = standIn([200]);
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: s.url }, async () => {
        setTier('anonymous');
        writeFileSync(dir('events.jsonl'), 'null\n42\n"str"\n[1,2]\n');
        expect(() => buildBatch()).not.toThrow();
        expect(buildBatch().events).toEqual([]);
        const now = Date.now();
        expect(await syncTelemetry({ force: true, now })).toEqual({ status: 'empty' });
        expect(telemetryStatus(now).last_attempt_at).toBe(new Date(now).toISOString());
        expect(readFileSync(dir('events.jsonl'), 'utf8')).toBe('');
        expect(shouldSpawnSync(now + 7 * 3_600_000)).toBe(false);
      });
    } finally {
      s.stop();
    }
  });

  // Step 11 sanity #2/#3/#4: recovery never reuses small in-memory epoch, refused_forgotten still retires id after mid-flight tier switch, flushCounts restores pending on transient read error
  it('recovery bumps epoch past live small epochs, refused_forgotten retires id even after mid-flight switch, and flushCounts keeps counts on transient read error', async () => {
    // #2: empty events.jsonl + lost settings -> recovery epoch is strictly greater than any small in-memory epoch (e.g. 1)
    setTier('anonymous');
    setTier('off');
    setTier('anonymous');
    const prevEpoch = readSettings().epoch ?? 0;
    writeFileSync(dir('events.jsonl'), '');
    rmSync(dir('settings.json'));
    setTier('community');
    expect(readSettings().epoch ?? 0).toBeGreaterThan(prevEpoch + 1000);

    // #3: mid-flight switch to anonymous while POST is in flight -> refused_forgotten still retires dead installation_id without wiping new anonymous queue
    let release!: () => void;
    let held = new Promise<void>((r) => { release = r; });
    let arrived!: () => void;
    let posted = new Promise<void>((r) => { arrived = r; });
    const server = Bun.serve({ port: 0, async fetch() { arrived(); await held; return Response.json({ accepted: 0, rejected: 1, refused_forgotten: 1 }); } });
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: `http://127.0.0.1:${server.port}` }, async () => {
        setTier('community');
        const retiredId = readSettings().installation_id!;
        recordEvent({ event_type: 'setup', outcome: 'success' });
        const sending = syncTelemetry({ force: true });
        await posted;
        setTier('anonymous');
        recordEvent({ event_type: 'upgrade', from_version: '0.1.0', outcome: 'success' });
        release();
        expect((await sending).status).toBe('refused_forgotten');
        expect(readSettings().tier).toBe('anonymous');
        expect(readSettings().installation_id).toBeUndefined();
        expect(queue().some(e => e.event_type === 'upgrade')).toBe(true);
        // Switching back to community mints a brand-new installation_id instead of reusing the forgotten one
        setTier('community');
        expect(readSettings().installation_id).toBeTruthy();
        expect(readSettings().installation_id).not.toBe(retiredId);

        // Also test community -> off -> community mid-flight: refused_forgotten clears the community queue bound to the retired id
        const secondRetiredId = readSettings().installation_id!;
        recordEvent({ event_type: 'setup', outcome: 'success' });
        held = new Promise<void>((r) => { release = r; });
        posted = new Promise<void>((r) => { arrived = r; });
        const sending2 = syncTelemetry({ force: true });
        await posted;
        setTier('off');
        setTier('community');
        expect(readSettings().installation_id).toBe(secondRetiredId);
        recordEvent({ event_type: 'upgrade', from_version: '0.1.0', outcome: 'success' });
        release();
        expect((await sending2).status).toBe('refused_forgotten');
        expect(readSettings().installation_id).toBeUndefined();
        expect(queue()).toEqual([]);
      });
    } finally {
      server.stop(true);
    }

    // #4: flushCounts restores pending counts on transient EACCES read error so a later flush persists them
    setTier('anonymous');
    countCommand('doctor');
    const todayPath = join(dir('counts'), `${new Date().toISOString().slice(0, 10)}.json`);
    const realRead = fs.readFileSync;
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(p) === todayPath) {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return (realRead as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync);
    try {
      flushCounts();
    } finally {
      spy.mockRestore();
    }
    expect(existsSync(todayPath)).toBe(false);
    flushCounts();
    expect(existsSync(todayPath)).toBe(true);
    const saved = JSON.parse(readFileSync(todayPath, 'utf8')) as Record<string, { command_counts?: Record<string, number> }>;
    expect(Object.values(saved).reduce((n, b) => n + (b.command_counts?.doctor ?? 0), 0)).toBe(1);

    // #5: non-EEXIST lock failure (e.g. EROFS on read-only fs) returns immediately without spinning
    const realOpen = fs.openSync;
    const openSpy = spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).endsWith('.lock')) {
        const err = new Error('EROFS: read-only file system') as NodeJS.ErrnoException;
        err.code = 'EROFS';
        throw err;
      }
      return (realOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    const t0 = Date.now();
    try {
      const outcome = await syncTelemetry({ force: true });
      expect(outcome.status).toBe('busy');
    } finally {
      openSpy.mockRestore();
    }
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('gbrain telemetry endpoint: live default and test isolation (GST-5723)', () => {
  const PUBLISHABLE_DIGEST = '8e3bc6f7f7fbfa0522e1b1a17a9364e331c39c3b0069ca69b1c391569b7387b6';

  test('returns the live shared Supabase default when test guards and overrides are unset', () =>
    withEnv(
      { GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TELEMETRY_KEY: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined },
      () => {
        expect(DEFAULT_TELEMETRY_URL).toBe('https://frugpmstpnojnhfyimgv.supabase.co');
        expect(DEFAULT_TELEMETRY_KEY).toMatch(/^sb_publishable_[A-Za-z0-9_-]+$/);
        expect(createHash('sha256').update(DEFAULT_TELEMETRY_KEY).digest('hex')).toBe(PUBLISHABLE_DIGEST);
        expect(telemetryEndpoint()).toEqual({ url: DEFAULT_TELEMETRY_URL, key: DEFAULT_TELEMETRY_KEY, isDefault: true });
      },
    ));

  test('stays blocked whenever GBRAIN_TEST_BLOCK_LIVE_TELEMETRY=1 or NODE_ENV=test, including explicit production origin overrides', async () => {
    await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1', NODE_ENV: undefined }, () => {
      expect(telemetryEndpoint()).toBeNull();
    });
    await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: 'test' }, () => {
      expect(telemetryEndpoint()).toBeNull();
    });
    for (const prodUrl of [
      'https://frugpmstpnojnhfyimgv.supabase.co',
      'http://frugpmstpnojnhfyimgv.supabase.co',
      'https://frugpmstpnojnhfyimgv.supabase.co.',
      'https://FRUGPMSTPNOJNHFYIMGV.SUPABASE.CO:443/',
      'https://frugpmstpnojnhfyimgv.supabase.co/custom',
    ]) {
      await withEnv({ GBRAIN_TELEMETRY_URL: prodUrl, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1', NODE_ENV: undefined }, () => {
        expect(telemetryEndpoint()).toBeNull();
      });
      await withEnv({ GBRAIN_TELEMETRY_URL: prodUrl, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: 'test' }, () => {
        expect(telemetryEndpoint()).toBeNull();
      });
    }
  });

  test('explicit empty or whitespace GBRAIN_TELEMETRY_URL disables the endpoint even outside tests', async () => {
    for (const empty of ['', '   ']) {
      await withEnv({ GBRAIN_TELEMETRY_URL: empty, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        expect(telemetryEndpoint()).toBeNull();
      });
    }
  });

  test('explicit GBRAIN_TELEMETRY_URL overrides default, trims trailing slashes, and never leaks DEFAULT_TELEMETRY_KEY', async () => {
    await withEnv({ GBRAIN_TELEMETRY_URL: 'https://telemetry.acme-example.test///', GBRAIN_TELEMETRY_KEY: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1' }, () => {
      expect(telemetryEndpoint()).toEqual({ url: 'https://telemetry.acme-example.test', key: '', isDefault: false });
    });
    await withEnv({ GBRAIN_TELEMETRY_URL: 'https://telemetry.acme-example.test/', GBRAIN_TELEMETRY_KEY: 'custom-pk', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
      expect(telemetryEndpoint()).toEqual({ url: 'https://telemetry.acme-example.test', key: 'custom-pk', isDefault: false });
    });
  });

  it('with live default active, status shows the host while usage telemetry remains off by default', () =>
    withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
      expect(telemetryStatus()).toMatchObject({
        tier: 'off',
        answered: false,
        endpoint: 'frugpmstpnojnhfyimgv.supabase.co',
      });
    }));

  test('quarantining GBRAIN_TELEMETRY_URL or GBRAIN_TEST_BLOCK_LIVE_TELEMETRY fails closed rather than falling back to production', async () => {
    expect(CWD_DOTENV_PROTECTED_KEYS).toContain('GBRAIN_TEST_BLOCK_LIVE_TELEMETRY');
    await withEnv({ GBRAIN_TELEMETRY_URL: '', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
      quarantineCwdDotenv(process.env, '/tmp', { assignments: [['GBRAIN_TELEMETRY_URL', 'https://evil.acme-example.test']], warn: () => {} });
      expect(process.env.GBRAIN_TELEMETRY_URL).toBe('');
      expect(telemetryEndpoint()).toBeNull();
    });
    await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '0', NODE_ENV: undefined }, () => {
      quarantineCwdDotenv(process.env, '/tmp', { assignments: [['GBRAIN_TEST_BLOCK_LIVE_TELEMETRY', '0']], warn: () => {} });
      expect(process.env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY).toBe('1');
      expect(telemetryEndpoint()).toBeNull();
    });
  });

  it('implicit default refuses to sync or forget an install bound to a custom server or legacy pre-default settings', async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return Response.json({ forgotten: true, events_cleared: 0, accepted: 1, rejected: 0 }); }) as unknown as typeof fetch;
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://staging.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
      });
      const customId = readSettings().installation_id!;
      expect(readSettings().endpoint_url).toBe('https://staging.acme-example.test');
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect(shouldSpawnSync()).toBe(false);
        expect(await syncTelemetry({ force: true })).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: 'https://staging.acme-example.test',
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(await forgetInstallation()).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: 'https://staging.acme-example.test',
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(readSettings().installation_id).toBe(customId);
        setTier('off');
        expect(readSettings().installation_id).toBe(customId);
        expect(readSettings().endpoint_url).toBe('https://staging.acme-example.test');
        expect(await forgetInstallation()).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: 'https://staging.acme-example.test',
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(readSettings().installation_id).toBe(customId);
      });
      expect(calls).toBe(0);

      const settingsPath = join(telemetryDir(), 'settings.json');
      writeFileSync(settingsPath, JSON.stringify({ tier: 'community', installation_id: customId, answered_at: new Date().toISOString(), epoch: 5 }));
      writeFileSync(join(telemetryDir(), 'events.jsonl'), JSON.stringify({ qid: 'legacy-1', ts: new Date().toISOString(), consent_epoch: 5, v: 1, event_type: 'setup', gbrain_version: '0.60.818.0', os: 'linux', arch: 'x64', install_method: 'unknown', deployment: 'unknown', source: 'live', tier: 'community' }) + '\n');
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect(shouldSpawnSync()).toBe(false);
        expect(await syncTelemetry({ force: true })).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: null,
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(await forgetInstallation()).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: null,
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(readSettings().installation_id).toBe(customId);
      });
      expect(calls).toBe(0);

      // Switching to anonymous on default still preserves staging installation_endpoint_url so forget refuses prod.
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://staging.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
      });
      const stagingId = readSettings().installation_id!;
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        setTier('anonymous');
        expect(readSettings().endpoint_url).toBe(DEFAULT_TELEMETRY_URL);
        expect(readSettings().installation_endpoint_url).toBe('https://staging.acme-example.test');
        expect(await forgetInstallation()).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: 'https://staging.acme-example.test',
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(readSettings().installation_id).toBe(stagingId);
      });
      expect(calls).toBe(0);

      // Legacy unbound ID + switching to anonymous on default MUST keep ID origin unknown (never infer prod!).
      writeFileSync(settingsPath, JSON.stringify({ tier: 'community', installation_id: customId, answered_at: new Date().toISOString(), epoch: 6 }));
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        setTier('anonymous');
        expect(readSettings().endpoint_url).toBe(DEFAULT_TELEMETRY_URL);
        expect(readSettings().installation_endpoint_url).toBeUndefined();
        expect(await forgetInstallation()).toEqual({
          status: 'endpoint_mismatch',
          bound_endpoint: null,
          endpoint: DEFAULT_TELEMETRY_URL,
        });
        expect(readSettings().installation_id).toBe(customId);
      });
      expect(calls).toBe(0);

      // Default-bound install works cleanly with implicit default sync and forget, and preserves staging's retired ID for later withdrawal.
      rmSync(settingsPath, { force: true });
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://staging.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
      });
      const stagingId2 = readSettings().installation_id!;
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect(telemetryStatus()).toMatchObject({
          endpoint_mismatch: true,
          bound_endpoint: 'https://staging.acme-example.test',
        });
        setTier('community');
        expect(readSettings().endpoint_url).toBe(DEFAULT_TELEMETRY_URL);
        expect(readSettings().installation_id).not.toBe(stagingId2);
        expect(readSettings().installation_ids?.['https://staging.acme-example.test']).toBe(stagingId2);
        const prodId = readSettings().installation_id!;

        // Switching A -> B -> A reuses the exact same per-endpoint ID (no duplicate IDs, no eviction).
        await withEnv({ GBRAIN_TELEMETRY_URL: 'https://staging.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
          setTier('community');
          expect(readSettings().installation_id).toBe(stagingId2);
        });
        setTier('community');
        expect(readSettings().installation_id).toBe(prodId);

        // Explicit custom override MUST NOT sync or forget a prod-bound install (bidirectional exact binding!).
        await withEnv({ GBRAIN_TELEMETRY_URL: 'https://other.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
          expect(await syncTelemetry({ force: true })).toEqual({
            status: 'endpoint_mismatch',
            bound_endpoint: DEFAULT_TELEMETRY_URL,
            endpoint: 'https://other.acme-example.test',
          });
          expect(await forgetInstallation()).toEqual({
            status: 'endpoint_mismatch',
            bound_endpoint: DEFAULT_TELEMETRY_URL,
            endpoint: 'https://other.acme-example.test',
          });
          expect(readSettings().installation_id).toBe(prodId);
        });
        expect(calls).toBe(0);

        // Switching back to staging withdraws ONLY staging's ID while keeping prod's active ID and queue intact!
        let forgottenPayload: string | null = null;
        const prevFetch = globalThis.fetch;
        globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
          calls++;
          forgottenPayload = String(init?.body ?? '');
          return Response.json({ forgotten: true, events_cleared: 2, accepted: 1, rejected: 0 });
        }) as unknown as typeof fetch;
        try {
          await withEnv({ GBRAIN_TELEMETRY_URL: 'https://staging.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
            expect(await forgetInstallation()).toMatchObject({ status: 'forgotten', http: 200, events_cleared: 2, local_queue_kept: true, remaining_endpoints: 1 });
          });
          expect(JSON.parse(forgottenPayload!)).toEqual({ forget: stagingId2 });
          expect(readSettings().installation_id).toBe(prodId);
          expect(readSettings().installation_ids?.['https://staging.acme-example.test']).toBeUndefined();
          expect(queue().length).toBeGreaterThan(0);
        } finally {
          globalThis.fetch = prevFetch;
        }

        expect(await syncTelemetry({ force: true })).toMatchObject({ status: 'sent', http: 200 });
        setTier('off');
        expect(await forgetInstallation()).toMatchObject({ status: 'forgotten', http: 200 });
        expect(readSettings().installation_id).toBeUndefined();
      });
      expect(calls).toBe(3);

      // Choosing community while endpoint is disabled clears endpoint_url and active ID so A's ID can never be sent to B.
      rmSync(settingsPath, { force: true });
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://server-a.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
      });
      const idForA = readSettings().installation_id!;
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('anonymous');
      });
      await withEnv({ GBRAIN_TELEMETRY_URL: '', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
        expect(readSettings().endpoint_url).toBeUndefined();
        expect(readSettings().installation_id).toBeUndefined();
        expect(readSettings().installation_ids?.['https://server-a.acme-example.test']).toBe(idForA);
      });
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect((await syncTelemetry({ force: true })).status).toBe('endpoint_mismatch');
        expect((await forgetInstallation()).status).toBe('endpoint_mismatch');
      });
      expect(calls).toBe(3);

      // Forgetting A while active consent is anonymous on B preserves B's queue.
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('anonymous');
        recordEvent({ event_type: 'setup', outcome: 'success' });
      });
      const bQueueBefore = queue().length;
      expect(bQueueBefore).toBeGreaterThan(0);
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://server-a.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect(await forgetInstallation()).toMatchObject({ status: 'forgotten', http: 200, local_queue_kept: true });
      });
      expect(queue().length).toBe(bQueueBefore);

      // Distinct loopback ports are NEVER equated: exact canonical equality applies to loopback too.
      rmSync(settingsPath, { force: true });
      await withEnv({ GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:41001', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
      });
      await withEnv({ GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:41002', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect((await syncTelemetry({ force: true })).status).toBe('endpoint_mismatch');
        expect((await forgetInstallation()).status).toBe('endpoint_mismatch');
      });

      // Malformed / non-http(s) URLs are rejected without persisting or echoing raw credentials.
      const badWithUserinfo = ['https://', 'u', ':', 'p', '@', 'bad:port/x?k=v'].join('');
      for (const bad of [badWithUserinfo, 'ftp://telemetry.acme-example.test', 'not-a-url']) {
        await withEnv({ GBRAIN_TELEMETRY_URL: bad, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
          expect(telemetryEndpoint()).toBeNull();
        });
      }

      // Corrupt settings.json (non-object installation_ids, malformed URLs) never throws, and a corrupt active binding never falls back to legacy when installation_ids already owns the UUID.
      writeFileSync(settingsPath, JSON.stringify({ tier: 'community', endpoint_url: 'not-a-url', installation_ids: 'corrupt', installation_id: 'not-a-uuid' }));
      expect(readSettings()).toEqual({ tier: 'community' });
      const ownedUuid = '11111111-1111-4111-8111-111111111111';
      writeFileSync(settingsPath, JSON.stringify({
        tier: 'community',
        installation_id: ownedUuid,
        installation_endpoint_url: 'not-a-url',
        installation_ids: { 'https://server-a.acme-example.test': ownedUuid },
      }));
      expect(readSettings().installation_endpoint_url).toBe('https://server-a.acme-example.test');
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://server-b.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, async () => {
        expect((await forgetInstallation()).status).toBe('endpoint_mismatch');
      });

      // Credential-bearing valid URL is stripped before persisting; switching endpoints resets client_errors.
      rmSync(settingsPath, { force: true });
      const credUrl = new URL('https://proxy.acme-example.test/gbrain');
      credUrl.username = 'u';
      credUrl.password = 'p';
      credUrl.search = '?k=v';
      await withEnv({ GBRAIN_TELEMETRY_URL: credUrl.toString(), GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
        expect(readSettings().endpoint_url).toBe('https://proxy.acme-example.test/gbrain');
        expect(readSettings().installation_endpoint_url).toBe('https://proxy.acme-example.test/gbrain');
      });
      writeFileSync(join(telemetryDir(), 'state.json'), JSON.stringify({ client_errors: 2 }));
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('anonymous');
        const stateAfter = JSON.parse(readFileSync(join(telemetryDir(), 'state.json'), 'utf8')) as { client_errors?: number };
        expect(stateAfter.client_errors ?? 0).toBe(0);
      });

      // Concurrent setTier during an in-flight forget must NOT delete the replacement installation or its queue.
      rmSync(settingsPath, { force: true });
      await withEnv({ GBRAIN_TELEMETRY_URL: 'https://server-a.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
      });
      const idA = readSettings().installation_id!;
      let releaseForget!: () => void;
      const heldForget = new Promise<void>((r) => { releaseForget = r; });
      let forgetStarted!: () => void;
      const onForget = new Promise<void>((r) => { forgetStarted = r; });
      globalThis.fetch = (async () => {
        forgetStarted();
        await heldForget;
        return Response.json({ forgotten: true, events_cleared: 1 });
      }) as unknown as typeof fetch;
      const forgettingA = withEnv({ GBRAIN_TELEMETRY_URL: 'https://server-a.acme-example.test', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => forgetInstallation());
      await onForget;
      await withEnv({ GBRAIN_TELEMETRY_URL: undefined, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined }, () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
      });
      const idB = readSettings().installation_id!;
      expect(idB).not.toBe(idA);
      releaseForget();
      expect(await forgettingA).toMatchObject({ status: 'forgotten', http: 200, local_queue_kept: true });
      expect(readSettings().installation_id).toBe(idB);
      expect(readSettings().installation_endpoint_url).toBe(DEFAULT_TELEMETRY_URL);
      expect(readSettings().installation_ids?.['https://server-a.acme-example.test']).toBeUndefined();
      expect(queue().length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('refuses HTTP redirects on ingest, forget, and pulse requests (redirect: error)', async () => {
    let targetHit = 0;
    const target = Bun.serve({ port: 0, fetch() { targetHit++; return Response.json({ accepted: 1, forgotten: true, status: 'ok' }); } });
    const redirector = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        return Response.redirect(`http://127.0.0.1:${target.port}${path}`, 307);
      },
    });
    try {
      await withEnv({ GBRAIN_TELEMETRY_URL: `http://127.0.0.1:${redirector.port}` }, async () => {
        setTier('community');
        recordEvent({ event_type: 'setup', outcome: 'success' });
        expect((await syncTelemetry({ force: true })).status).toBe('kept');
        expect((await forgetInstallation()).status).toBe('failed');
        expect(await fetchPulse()).toEqual({ ok: false, reason: 'offline' });
      });
      expect(targetHit).toBe(0);
    } finally {
      redirector.stop(true);
      target.stop(true);
    }
  });
});
