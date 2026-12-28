/**
 * Doctor's model-picker warning (src/commands/doctor/checks/skill-resolver.ts routerProblem).
 *
 * 1. Protects: the daily_cap warning only while today's spend is near a cap
 *    above 0, a raise that config set accepts (at most 100), setup warnings
 *    only from the newest picker turn, and fixes a user can run on defaults.
 * 2. Fails when: doctor warns about yesterday's cap or a deliberate cap of 0,
 *    proposes a cap past the maximum, or keeps warning after a setup fix.
 * 3. Builds the doctor view by hand, or from a scratch home's config.json and
 *    lane log; no network.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillResolverCheck, skillResolverView, type SkillResolverRouterView } from '../src/commands/doctor/checks/skill-resolver.ts';
import { logsDir } from '../src/core/skills/resolver/paths.ts';
import { dailyLogFile, LANE_LOG, OPENCLAW_LOG, readRecentDailyLog } from '../src/core/skills/resolver/daily-log.ts';

const scratch: string[] = [];
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

const check = (router: Partial<SkillResolverRouterView>) => skillResolverCheck({ config: 'ok', harnesses: [], recent: { turns: 0, outcomes: {}, errors: {} },
  router: { turns: 1, picker: 0, fallbacks: {}, last: null, last_at: '2026-11-22T10:00:00.000Z', spent_usd: 0, cap_usd: 0.5, day: '2026-11-23', today: '2026-11-23', ...router } })!;

describe('doctor and the model picker', () => {
  test('a daily_cap fallback warns only while today\'s spend is near a cap above 0', () => {
    expect(check({ fallbacks: { daily_cap: 1 }, last: 'daily_cap', spent_usd: 0 }).status).toBe('ok');
    expect(check({ fallbacks: { daily_cap: 30 }, last: 'daily_cap', turns: 30, cap_usd: 0 }).status).toBe('ok');
    const c = check({ fallbacks: { daily_cap: 1 }, last: 'daily_cap', spent_usd: 0.45 });
    expect(c.status).toBe('warn');
    expect((c.details as any).code).toBe('skill_router_daily_cap');
    expect(c.fix?.argv).toEqual(['gbrain', 'config', 'set', 'skills.resolver.router_max_usd_per_day', '1']);
  });

  test('today\'s spend at or over a positive daily cap warns even without a recorded daily_cap refusal (#11112)', () => {
    const over = check({ turns: 2000, picker: 2000, fallbacks: {}, last: null, spent_usd: 1.10, cap_usd: 1.00 });
    expect(over.status).toBe('warn');
    expect((over.details as any).code).toBe('skill_router_daily_cap');
    expect(over.message).toContain('1.1000 of 1.00 USD');
    expect(over.fix?.argv).toEqual(['gbrain', 'config', 'set', 'skills.resolver.router_max_usd_per_day', '2']);

    const exact = check({ turns: 50, picker: 50, fallbacks: {}, last: null, spent_usd: 1.00, cap_usd: 1.00 });
    expect(exact.status).toBe('warn');
    expect((exact.details as any).code).toBe('skill_router_daily_cap');

    const atMax = check({ turns: 50, picker: 50, fallbacks: {}, last: null, spent_usd: 105, cap_usd: 100 });
    expect(atMax.status).toBe('warn');
    expect((atMax.details as any).code).toBe('skill_router_daily_cap');
    expect(atMax.fix?.actor).toBe('user');
    expect(atMax.fix?.argv).toBeUndefined();

    // Below-cap spend with no refusal stays ok, even above the 80% near-cap threshold.
    expect(check({ turns: 2000, picker: 2000, fallbacks: {}, last: null, spent_usd: 0.90, cap_usd: 1.00 }).status).toBe('ok');
    // Stale spend from a prior UTC day does not trigger today's cap warning.
    expect(check({ turns: 2000, picker: 2000, fallbacks: {}, last: null, spent_usd: 1.10, cap_usd: 1.00, day: '2026-11-22', today: '2026-11-23' }).status).toBe('ok');
    // Deliberate cap of 0 remains ok.
    expect(check({ turns: 10, picker: 0, fallbacks: {}, last: null, spent_usd: 0.10, cap_usd: 0 }).status).toBe('ok');
  });

  test('a cap below one call\'s largest cost warns while today\'s newest turn was refused, even with nothing spent', () => {
    const c = check({ turns: 20, fallbacks: { daily_cap: 20 }, last: 'daily_cap', last_at: '2026-11-23T09:00:00.000Z', spent_usd: 0, cap_usd: 0.1 });
    expect(c.status).toBe('warn');
    expect((c.details as any).code).toBe('skill_router_daily_cap');
    expect(c.message).toContain('largest cost');
    expect(c.fix?.user_message).toContain('largest cost');
    expect(c.fix?.user_message).not.toContain('spent');
  });

  test('a refusal counts as today\'s by the clock, not by a ledger day set ahead', () => {
    expect(check({ turns: 20, fallbacks: { daily_cap: 20 }, last: 'daily_cap', last_at: '2026-11-23T09:00:00.000Z', spent_usd: 0, cap_usd: 0.1, day: '2026-11-24' }).status).toBe('warn');
    expect(check({ turns: 20, fallbacks: { daily_cap: 20 }, last: 'daily_cap', last_at: '2026-11-22T23:00:00.000Z', spent_usd: 0, cap_usd: 0.1, day: '2026-11-22' }).status).toBe('ok');
  });

  test('the cap raise never passes the 100 USD maximum, and at the maximum there is nothing to run', () => {
    expect(check({ fallbacks: { daily_cap: 1 }, spent_usd: 80, cap_usd: 80 }).fix?.argv?.at(-1)).toBe('100');
    const top = check({ fallbacks: { daily_cap: 1 }, spent_usd: 100, cap_usd: 100 });
    expect(top.status).toBe('warn');
    expect(top.fix?.argv).toBeUndefined();
    expect(top.fix?.actor).toBe('user');
  });

  test('a setup fallback warns only while the newest picker turn still has it', () => {
    expect(check({ fallbacks: { missing_key: 1 }, last: null, turns: 2, picker: 1 }).status).toBe('ok');
    const c = check({ fallbacks: { missing_key: 1 }, last: 'missing_key' });
    expect((c.details as any).code).toBe('skill_router_missing_key');
    expect(c.fix?.argv).toBeUndefined();
    expect(c.fix?.user_message).toContain('router_fallback-missing_key');
  });

  test('the view skips turns that made no call and forgets the newest code once config.json changes', async () => {
    const h = mkdtempSync(join(tmpdir(), 'skrouter-doctor-'));
    scratch.push(h);
    const now = Date.now();
    const cfg = join(h, 'config.json');
    writeFileSync(cfg, JSON.stringify({ skills: { resolver: { router: true } } }));
    utimesSync(cfg, new Date(now - 7_200_000), new Date(now - 7_200_000));
    mkdirSync(logsDir(h), { recursive: true });
    const line = (ago: number, router: Record<string, unknown>) => JSON.stringify({ at: new Date(now - ago).toISOString(), harness: 'claude-code', event: 'UserPromptSubmit', outcome: 'shown', ms: 1, router });
    writeFileSync(join(logsDir(h), dailyLogFile(LANE_LOG, now)), [line(60_000 * 30, { by: 'words', code: 'missing_key', ms: 0 }), line(60_000, { by: 'words', ms: 0 })].join('\n') + '\n');
    const before = (await skillResolverView(h))!.router!;
    expect(before).toMatchObject({ turns: 1, last: 'missing_key' });
    utimesSync(cfg, new Date(now), new Date(now));
    expect((await skillResolverView(h))!.router!.last).toBeNull();
  });

  test('the fallback rate leaves daily_cap out and names a fix with no command', () => {
    expect(check({ turns: 20, picker: 0, fallbacks: { daily_cap: 20 }, cap_usd: 0 }).status).toBe('ok');
    const c = check({ turns: 20, picker: 10, fallbacks: { timeout: 10 }, last: 'timeout' });
    expect((c.details as any).code).toBe('skill_router_timeout');
    expect(c.fix?.argv).toBeUndefined();
  });

  test('an OpenClaw-only install with per_harness.openclaw.router on surfaces openclaw-<date>.jsonl picker fallbacks in doctor', async () => {
    const h = mkdtempSync(join(tmpdir(), 'skrouter-doctor-oc-'));
    scratch.push(h);
    const now = Date.now();
    const cfg = join(h, 'config.json');
    writeFileSync(cfg, JSON.stringify({ skills: { resolver: { per_harness: { openclaw: { router: true } } } } }));
    utimesSync(cfg, new Date(now - 7_200_000), new Date(now - 7_200_000));
    mkdirSync(logsDir(h), { recursive: true });
    const row = JSON.stringify({ at: new Date(now - 60_000).toISOString(), agent: 'main', outcome: 'no_match', ms: 4, router: { by: 'words', code: 'missing_key', ms: 1 } });
    writeFileSync(join(logsDir(h), dailyLogFile(OPENCLAW_LOG, now)), row + '\n');
    const view = await skillResolverView(h);
    expect(view?.router).toMatchObject({ turns: 1, picker: 0, fallbacks: { missing_key: 1 }, last: 'missing_key' });
    const result = skillResolverCheck(view)!;
    expect(result.status).toBe('warn');
    expect((result.details as any).code).toBe('skill_router_missing_key');
  });

  test('readRecentDailyLog performs a byte-bounded positional tail read on large uncapped OpenClaw logs', async () => {
    const h = mkdtempSync(join(tmpdir(), 'skrouter-doctor-tail-'));
    scratch.push(h);
    const now = Date.now();
    const cfg = join(h, 'config.json');
    writeFileSync(cfg, JSON.stringify({ skills: { resolver: { per_harness: { openclaw: { router: true } } } } }));
    utimesSync(cfg, new Date(now - 7_200_000), new Date(now - 7_200_000));
    mkdirSync(logsDir(h), { recursive: true });
    // Multi-byte UTF-8 filler (>2 MiB) followed by one valid router fallback row at the tail.
    const filler = '🎉'.repeat(550_000) + '\n';
    const tailRow = JSON.stringify({ at: new Date(now - 30_000).toISOString(), agent: 'main', outcome: 'no_match', ms: 4, router: { by: 'words', code: 'timeout', ms: 200 } }) + '\n';
    writeFileSync(join(logsDir(h), dailyLogFile(OPENCLAW_LOG, now)), filler + tailRow);
    const bounded = readRecentDailyLog(logsDir(h), OPENCLAW_LOG, 1024, now)!;
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(1024);
    expect(bounded).toContain('"code":"timeout"');
    const view = await skillResolverView(h);
    expect(view?.router).toMatchObject({ turns: 1, picker: 0, fallbacks: { timeout: 1 }, last: 'timeout' });
  });
});
