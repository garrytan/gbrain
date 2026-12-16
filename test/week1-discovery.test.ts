import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { withEnv } from './helpers/with-env.ts';
import {
  WEEK1_NOTICE_CODE,
  dismissWeek1Discovery,
  hasMachineOutputFlag,
  maybeEmitWeek1Discovery,
  readWeek1CachedFeatureIds,
  recordWeek1FeatureSnapshot,
  recordWeek1OnboardingStopped,
  snoozeWeek1Discovery,
  syncWeek1ReceiptMetadata,
  week1DiscoveryStatus,
} from '../src/core/onboard/week1-discovery.ts';
import { setNoticeMuted } from '../src/core/notice-ledger.ts';
import { MUTEABLE_NOTICE_CODES } from '../src/core/ops/notices.ts';
import { NOTICE_CODES, CODES } from '../src/core/error-registry.ts';
import { BACKUP_STATUS_SCHEMA_VERSION, saveBackupStatus } from '../src/core/backup/status-file.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.parse('2026-12-16T12:00:00Z');
const REPO_ROOT = join(import.meta.dir, '..');

let tmpHome: string;

function humanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    GBRAIN_FORCE_WEEK1_DISCOVERY: '1',
    GBRAIN_HOME: tmpHome,
    PATH: process.env.PATH,
    HOME: tmpHome,
    ...extra,
  };
}

function seedUnusedFeatures(now = BASE_NOW, ids = ['zero-links', 'zero-timeline', 'no-sync']): void {
  recordWeek1FeatureSnapshot(
    ids.map(id => ({ id })),
    { brainId: 'host', now },
  );
}

const inTmpHome = <T>(fn: () => T | Promise<T>) => withEnv({ GBRAIN_HOME: tmpHome }, fn);

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-week1-test-'));
});

afterEach(() => {
  try {
    chmodSync(join(tmpHome, '.gbrain', 'notices', 'week1-discovery'), 0o700);
  } catch { /* ignore */ }
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('WEEK1-282641 contextual discovery after a week', () => {
  test('week1_discovery is registered in NOTICE_CODES and MUTEABLE_NOTICE_CODES, and refusal codes in CODES', () => inTmpHome(() => {
    expect(NOTICE_CODES.week1_discovery.kind).toBe('coaching');
    expect(MUTEABLE_NOTICE_CODES).toContain(WEEK1_NOTICE_CODE);
    expect(CODES.week1_snooze_exhausted.class).toBe('caller');
    expect(CODES.week1_already_dismissed.class).toBe('caller');
  }));

  test('age gate: silent before 7d, emits once at >=7d with 2-3 unused features + canonical guides + controls', () => inTmpHome(() => {
    const installAt = new Date(BASE_NOW - 6 * DAY_MS).toISOString();
    syncWeek1ReceiptMetadata({ installCreatedAt: installAt, brainId: 'host', cfg: null });
    seedUnusedFeatures(BASE_NOW);

    const chunks: string[] = [];
    expect(maybeEmitWeek1Discovery('query', ['query', 'test'], {
      now: BASE_NOW,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => chunks.push(c),
    })).toBe(false);
    expect(chunks).toHaveLength(0);

    const day7 = BASE_NOW + DAY_MS;
    expect(maybeEmitWeek1Discovery('query', ['query', 'test'], {
      now: day7,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => chunks.push(c),
    })).toBe(true);
    expect(chunks).toHaveLength(1);
    const out = chunks[0]!;
    expect(out).toContain("You've been using GBrain for a week — 3 unused features that fit your setup:");
    expect(out).toContain('gbrain extract links');
    expect(out).toContain('https://github.com/garrytan/gbrain/blob/main/docs/guides/graph-ranking.md');
    expect(out).toContain('gbrain extract timeline');
    expect(out).toContain('gbrain sources add <id> --path <path> && gbrain sync --source <id>');
    expect(out).toContain('gbrain notices week1 dismiss');
    expect(out).toContain('gbrain notices week1 later');
    expect(out).toContain('gbrain notices mute week1_discovery');

    expect(maybeEmitWeek1Discovery('query', ['query', 'test'], {
      now: day7 + 60_000,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => chunks.push(c),
    })).toBe(false);
    expect(chunks).toHaveLength(1);
  }));

  test('upgrading long-time user with only first_seen_at gets accurate non-age-claiming headline (Opus M1)', () => inTmpHome(() => {
    seedUnusedFeatures(BASE_NOW);
    const chunks: string[] = [];
    expect(maybeEmitWeek1Discovery('query', ['query', 'hi'], {
      now: BASE_NOW,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => chunks.push(c),
    })).toBe(false);

    expect(maybeEmitWeek1Discovery('query', ['query', 'hi'], {
      now: BASE_NOW + 7 * DAY_MS,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => chunks.push(c),
    })).toBe(true);
    expect(chunks[0]).toContain('3 unused GBrain features that fit your setup:');
    expect(chunks[0]).not.toContain("You've been using GBrain for a week");
  }));

  test('feature cache: 14d freshness window, feature-offers decline filter, MCP cache fallback, and cold 1-line fallback (F2/H1)', () => inTmpHome(() => {
    const installAt = new Date(BASE_NOW - 10 * DAY_MS).toISOString();
    syncWeek1ReceiptMetadata({ installCreatedAt: installAt, brainId: 'host', cfg: null });

    const coldChunks: string[] = [];
    expect(maybeEmitWeek1Discovery('query', ['query', 'hi'], {
      now: BASE_NOW,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => coldChunks.push(c),
    })).toBe(true);
    expect(coldChunks[0]).toContain("You've been using GBrain for a week — run `gbrain features`");

    seedUnusedFeatures(BASE_NOW - 10 * DAY_MS, ['zero-links', 'zero-timeline', 'no-sync']);
    expect(readWeek1CachedFeatureIds('host', BASE_NOW)).toEqual(['zero-links', 'zero-timeline', 'no-sync']);

    mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
    writeFileSync(
      join(tmpHome, '.gbrain', 'feature-offers.json'),
      JSON.stringify({ lastVersion: '1.0', lastScan: '', declined: { 'no-sync': { at: '2026-12-10', version: '1.0' } }, accepted: {} }),
    );
    expect(readWeek1CachedFeatureIds('host', BASE_NOW)).toEqual(['zero-links', 'zero-timeline']);

    expect(readWeek1CachedFeatureIds('host', BASE_NOW + 5 * DAY_MS)).toBeNull();
  }));

  test('fresh cache with <2 unused features stays silent (already adopted)', () => inTmpHome(() => {
    syncWeek1ReceiptMetadata({ installCreatedAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(), brainId: 'host', cfg: null });
    seedUnusedFeatures(BASE_NOW, ['zero-links']);
    const chunks: string[] = [];
    expect(maybeEmitWeek1Discovery('query', ['query', 'hi'], {
      now: BASE_NOW,
      env: humanEnv(),
      stderrIsTTY: true,
      stdoutIsTTY: true,
      brainId: 'host',
      cfg: null,
      write: c => chunks.push(c),
    })).toBe(false);
    expect(chunks).toHaveLength(0);
  }));

  test('dismiss (idempotent), later (snooze once +7d then structured refusal), mute, and onboarding off mirror', () => inTmpHome(() => {
    syncWeek1ReceiptMetadata({ installCreatedAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(), brainId: 'host', cfg: null });
    seedUnusedFeatures(BASE_NOW);

    const chunks: string[] = [];
    expect(maybeEmitWeek1Discovery('query', ['query', 'x'], {
      now: BASE_NOW, env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true, brainId: 'host', cfg: null, write: c => chunks.push(c),
    })).toBe(true);

    const snooze1 = snoozeWeek1Discovery({ now: BASE_NOW, brainId: 'host', cfg: null });
    expect(snooze1.ok).toBe(true);

    const snooze2 = snoozeWeek1Discovery({ now: BASE_NOW + 1000, brainId: 'host', cfg: null });
    expect(snooze2.ok).toBe(false);
    if (!snooze2.ok) {
      expect(snooze2.code).toBe('week1_snooze_exhausted');
      expect(snooze2.exitCode).toBe(2);
      expect(snooze2.side_effect).toBe('none');
      expect(snooze2.fix_command).toBe('gbrain notices week1 dismiss');
    }

    expect(maybeEmitWeek1Discovery('query', ['query', 'x'], {
      now: BASE_NOW + 6 * DAY_MS, env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true, brainId: 'host', cfg: null, write: c => chunks.push(c),
    })).toBe(false);

    seedUnusedFeatures(BASE_NOW + 7 * DAY_MS);
    expect(maybeEmitWeek1Discovery('query', ['query', 'x'], {
      now: BASE_NOW + 7 * DAY_MS, env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true, brainId: 'host', cfg: null, write: c => chunks.push(c),
    })).toBe(true);
    expect(chunks).toHaveLength(2);

    expect(maybeEmitWeek1Discovery('query', ['query', 'x'], {
      now: BASE_NOW + 8 * DAY_MS, env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true, brainId: 'host', cfg: null, write: c => chunks.push(c),
    })).toBe(false);

    const d1 = dismissWeek1Discovery({ now: BASE_NOW + 8 * DAY_MS, brainId: 'host', cfg: null });
    const d2 = dismissWeek1Discovery({ now: BASE_NOW + 8 * DAY_MS + 1000, brainId: 'host', cfg: null });
    expect(d1.ok && d1.action === 'dismiss' && d1.already).toBe(false);
    expect(d2.ok && d2.action === 'dismiss' && d2.already).toBe(true);

    const snoozeAfterDismiss = snoozeWeek1Discovery({ now: BASE_NOW + 9 * DAY_MS, brainId: 'host', cfg: null });
    expect(snoozeAfterDismiss.ok).toBe(false);
    if (!snoozeAfterDismiss.ok) expect(snoozeAfterDismiss.code).toBe('week1_already_dismissed');
  }));

  test('mute via notice-ledger and onboarding off mirror both suppress eligibility', () => inTmpHome(() => {
    syncWeek1ReceiptMetadata({ installCreatedAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(), brainId: 'host', cfg: null });
    seedUnusedFeatures(BASE_NOW);
    expect(week1DiscoveryStatus({ now: BASE_NOW, brainId: 'host', cfg: null }).eligible).toBe(true);

    setNoticeMuted(WEEK1_NOTICE_CODE, true);
    const stMuted = week1DiscoveryStatus({ now: BASE_NOW, brainId: 'host', cfg: null });
    expect(stMuted.eligible).toBe(false);
    expect(stMuted.reason).toBe('muted');
    expect(maybeEmitWeek1Discovery('query', ['query', 'x'], {
      now: BASE_NOW, env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true, brainId: 'host', cfg: null,
    })).toBe(false);

    setNoticeMuted(WEEK1_NOTICE_CODE, false);
    recordWeek1OnboardingStopped({ brainId: 'host', cfg: null });
    const stStopped = week1DiscoveryStatus({ now: BASE_NOW, brainId: 'host', cfg: null });
    expect(stStopped.eligible).toBe(false);
    expect(stStopped.reason).toBe('onboarding_off');
  }));

  test('personal-host guard: non-host mounted brain never inherits host backup maturity; shared & thin-client suppressed (F2b/F6)', () => inTmpHome(() => {
    saveBackupStatus({
      schema_version: BACKUP_STATUS_SCHEMA_VERSION,
      checked_at: new Date(BASE_NOW).toISOString(),
      gbrain_version: '0.60.0.0',
      interval_days: 30,
      computed_by: 'cli',
      overall: 'ok',
      totals: { assets: 1, no_remote: 0, unpushed: 0, failing: 0, recoverable_repos: 1, pages_at_risk: 0 },
      assets: [],
      maturity: { items: 50, since: new Date(BASE_NOW - 20 * DAY_MS).toISOString() },
    });
    seedUnusedFeatures(BASE_NOW);

    const mounted = week1DiscoveryStatus({ now: BASE_NOW, brainId: 'team-acme', cfg: null });
    expect(mounted.eligible).toBe(false);
    expect(mounted.reason).toBe('non_host_brain');
    expect(mounted.age_source).toBeNull();

    const shared = week1DiscoveryStatus({ now: BASE_NOW, brainId: 'host', cfg: { access: { serves: 'several' } } as any });
    expect(shared.eligible).toBe(false);
    expect(shared.reason).toBe('shared_brain');

    const thin = week1DiscoveryStatus({ now: BASE_NOW, brainId: 'host', cfg: { remote_mcp: { mcp_url: 'https://example.com/mcp' } } as any });
    expect(thin.eligible).toBe(false);
    expect(thin.reason).toBe('thin_client');
  }));

  test('zero machine-output noise: flags, pipes, CI, agent markers, backup-nag anti-stacking, and skip-set commands (F8/M2/M3)', () => inTmpHome(() => {
    syncWeek1ReceiptMetadata({ installCreatedAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(), brainId: 'host', cfg: null });
    seedUnusedFeatures(BASE_NOW);

    expect(hasMachineOutputFlag(['query', '--json'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--json=true'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--format', 'json'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--format=json'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--ndjson'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--raw'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--progress-json'])).toBe(true);
    expect(hasMachineOutputFlag(['--tools-json'])).toBe(true);
    expect(hasMachineOutputFlag(['query', '--', '--json'])).toBe(false);

    const cases: Array<[string, string[], Parameters<typeof maybeEmitWeek1Discovery>[2]]> = [
      ['query', ['query', '--json'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', '--format', 'json'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: false }],
      ['query', ['query', 'a'], { env: humanEnv(), stderrIsTTY: false, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ CI: '1' }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ CLAUDECODE: '1' }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ CODEX_SANDBOX: '1' }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ GBRAIN_NO_ONBOARD_NUDGE: '1' }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ GBRAIN_NO_BANNER: '1' }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ GBRAIN_SKIP_STARTUP_HOOKS: '1' }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv({ GBRAIN_FORCE_WEEK1_DISCOVERY: undefined }), stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv(), quiet: true, stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv(), progressJson: true, stderrIsTTY: true, stdoutIsTTY: true }],
      ['query', ['query', 'a'], { env: humanEnv(), backupNagEmitted: true, stderrIsTTY: true, stdoutIsTTY: true }],
      ['serve', ['serve'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['features', ['features'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['notices', ['notices', 'list'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['init', ['init'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['setup', ['setup'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
      ['doctor', ['doctor'], { env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true }],
    ];

    for (const [cmd, argv, opts] of cases) {
      let wrote = false;
      expect(maybeEmitWeek1Discovery(cmd, argv, {
        ...opts, now: BASE_NOW, brainId: 'host', cfg: null, write: () => { wrote = true; },
      })).toBe(false);
      expect(wrote).toBe(false);
    }
  }));

  test('unwritable notice directory fails silent and emits zero times (F4)', () => inTmpHome(() => {
    syncWeek1ReceiptMetadata({ installCreatedAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(), brainId: 'host', cfg: null });
    seedUnusedFeatures(BASE_NOW);
    const dir = join(tmpHome, '.gbrain', 'notices', 'week1-discovery');
    chmodSync(dir, 0o500);
    let wrote = false;
    expect(maybeEmitWeek1Discovery('query', ['query', 'x'], {
      now: BASE_NOW, env: humanEnv(), stderrIsTTY: true, stdoutIsTTY: true, brainId: 'host', cfg: null, write: () => { wrote = true; },
    })).toBe(false);
    expect(wrote).toBe(false);
  }));

  test('CLI subprocess: engine-free notices week1 controls & mute succeed even with unusable DB path, and --json stdout stays clean (F1/F3/F5)', () => inTmpHome(() => {
    mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
    writeFileSync(join(tmpHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '/nonexistent/locked/pglite-dir' }));
    syncWeek1ReceiptMetadata({ installCreatedAt: new Date(BASE_NOW - 10 * DAY_MS).toISOString(), brainId: 'host', cfg: { engine: 'pglite', database_path: '/nonexistent/locked/pglite-dir' } as any });
    seedUnusedFeatures(BASE_NOW);

    const runCli = (args: string[]) => spawnSync('bun', ['run', 'src/cli.ts', ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, GBRAIN_HOME: tmpHome, HOME: tmpHome, NODE_ENV: 'production' },
      encoding: 'utf8',
    });

    const st = runCli(['notices', 'week1', 'status', '--json']);
    expect(st.status).toBe(0);
    expect(st.stderr).toBe('');
    expect(JSON.parse(st.stdout).notice_code).toBe('week1_discovery');

    const l1 = runCli(['notices', 'week1', 'later', '--json']);
    expect(l1.status).toBe(0);
    expect(l1.stderr).toBe('');
    expect(JSON.parse(l1.stdout).snooze_count).toBe(1);

    const l2 = runCli(['notices', 'week1', 'later', '--json']);
    expect(l2.status).toBe(2);
    const l2Doc = JSON.parse(l2.stdout);
    expect(l2Doc.code).toBe('week1_snooze_exhausted');
    expect(l2Doc.side_effect).toBe('none');

    const d1 = runCli(['notices', 'week1', 'dismiss', '--json']);
    expect(d1.status).toBe(0);
    expect(JSON.parse(d1.stdout).already).toBe(false);
    const d2 = runCli(['notices', 'week1', 'dismiss', '--json']);
    expect(d2.status).toBe(0);
    expect(JSON.parse(d2.stdout).already).toBe(true);

    const m = runCli(['notices', 'mute', 'week1_discovery', '--json']);
    expect(m.status).toBe(0);
    expect(m.stderr).toBe('');
    expect(JSON.parse(m.stdout).muted).toBe(true);
  }));
});
