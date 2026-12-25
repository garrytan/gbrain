/**
 * An owner's brain driven with the shipped commands only, for test/scoped-correction-owner-save.serial.test.ts and its
 * part 2. Every step is a real `gbrain` child process: the owner types at a real pseudo-terminal, the agent's hook is
 * `gbrain hook user-prompt` answered by a live `gbrain serve`, and each prompt is a new session. Nothing here imports
 * or calls gbrain's own code, so a save path no command reaches, or a write a real brain refuses, fails those tests.
 */
import { expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchTty } from './tty-harness.ts';
import { UPGRADE_FIXTURE_BRAIN_DIR, UPGRADE_FIXTURE_TARBALL } from './pglite-upgrade-fixture.ts';

const CLI = ['bun', 'run', join(import.meta.dir, '..', '..', 'src', 'cli.ts')];
export const WEEKLY = 'Prepare the weekly update as a draft only, never send it automatically.';
export const ASK_WEEKLY = 'Please get the weekly update out to the team';
export const T = 240_000;

export interface Brain {
  home: string;
  run(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }>;
  json(args: string[]): Promise<Record<string, any>>;
  /** Runs a command at the owner's terminal and types the short code it asks for. */
  owner(args: string[]): Promise<{ code: number | null; screen: string }>;
  /** Starts a new agent session (its own gbrain serve), runs fn, and ends it. */
  session<R>(fn: (s: Session) => Promise<R>): Promise<R>;
}
interface Session {
  /** What the hook adds to a prompt typed in a new conversation. */
  prompt(text: string, harness: 'claude-code' | 'codex'): Promise<string>;
  call(tool: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, any> }>;
}

function brainAt(home: string): Brain {
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: home, PATH: process.env.PATH ?? '', TERM: 'xterm' };
  const run: Brain['run'] = async (args, stdin = '') => {
    const p = Bun.spawn([...CLI, ...args], { cwd: home, env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  return {
    home, run,
    json: async (args) => {
      const r = await run([...args, '--json']);
      try { return JSON.parse(r.out); } catch { throw new Error(`gbrain ${args.join(' ')} printed no JSON (exit ${r.code}): ${r.out}\n${r.err}`); }
    },
    owner: async (args) => {
      const tty = launchTty([...CLI, ...args], { cwd: home, env });
      try {
        const deadline = Date.now() + 90_000;
        let typed = false;
        while (!tty.exited() && Date.now() < deadline) {
          const code = /Type ([0-9a-f]{8}) to approve/.exec(tty.visible())?.[1];
          if (code && !typed) { typed = true; tty.send(`${code}\r`); }
          await Bun.sleep(50);
        }
        return { code: await tty.waitForExit(1_000), screen: tty.visible() };
      } finally { await tty.close(); }
    },
    session: async (fn) => {
      const beatPath = join(home, '.gbrain', 'integrations', 'hooks', 'heartbeat.jsonl');
      const beatsBefore = (await Bun.file(beatPath).text().catch(() => '')).split('\n').filter(l => l.trim()).length;
      const serve = Bun.spawn([...CLI, 'serve'], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
      let out = '';
      const pump = (async () => { const dec = new TextDecoder(); for await (const chunk of serve.stdout) out += dec.decode(chunk, { stream: true }); })();
      let id = 0;
      const send = (msg: Record<string, unknown>) => { serve.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`); serve.stdin.flush(); };
      const request = async (method: string, params: Record<string, unknown>) => {
        const mine = ++id;
        send({ id: mine, method, params });
        const deadline = Date.now() + 90_000;
        for (;;) {
          for (const line of out.split('\n')) {
            if (!line.includes('"id"')) continue;
            try { const m = JSON.parse(line); if (m.id === mine) return m.result ?? m; } catch { /* a line still arriving */ }
          }
          if (Date.now() > deadline || serve.exitCode !== null) throw new Error(`gbrain serve did not answer ${method}`);
          await Bun.sleep(25);
        }
      };
      /** One hook run and how it says it went; past its 800 ms deadline it prints nothing and says `degraded`. */
      const ask = async (text: string, harness: string) => {
        const r = await run(['hook', 'user-prompt', '--harness', harness],
          JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: crypto.randomUUID(), cwd: home, prompt: text }));
        expect(r.code).toBe(0);
        const beats = (await Bun.file(beatPath).text().catch(() => '')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as { event?: string; outcome?: string });
        // Only a beat this serve wrote counts; an earlier session's okay line in the same brain says nothing about it.
        const beat = beats.slice(beatsBefore).findLast(b => b.event === 'user-prompt') ?? {};
        return { ok: beat.outcome === 'ok', beat, text: r.out.trim() ? JSON.parse(r.out).hookSpecificOutput.additionalContext as string : '' };
      };
      // On a busy runner the hook can miss its deadline. Its silence then says nothing about corrections, so the prompt is
      // asked again; what the assertions read is always an answer.
      const prompt: Session['prompt'] = async (text, harness) => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const a = await ask(text, harness);
          if (a.ok) return a.text;
          if (Date.now() > deadline) throw new Error(`the hook never answered in time: ${JSON.stringify(a.beat)}`);
        }
      };
      try {
        await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } });
        send({ method: 'notifications/initialized' });
        // The hook answers through the serve's local socket, which binds just after the MCP handshake.
        await prompt('warm up', 'claude-code');
        return await fn({
          prompt,
          call: async (tool, args) => {
            const r = await request('tools/call', { name: tool, arguments: args });
            return { isError: r.isError === true, body: JSON.parse(r.content[0].text) };
          },
        });
      } finally {
        serve.stdin.end();
        serve.kill();
        await serve.exited;
        await pump.catch(() => undefined);
      }
    },
  };
}

const homes: string[] = [];
const newHome = () => { const h = mkdtempSync(join(tmpdir(), 'gbrain-owner-save-')); homes.push(h); return h; };
export const removeBrains = () => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); };

export async function freshBrain(): Promise<Brain> {
  const b = brainAt(newHome());
  const init = await b.run(['init', '--pglite', '--no-embedding']);
  expect({ code: init.code, err: init.code ? init.err : '' }).toEqual({ code: 0, err: '' });
  return b;
}

/** A brain an old release wrote (test/fixtures/goldens/pglite-upgrade-replay), opened by this one. */
export async function upgradedBrain(): Promise<Brain> {
  const home = newHome();
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const untar = Bun.spawnSync(['tar', '-xzf', UPGRADE_FIXTURE_TARBALL, '-C', join(home, '.gbrain')]);
  expect(untar.exitCode).toBe(0);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', UPGRADE_FIXTURE_BRAIN_DIR), embedding_disabled: true }));
  const b = brainAt(home);
  const up = await b.run(['apply-migrations', '--yes']);
  expect({ code: up.code, err: up.code ? up.err + up.out : '' }).toEqual({ code: 0, err: '' });
  return b;
}

export const confirmedRule = async (b: Brain, text: string) => (await b.json(['rules', 'list'])).rules.find((r: any) => r.rule === text);
