/**
 * Doctor says when hooks reach no `gbrain serve` of this brain, and when Claude Code has gbrain's prompt hook but no start hook.
 *
 * Protects: hooks that find no serve stay silent by design, so sessions ran for days without GBrain's help while the
 * hook check read "healthy". Pinned here: hook after hook without an answer is a warn with the way out, also when it
 * happened days ago; one answer or one serve listening now ends it; the session-start hook logs that it found no serve;
 * a prompt hook without a start hook is a warn that names the command which adds it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapDoctorChecks } from '../src/commands/doctor.ts';
import { withStartHook } from '../src/commands/doctor/checks/harness-wiring.ts';
import type { HarnessRegistration } from '../src/commands/doctor/checks/harness-wiring.ts';
import { runHook } from '../src/commands/hook.ts';
import { ensureIpcSecretForConfig, ipcRunDir, resolveSocketPathForConfig, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import { writeClaudeHooksAt } from '../src/core/bootstrap/hooks.ts';
import { GBRAIN_HARNESS_MARKER_VALUE, TURN_RULE_MARKER } from '../src/core/bootstrap/host-specs.ts';
import { turnRuleHookYields } from '../src/core/setup/turn-hook.ts';
import { promptHookWithoutStart } from '../src/core/setup/turn-hook-check.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 24 * 60 * 60 * 1000;
const postgres = { engine: 'postgres' as const, database_url: 'postgresql://alice-example:pw@db.acme-example.test:5432/brain?prepare=false' };
let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'gb-reach-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const brains = [['postgres', () => postgres], ['pglite', () => ({ engine: 'pglite' as const, database_path: join(tmp, 'brain.pglite') })]] as const;
const inHome = <T>(cfg: object, fn: () => Promise<T> | T) => {
  mkdirSync(join(tmp, '.gbrain', 'integrations', 'hooks'), { recursive: true });
  writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));
  if ('database_path' in cfg) mkdirSync(cfg.database_path as string, { recursive: true });
  return withEnv({ HOME: tmp, GBRAIN_HOME: tmp, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, PGHOST: undefined, PGPORT: undefined }, async () => fn());
};
const heartbeat = () => join(tmp, '.gbrain', 'integrations', 'hooks', 'heartbeat.jsonl');
type Line = { event: string; outcome: string; reason?: string; core_revision?: string; no_serve?: boolean };
/** One line per minute, the last one `ago` before now. */
const log = (lines: Line[], ago = 0) => writeFileSync(heartbeat(), lines.map((l, i) => JSON.stringify({ ts: new Date(Date.now() - ago - (lines.length - 1 - i) * 60_000).toISOString(), duration_ms: 1, ...l })).join('\n') + '\n');
const none = (n: number, reason = 'no_serve', event = 'user-prompt'): Line[] => Array.from({ length: n }, () => ({ event, outcome: 'degraded', reason }));
const check = async () => (await bootstrapDoctorChecks(null)).find(c => c.name === 'bootstrap_hooks_heartbeat')!;

describe('hooks that reach no serve', () => {
  it.each(brains)('are a warn with the way out, also when it was days ago (%s)', async (_engine, cfg) => {
    await inHome(cfg(), async () => {
      for (const ago of [0, 6 * DAY]) {
        for (const reason of ['no_serve', 'ipc_unavailable', 'serve_not_ready']) {
          log(none(4, reason, 'session-start'), ago);
          const c = await check();
          expect(c.status).toBe('warn');
          expect(c.message).toContain('the last 4 hooks that asked a gbrain serve of this brain for context reached none');
          expect(c.message).toContain('gbrain setup claude-code');
          expect(c.message).not.toContain('\n');
          expect(c.details).toMatchObject({ code: 'hooks_reach_no_serve', unreached: 4 });
        }
      }
    });
  });

  it('are seen behind any number of lines that asked nobody', async () => {
    await inHome(postgres, async () => {
      log([...none(3), ...Array.from({ length: 60 }, () => ({ event: 'user-prompt', outcome: 'ok', reason: 'rule_only' })), ...Array.from({ length: 30 }, () => ({ event: 'stop', outcome: 'ok' }))]);
      expect((await check()).status).toBe('warn');
    });
  });

  it('say nothing once a serve answered, for one or two misses, or when nobody has used the hooks for weeks', async () => {
    await inHome(postgres, async () => {
      for (const answer of [{ event: 'user-prompt', outcome: 'ok' }, { event: 'user-prompt', outcome: 'ok', reason: 'empty_block' }, { event: 'session-start', outcome: 'ok', core_revision: 'r1' }]) {
        log([...none(9), answer, ...none(2)]);
        expect((await check()).status).toBe('ok');
      }
      log(none(9), 20 * DAY);
      expect((await check()).status).toBe('ok');
    });
  });

  it('point at config.json when a serve listens for another database address', async () => {
    await inHome(postgres, async () => {
      log(none(3));
      mkdirSync(ipcRunDir(), { recursive: true, mode: 0o700 });
      const other = await startResolveIpcServer(resolveSocketPathForConfig({ engine: 'postgres', database_url: 'postgresql://alice-example@pooler.acme-example.test/brain' })!, { resolve: async () => null }, {});
      try {
        const c = await check();
        expect(c.status).toBe('warn');
        expect(c.message).toContain('database_url in config.json');
        expect(c.details).toMatchObject({ code: 'hooks_read_another_database' });
        expect(JSON.stringify(c)).not.toContain('pw@');
      } finally { other?.close(); }
    });
  });

  it.each(brains)('are over when a serve listens now, but not when hooks still miss that one (%s)', async (_engine, cfg) => {
    await inHome(cfg(), async () => {
      log(none(5), 60_000);
      mkdirSync(ipcRunDir(), { recursive: true, mode: 0o700 });
      const socket = resolveSocketPathForConfig(cfg())!;
      const server = await startResolveIpcServer(socket, { resolve: async () => null }, { secret: ensureIpcSecretForConfig(cfg())! });
      try {
        const now = await check();
        expect(now.status).toBe('ok');
        expect(now.message).toContain('one is listening now');
        const long = new Date(Date.now() - DAY);
        utimesSync(socket, long, long);
        expect((await check()).status).toBe('warn');
      } finally { server?.close(); }
    });
  });

  it.each(brains)('the session-start hook logs that it found no serve (%s)', async (_engine, cfg) => {
    await inHome(cfg(), async () => {
      expect(await runHook(['session-start'], { stdin: JSON.stringify({ session_id: 's1', source: 'compact' }), write: () => {}, cwd: tmp })).toBe(0);
      expect(JSON.parse(readFileSync(heartbeat(), 'utf8').trim())).toMatchObject({ event: 'session-start', outcome: 'ok', no_serve: true });
      log(Array.from({ length: 3 }, () => ({ event: 'session-start', outcome: 'ok', no_serve: true })));
      expect((await check()).details).toMatchObject({ code: 'hooks_reach_no_serve', unreached: 3 });
    });
  });
});

describe('a prompt hook without a start hook', () => {
  const hook = (sub: string, lane = '') => [{ hooks: [{ type: 'command', command: `env ${lane}/opt/gbrain/launcher /opt/gbrain/bin/gbrain hook ${sub}`, ...(lane ? {} : { _gbrain: 'setup-v1' }) }] }];
  const RULE = 'GBRAIN_HOOK_LANE=turn-rule ';
  const settings = (hooks: object) => { mkdirSync(join(tmp, '.claude'), { recursive: true }); writeFileSync(join(tmp, '.claude', 'settings.json'), JSON.stringify({ hooks })); };
  const ok = { name: 'harness_wiring', status: 'ok' as const, message: 'Registered.' };
  const stdio: HarnessRegistration = { harness: 'claude-code', source: '/home/alice-example/.claude.json', kind: 'stdio', command: '/opt/gbrain/bin/gbrain', args: ['serve'] };
  const http = (url: string): HarnessRegistration => ({ harness: 'claude-code', source: stdio.source, kind: 'http', url });
  const wiring = (regs: HarnessRegistration[]) => withStartHook(ok, regs, promptHookWithoutStart());

  it('is a warn that names the command which adds it', async () => {
    await inHome(postgres, () => {
      settings({ UserPromptSubmit: hook('user-prompt', RULE) });
      const byHand = wiring([stdio]);
      expect(byHand.status).toBe('warn');
      expect(byHand.message).toContain('no SessionStart hook');
      expect(byHand.message).toContain('claude mcp remove gbrain');
      expect(byHand.message).toContain('gbrain setup claude-code');
      expect(byHand.details).toMatchObject({ code: 'start_hook_missing' });
      for (const regs of [[], [stdio]]) expect(wiring(regs).fix).toMatchObject({ actor: 'agent', argv: ['gbrain', 'setup', 'claude-code'] });
      expect(wiring([http('http://127.0.0.1:3131/mcp')]).fix).toMatchObject({ argv: ['gbrain', 'bootstrap', 'harness', '--harness', 'claude-code', '--no-capture', '--port', '3131'] });
      const remote = wiring([http('https://brain.acme-example.test/mcp')]);
      expect(remote.status).toBe('ok');
      expect(remote.message).toContain('hooks read only the brain of this machine');
    });
  });

  it('is ended by the hooks bootstrap harness writes beside the prompt rule, which yields to them', async () => {
    await inHome(postgres, () => {
      settings({ UserPromptSubmit: [{ hooks: [{ ...hook('user-prompt', RULE)[0]!.hooks[0], _gbrain: TURN_RULE_MARKER }] }] });
      expect(turnRuleHookYields('claude-code', tmp)).toBe(false);
      writeClaudeHooksAt(join(tmp, '.claude', 'settings.json'), { gbrainBin: '/opt/gbrain/bin/gbrain', env: { GBRAIN_HOOK_LANE: 'harness' }, marker: GBRAIN_HARNESS_MARKER_VALUE, refuseOnForeignGbrainMarker: true });
      expect(wiring([http('http://127.0.0.1:3131/mcp')])).toEqual(ok);
      expect(turnRuleHookYields('claude-code', tmp)).toBe(true);
    });
  });

  it('is a warn for a plugin installed before it brought the start hook, until the plugin is updated or setup adds one', async () => {
    const shipped = JSON.parse(readFileSync(join(import.meta.dir, '..', '.claude-plugin', 'plugin.json'), 'utf8'));
    await inHome(postgres, () => {
      settings({});
      const file = join(tmp, '.claude', 'settings.json');
      const enabled = { enabledPlugins: { 'gbrain@gbrain': true } };
      const installed = (manifest: object) => {
        const installPath = join(tmp, '.claude', 'plugins', 'cache', 'gbrain', 'gbrain', '1');
        mkdirSync(join(installPath, '.claude-plugin'), { recursive: true });
        writeFileSync(join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest));
        writeFileSync(join(tmp, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'gbrain@gbrain': [{ scope: 'user', installPath }] } }));
      };
      writeFileSync(file, JSON.stringify(enabled));
      const { SessionStart: _start, ...before } = shipped.hooks;
      for (const older of [undefined, { ...shipped, hooks: before }]) {
        if (older) installed(older);
        const c = wiring([]);
        expect(c).toMatchObject({ status: 'warn', details: { code: 'start_hook_missing' }, fix: { argv: ['gbrain', 'setup', 'claude-code'] } });
        expect(c.message).toContain("the 'gbrain@gbrain' plugin declares");
        expect(c.message).toContain('claude plugin update gbrain@gbrain');
      }
      installed(shipped);
      expect(wiring([])).toEqual(ok);
      settings({ UserPromptSubmit: hook('user-prompt', RULE) });
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...enabled }));
      expect(wiring([])).toEqual(ok);
      installed({ ...shipped, hooks: before });
      writeFileSync(file, JSON.stringify({ ...enabled, hooks: { SessionStart: hook('session-start') } }));
      expect(wiring([])).toEqual(ok);
    });
  });

  it('is nothing to report with a start hook, without gbrain hooks, or on a thin client', async () => {
    await inHome(postgres, () => {
      settings({ UserPromptSubmit: hook('user-prompt'), SessionStart: hook('session-start') });
      expect(wiring([stdio])).toEqual(ok);
      settings({});
      expect(wiring([stdio])).toEqual(ok);
      settings({ UserPromptSubmit: hook('user-prompt') });
      expect(wiring([stdio]).status).toBe('warn');
    });
    await inHome({ engine: 'postgres', remote_mcp: { issuer_url: 'https://brain.acme-example.test', mcp_url: 'https://brain.acme-example.test/mcp', oauth_client_id: 'x' } }, () => {
      expect(wiring([http('https://brain.acme-example.test/mcp')])).toEqual(ok);
    });
  });
});
