/**
 * gbrain telemetry through the real CLI: the command surface, and the privacy
 * invariant. A brain seeded with a canary string in page names, fact text,
 * provenance, a missing slug and a harness name runs init, remember, query,
 * get, doctor, a failing setup and more at community tier; no telemetry file
 * and no captured POST body may contain the canary.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { runCli } from './helpers/cli-spawn.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-telemetry-cli-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const CANARY = 'zqxcanary7';

function readAll(dir: string): string {
  let text = '';
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    text += `${name}\n`;
    text += statSync(p).isDirectory() ? readAll(p) : readFileSync(p, 'utf8');
  }
  return text;
}

describe('gbrain telemetry CLI', () => {
  test('status, the tiers and pulse without an endpoint', async () => {
    const home = join(ROOT, 'surface');
    const status = await runCli(['telemetry', '--json'], { home });
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ tier: 'off', answered: false, endpoint: null, search_telemetry: 'local_only' });
    const on = await runCli(['telemetry', 'anonymous', '--json'], { home });
    expect(JSON.parse(on.stdout)).toMatchObject({ tier: 'anonymous', installation_id: null });
    const pulse = await runCli(['telemetry', 'pulse', '--json'], { home });
    expect(pulse.exitCode).not.toBe(0);
    expect(JSON.parse(pulse.stdout)).toMatchObject({ code: 'telemetry_pulse_unavailable', stale: false });
    const off = await runCli(['telemetry', 'off'], { home });
    expect(off.stdout).toContain('Telemetry is off');
    expect(readdirSync(join(home, '.gbrain', 'telemetry')).sort()).toEqual(['settings.json']);
  }, 120_000);

  // Value: protects=an unknown telemetry subcommand exits non-zero with unknown_command and changes nothing; fails_when=the fallthrough is removed and it silently runs status; why_new=no CLI test passes a bad subcommand; seam=none; no_claim=none beyond protects
  test('an unknown subcommand fails with unknown_command', async () => {
    const home = join(ROOT, 'unknown');
    const r = await runCli(['telemetry', 'bogus', '--json'], { home });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('unknown_command');
  }, 120_000);

  test('privacy: no canary from a page, a fact, a slug, a harness or an error reaches the queue or the wire', async () => {
    const home = join(ROOT, 'canary');
    const posts: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === 'POST') posts.push(await req.text());
        return Response.json({ accepted: 1, rejected: 0 });
      },
    });
    const env = { GBRAIN_TELEMETRY_URL: `http://127.0.0.1:${server.port}` };
    try {
      expect((await runCli(['telemetry', 'community'], { home, env })).exitCode).toBe(0);
      const dir = join(home, '.gbrain', 'telemetry');
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ last_attempt_at: new Date().toISOString() }));
      const runs = [
        ['init', '--pglite', '--no-embedding'],
        ['remember', `the ${CANARY} project ships in May`, '--entity', `people/${CANARY}-example`, '--provenance', `told by ${CANARY} on a call`],
        ['query', `what does ${CANARY} ship`],
        ['search', CANARY],
        ['get', `${CANARY}-missing-page`],
        ['doctor', '--json'],
        ['setup', `${CANARY}harness`],
        ['errors', `${CANARY}_code`],
        [`${CANARY}-not-a-command`],
        ['stats'],
      ];
      for (const args of runs) await runCli(args, { home, env, timeoutMs: 90_000 });
      const counts = join(dir, 'counts');
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      for (const f of readdirSync(counts)) renameSync(join(counts, f), join(counts, `${yesterday}.json`));
      const queued = readAll(dir);
      expect(queued).toContain('"event_type":"setup"');
      expect(queued).toContain('"remember"');
      const sync = await runCli(['telemetry', 'sync', '--force', '--json'], { home, env });
      expect(JSON.parse(sync.stdout)).toMatchObject({ status: 'sent', http: 200 });
      expect(posts.length).toBe(1);
      const sent = JSON.parse(posts[0]) as Array<Record<string, unknown>>;
      expect(sent.some(e => e.event_type === 'daily_rollup')).toBe(true);
      expect(sent.some(e => e.event_type === 'doctor')).toBe(true);
      expect(sent.find(e => e.event_type === 'setup' && e.harness)).toMatchObject({ harness: 'other', outcome: 'error' });
      for (const text of [queued, readAll(dir), ...posts]) expect(text.toLowerCase()).not.toContain(CANARY);
    } finally {
      server.stop(true);
    }
  }, 600_000);

  test('without a telemetry address, init asks nothing about usage data', async () => {
    const home = join(ROOT, 'no-address');
    const init = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home, timeoutMs: 120_000 });
    expect(init.exitCode).toBe(0);
    const doc = JSON.parse(init.stdout) as { notices?: Array<{ decisions?: Array<{ id: string }> }> };
    expect((doc.notices ?? []).flatMap(n => n.decisions ?? []).map(d => d.id)).not.toContain('telemetry');
    const setup = await runCli(['setup', 'claude-code', '--instructions-only'], { home, env: { CLAUDE_CONFIG_DIR: join(home, 'claude') }, timeoutMs: 120_000 });
    expect(setup.exitCode).toBe(0);
    expect(existsSync(join(home, '.gbrain', 'telemetry'))).toBe(false);
  }, 240_000);

  test('telemetry takes one subcommand, so a flag value or a second word never picks a tier', async () => {
    const home = join(ROOT, 'two-words');
    for (const args of [['telemetry', '--source', 'community', 'off'], ['telemetry', 'community', 'off'], ['telemetry', '--source', 'community']]) {
      const r = await runCli([...args, '--json'], { home });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout + r.stderr).toContain('invalid_params');
    }
    expect(JSON.parse((await runCli(['telemetry', '--json'], { home })).stdout)).toMatchObject({ tier: 'off', answered: false });
  }, 120_000);

  test('with a telemetry address, init asks about usage data without answering it, holds its setup event, and a yes releases it', async () => {
    const home = join(ROOT, 'consent');
    const env = { GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9' };
    const init = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home, env, timeoutMs: 120_000 });
    expect(init.exitCode).toBe(0);
    const doc = JSON.parse(init.stdout) as { notices?: Array<{ decisions?: Array<{ id: string; default: string }> }> };
    const decision = (doc.notices ?? []).flatMap(n => n.decisions ?? []).find(d => d.id === 'telemetry');
    expect(decision).toMatchObject({ default: 'unanswered' });
    const dir = join(home, '.gbrain', 'telemetry');
    expect(readdirSync(dir)).toEqual(['pending.jsonl']);
    expect(readFileSync(join(dir, 'pending.jsonl'), 'utf8')).toContain('"step":"brain_create"');
    const status = JSON.parse((await runCli(['telemetry', '--json'], { home, env })).stdout);
    expect(status).toMatchObject({ tier: 'off', answered: false, held_events: 1 });
    await runCli(['telemetry', 'community'], { home, env });
    const show = JSON.parse((await runCli(['telemetry', 'show', '--json'], { home, env })).stdout) as { held_for_answer: unknown[]; next_send: Array<Record<string, unknown>> };
    expect(show.held_for_answer).toEqual([]);
    expect(show.next_send.map(e => e.event_type)).toEqual(['setup', 'consent']);
    await runCli(['doctor', '--only', 'connection', '--json'], { home, env, timeoutMs: 120_000 });
    const after = JSON.parse((await runCli(['telemetry', 'show', '--json'], { home, env })).stdout) as { next_send: Array<Record<string, unknown>> };
    expect(after.next_send.map(e => e.event_type)).toEqual(['setup', 'consent']);
  }, 240_000);

  // P1 #1: fresh setup with --yes offers the telemetry question, leaves telemetry unanswered, and never writes settings.json
  test('setup with --yes leaves telemetry unanswered and never writes settings.json (P1 #1)', async () => {
    const home = join(ROOT, 'yes-no-consent');
    const binDir = join(ROOT, 'yes-no-consent-bin');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const cliEntry = resolve(import.meta.dir, '..', 'src', 'cli.ts');
    const gbrainBin = join(binDir, 'gbrain');
    writeFileSync(gbrainBin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${cliEntry}' "$@"\n`);
    chmodSync(gbrainBin, 0o755);
    const env = { GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9', CLAUDE_CONFIG_DIR: join(home, '.claude') };
    // Fresh setup (no pre-created brain, no --instructions-only) so the real first-run consent bundle runs under --yes
    const setup = await runCli(['setup', 'claude-code', '--yes', '--gbrain-bin', gbrainBin, '--json'], { home, env, timeoutMs: 180_000 });
    expect(setup.exitCode).toBe(0);
    const setupDoc = JSON.parse(setup.stdout) as {
      notices?: Array<{ code?: string; user_message?: string; decisions?: Array<{ id?: string; default?: string; recommended?: string; options?: Array<{ id?: string; label?: string; argv?: string[] }> }> }>;
    };
    const firstRun = (setupDoc.notices ?? []).find(n => n.code === 'first_run_decisions');
    const telemetryDecision = firstRun?.decisions?.find(d => d.id === 'telemetry');
    expect(telemetryDecision).toBeDefined();
    expect(telemetryDecision?.default).toBe('unanswered');
    expect(telemetryDecision?.recommended).toBe('community');
    expect(telemetryDecision?.options?.map(o => o.id)).toEqual(['community', 'anonymous', 'off', 'unanswered']);
    expect(telemetryDecision?.options?.find(o => o.id === 'community')?.label).toContain('Help gbrain get better! (recommended)');
    expect(firstRun?.user_message).toContain('Help gbrain get better! (recommended)');
    expect(firstRun?.user_message).not.toContain('Nothing needs an answer now');
    expect(existsSync(join(home, '.gbrain', 'telemetry', 'settings.json'))).toBe(false);
    const status = JSON.parse((await runCli(['telemetry', '--json'], { home, env })).stdout) as { tier: string; answered: boolean };
    expect(status).toMatchObject({ tier: 'off', answered: false });
    const rejected = await runCli(['telemetry', 'anonymous', '--yes', '--json'], { home, env });
    expect(rejected.exitCode).not.toBe(0);
    expect(existsSync(join(home, '.gbrain', 'telemetry', 'settings.json'))).toBe(false);
    const stillOff = JSON.parse((await runCli(['telemetry', '--json'], { home, env })).stdout) as { tier: string; answered: boolean };
    expect(stillOff).toMatchObject({ tier: 'off', answered: false });
  }, 240_000);

  // P1 #3: failures exiting through process.exit or exitCliError record command outcome and error code once
  test('failures exiting via process.exit (init) and exitCliError (unknown flag) record once and respect GBRAIN_TELEMETRY=off (P1 #3)', async () => {
    const home = join(ROOT, 'exit-seam');
    const env = { GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9' };
    expect((await runCli(['telemetry', 'community'], { home, env })).exitCode).toBe(0);
    const dir = join(home, '.gbrain', 'telemetry');
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ last_attempt_at: new Date().toISOString() }));

    // Direct process.exit in init.ts (failInitFlag with --json)
    const badInit = await runCli(['init', '--git', '--no-git', '--json'], { home, env, timeoutMs: 120_000 });
    expect(badInit.exitCode).not.toBe(0);
    const eventsAfterInit = readFileSync(join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
    const setupFails = eventsAfterInit.filter(e => e.event_type === 'setup' && e.step === 'brain_create' && e.outcome === 'error');
    expect(setupFails).toHaveLength(1);
    expect(setupFails[0].error_code).toBe('invalid_params');

    // exitCliError path in main.ts (unknown flag on doctor)
    const badFlag = await runCli(['doctor', '--not-a-real-flag-xyz', '--json'], { home, env, timeoutMs: 120_000 });
    expect(badFlag.exitCode).not.toBe(0);
    const countFiles = readdirSync(join(dir, 'counts'));
    expect(countFiles).toHaveLength(1);
    const counts = JSON.parse(readFileSync(join(dir, 'counts', countFiles[0]), 'utf8')) as Record<string, { command_counts?: Record<string, number>; error_code_counts?: Record<string, number> }>;
    const mergedCmds: Record<string, number> = {};
    const mergedErrs: Record<string, number> = {};
    for (const b of Object.values(counts)) {
      for (const [k, v] of Object.entries(b.command_counts ?? {})) mergedCmds[k] = (mergedCmds[k] ?? 0) + v;
      for (const [k, v] of Object.entries(b.error_code_counts ?? {})) mergedErrs[k] = (mergedErrs[k] ?? 0) + v;
    }
    expect(mergedCmds.init).toBe(1);
    expect(mergedCmds.doctor).toBe(1);
    expect(mergedErrs.invalid_params).toBe(1);
    expect(mergedErrs.unknown_flag).toBe(1);

    // GBRAIN_TELEMETRY=off must suppress recording even on direct process.exit failures
    const offRun = await runCli(['init', '--git', '--no-git', '--json'], { home, env: { ...env, GBRAIN_TELEMETRY: 'off' }, timeoutMs: 120_000 });
    expect(offRun.exitCode).not.toBe(0);
    const eventsAfterOff = readFileSync(join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
    expect(eventsAfterOff.filter(e => e.event_type === 'setup' && e.outcome === 'error')).toHaveLength(1);
  }, 240_000);

  // P1 #10: CLI gbrain telemetry pulse rejects empty/stale/expired answers with telemetry_pulse_unavailable
  test('telemetry pulse exits non-zero on empty, stale or expired pulse and exits 0 on fresh aggregates (P1 #10)', async () => {
    const home = join(ROOT, 'pulse-cli');
    let payload: Record<string, unknown> = { status: 'ok' };
    const server = Bun.serve({ port: 0, fetch: () => Response.json(payload) });
    const env = { GBRAIN_TELEMETRY_URL: `http://127.0.0.1:${server.port}` };
    const fresh = {
      status: 'ok',
      window_days: 7,
      max_version: '0.60.760.0',
      events: 3,
      community_installs: 1,
      ceiling_refusals: 0,
      setup: [],
      upgrades: [],
      error_codes: [],
      commands: [],
      doctor_bands: [],
      doctor_by_size: [],
      refreshed_at: new Date().toISOString(),
    };
    try {
      const emptyRes = await runCli(['telemetry', 'pulse', '--json'], { home, env });
      expect(emptyRes.exitCode).not.toBe(0);
      expect(JSON.parse(emptyRes.stdout)).toMatchObject({ code: 'telemetry_pulse_unavailable', stale: false });

      payload = { ...fresh, stale: true };
      const staleRes = await runCli(['telemetry', 'pulse', '--json'], { home, env });
      expect(staleRes.exitCode).not.toBe(0);
      expect(JSON.parse(staleRes.stdout)).toMatchObject({ code: 'telemetry_pulse_unavailable', stale: true });

      payload = { ...fresh, refreshed_at: new Date(Date.now() - 4 * 3_600_000).toISOString() };
      const expiredRes = await runCli(['telemetry', 'pulse', '--json'], { home, env });
      expect(expiredRes.exitCode).not.toBe(0);
      expect(JSON.parse(expiredRes.stdout)).toMatchObject({ code: 'telemetry_pulse_unavailable', stale: true });

      payload = fresh;
      const okRes = await runCli(['telemetry', 'pulse', '--json'], { home, env });
      expect(okRes.exitCode).toBe(0);
      expect(JSON.parse(okRes.stdout)).toMatchObject({ status: 'ok', events: 3, max_version: '0.60.760.0' });
    } finally {
      server.stop(true);
    }
  }, 180_000);

  test('outside test guards, status shows the live default host, empty GBRAIN_TELEMETRY_URL disables it, and init asks without opting in (GST-5723)', async () => {
    const home = join(ROOT, 'live-default');
    const unblockedEnv = { GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: undefined, NODE_ENV: undefined, GBRAIN_TELEMETRY_URL: undefined };
    const statusJson = await runCli(['telemetry', '--json'], { home, env: unblockedEnv });
    expect(statusJson.exitCode).toBe(0);
    expect(JSON.parse(statusJson.stdout)).toMatchObject({
      tier: 'off',
      answered: false,
      endpoint: 'frugpmstpnojnhfyimgv.supabase.co',
    });

    const statusHuman = await runCli(['telemetry'], { home, env: unblockedEnv });
    expect(statusHuman.exitCode).toBe(0);
    expect(statusHuman.stdout).toContain('Sends to: frugpmstpnojnhfyimgv.supabase.co');

    const disabledEnv = { ...unblockedEnv, GBRAIN_TELEMETRY_URL: '' };
    const disabledJson = await runCli(['telemetry', '--json'], { home, env: disabledEnv });
    expect(disabledJson.exitCode).toBe(0);
    expect(JSON.parse(disabledJson.stdout)).toMatchObject({ tier: 'off', answered: false, endpoint: null });
    const disabledHuman = await runCli(['telemetry'], { home, env: disabledEnv });
    expect(disabledHuman.exitCode).toBe(0);
    expect(disabledHuman.stdout).toContain('Sends to: nowhere (disabled)');

    const init = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home, env: unblockedEnv, timeoutMs: 120_000 });
    expect(init.exitCode).toBe(0);
    const doc = JSON.parse(init.stdout) as { notices?: Array<{ user_message?: string; decisions?: Array<{ id: string; default: string; recommended?: string }> }> };
    const initBundle = (doc.notices ?? []).find(n => (n.decisions ?? []).some(d => d.id === 'telemetry'));
    const decision = initBundle?.decisions?.find(d => d.id === 'telemetry');
    expect(decision).toMatchObject({ id: 'telemetry', default: 'unanswered', recommended: 'community' });
    expect(initBundle?.user_message).toContain('Help gbrain get better! (recommended)');
    expect(initBundle?.user_message).not.toContain('Nothing needs an answer now');
    expect(existsSync(join(home, '.gbrain', 'telemetry', 'settings.json'))).toBe(false);
    const afterInit = JSON.parse((await runCli(['telemetry', '--json'], { home, env: unblockedEnv })).stdout);
    expect(afterInit).toMatchObject({ tier: 'off', answered: false, endpoint: 'frugpmstpnojnhfyimgv.supabase.co', held_events: 1 });

    // Custom-bound install refuses implicit default forget & sync without touching the live server or dropping installation_id.
    const customHome = join(ROOT, 'custom-bound');
    const customEnv = { ...unblockedEnv, GBRAIN_TELEMETRY_URL: 'https://staging.acme-example.test' };
    const opted = await runCli(['telemetry', 'community', '--json'], { home: customHome, env: customEnv });
    expect(opted.exitCode).toBe(0);
    const customId = (JSON.parse(opted.stdout) as { installation_id: string }).installation_id;
    expect(customId).toBeTruthy();
    const syncMismatch = await runCli(['telemetry', 'sync', '--force', '--json'], { home: customHome, env: unblockedEnv });
    expect(syncMismatch.exitCode).toBe(0);
    expect(JSON.parse(syncMismatch.stdout)).toMatchObject({
      status: 'endpoint_mismatch',
      bound_endpoint: 'https://staging.acme-example.test',
    });
    const forgetMismatch = await runCli(['telemetry', 'forget', '--json'], { home: customHome, env: unblockedEnv });
    expect(forgetMismatch.exitCode).not.toBe(0);
    expect(JSON.parse(forgetMismatch.stdout)).toMatchObject({
      code: 'telemetry_forget_failed',
      bound_endpoint: 'https://staging.acme-example.test',
    });
    const kept = JSON.parse((await runCli(['telemetry', '--json'], { home: customHome, env: customEnv })).stdout);
    expect(kept.installation_id).toBe(customId);

    // Trusted ~/.gbrain/.env setting GBRAIN_TELEMETRY_URL="" disables the default live endpoint end to end, even after opt-in.
    const dotenvHome = join(ROOT, 'dotenv-disabled');
    const dotenvOpt = await runCli(['telemetry', 'anonymous', '--json'], { home: dotenvHome, env: unblockedEnv });
    expect(dotenvOpt.exitCode).toBe(0);
    mkdirSync(join(dotenvHome, '.gbrain'), { recursive: true });
    writeFileSync(join(dotenvHome, '.gbrain', '.env'), 'GBRAIN_TELEMETRY_URL=""\n');
    const dotenvStatus = await runCli(['telemetry', '--json'], { home: dotenvHome, env: unblockedEnv });
    expect(dotenvStatus.exitCode).toBe(0);
    expect(JSON.parse(dotenvStatus.stdout)).toMatchObject({ tier: 'anonymous', endpoint: null });
    const dotenvSync = await runCli(['telemetry', 'sync', '--force', '--json'], { home: dotenvHome, env: unblockedEnv });
    expect(dotenvSync.exitCode).toBe(0);
    expect(JSON.parse(dotenvSync.stdout)).toMatchObject({ status: 'blocked' });

    // Partial setup (--instructions-only) must not write .gbrain/telemetry/pending.jsonl when the live default endpoint is active.
    const instrHome = join(ROOT, 'instructions-only-clean');
    const instrEnv = { ...unblockedEnv, CLAUDE_CONFIG_DIR: join(instrHome, 'claude') };
    const instr = await runCli(['setup', 'claude-code', '--instructions-only'], { home: instrHome, env: instrEnv, timeoutMs: 120_000 });
    expect(instr.exitCode).toBe(0);
    expect(existsSync(join(instrHome, '.gbrain', 'telemetry'))).toBe(false);
  }, 240_000);
});
