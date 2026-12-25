/**
 * "Never tell me twice", from the owner's side, with the shipped commands only. Every step is a real `gbrain`
 * child process: the owner types at a real pseudo-terminal, the agent's hook is `gbrain hook user-prompt` answered by
 * a live `gbrain serve`, and each prompt is a new session. Nothing here imports or calls gbrain's own code, so a save
 * path no command reaches, or a write a real brain refuses, fails these tests.
 *
 * Serial lane: spawns child processes and PTY sessions against file-backed brains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchTty, ptySupported } from './helpers/tty-harness.ts';
import { UPGRADE_FIXTURE_BRAIN_DIR, UPGRADE_FIXTURE_TARBALL } from './helpers/pglite-upgrade-fixture.ts';

const CLI = ['bun', 'run', join(import.meta.dir, '..', 'src', 'cli.ts')];
const WEEKLY = 'Prepare the weekly update as a draft only, never send it automatically.';
const CHEERS = 'Never sign my email replies with Cheers.';
const ASK_WEEKLY = 'Please get the weekly update out to the team';
const ASK_REPLY = 'Write the email reply and sign it nicely';
const T = 240_000;

interface Brain {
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
        const beats = (await Bun.file(join(home, '.gbrain', 'integrations', 'hooks', 'heartbeat.jsonl')).text().catch(() => '')).trim().split('\n');
        const beat = beats.filter(Boolean).map(l => JSON.parse(l)).findLast(b => b.event === 'user-prompt') ?? {};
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
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

async function freshBrain(): Promise<Brain> {
  const b = brainAt(newHome());
  const init = await b.run(['init', '--pglite', '--no-embedding']);
  expect({ code: init.code, err: init.code ? init.err : '' }).toEqual({ code: 0, err: '' });
  return b;
}

/** A brain an old release wrote (test/fixtures/goldens/pglite-upgrade-replay), opened by this one. */
async function upgradedBrain(): Promise<Brain> {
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

const confirmedRule = async (b: Brain, text: string) => (await b.json(['rules', 'list'])).rules.find((r: any) => r.rule === text);

describe.skipIf(!ptySupported())('an owner corrects something once', () => {
  for (const [name, make] of [['fresh install', freshBrain], ['upgraded install', upgradedBrain]] as const) {
    describe(name, () => {
      let b: Brain;
      beforeAll(async () => { b = await make(); }, T);

      test('before it is saved, a prompt on the subject gets no correction', async () => {
        await b.session(async (s) => {
          expect(await s.prompt(ASK_WEEKLY, 'claude-code')).not.toContain('Active owner corrections');
          expect(await s.prompt(ASK_WEEKLY, 'codex')).not.toContain('Active owner corrections');
        });
        expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(0);
      }, T);

      test('saved at the terminal, it shows with its source in later sessions, in both harnesses, after a restart', async () => {
        const saved = await b.owner(['correct', '--scoped', WEEKLY, '--sends', 'draft-only']);
        expect(saved.screen).toContain('Treated as: draft only');
        expect({ code: saved.code, screen: saved.code ? saved.screen : '' }).toEqual({ code: 0, screen: '' });
        const day = new Date().toISOString().slice(0, 4);
        for (let restart = 0; restart < 2; restart++) {
          await b.session(async (s) => {
            for (const harness of ['claude-code', 'codex'] as const) {
              const shown = await s.prompt(ASK_WEEKLY, harness);
              expect(shown).toContain(`[draft_only] ${WEEKLY}`);
              expect(shown.split(`] ${WEEKLY}`)).toHaveLength(2);
              expect(shown).toMatch(new RegExp(`source: ${day}-\\d\\d-\\d\\d · your correction, saved by gbrain CLI · fact #\\d+`));
              expect(await s.prompt('What is the capital of France?', harness)).not.toContain('Active owner corrections');
            }
          });
        }
        const explain = await b.json(['correct', 'explain']);
        expect({ eligible: explain.eligible, count: explain.active_rule_count, claims: explain.active_rules.map((r: any) => r.claim) }).toEqual({ eligible: true, count: 1, claims: [WEEKLY] });
      }, T);

      test('undoing it stops it showing', async () => {
        const undo = await b.json(['rules', 'retire', (await confirmedRule(b, WEEKLY)).id]);
        expect(undo.withdrawn_fact_ids).toHaveLength(1);
        await b.session(async (s) => { expect(await s.prompt(ASK_WEEKLY, 'claude-code')).not.toContain('Active owner corrections'); });
        expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(0);
      }, T);
    });
  }

  describe('what an agent can do', () => {
    let b: Brain;
    beforeAll(async () => { b = await freshBrain(); }, T);

    test('an agent only proposes; the owner approves at their terminal, and a newer correction replaces it', async () => {
      const proposed = await b.session(async (s) => {
        const r = await s.call('save_scoped_correction', { correction: WEEKLY, sends: 'draft-only', provenance: 'owner in chat' });
        expect(r.body.state).toBe('proposed');
        expect(await s.prompt(ASK_WEEKLY, 'claude-code')).not.toContain('Active owner corrections');
        return r.body;
      });
      const approve = proposed.next.argv.slice(1) as string[];
      expect(approve.slice(0, 2)).toEqual(['rules', 'approve']);
      const noTerminal = await b.run([...approve, '--json']);
      expect(noTerminal.code).not.toBe(0);
      expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(0);
      expect((await b.owner(approve)).code).toBe(0);

      const newer = 'Send the weekly update every Thursday morning.';
      const first = (await b.json(['correct', 'explain'])).active_rules[0].fact_id as number;
      const similar = await b.owner(['correct', '--scoped', 'The weekly update goes to the whole team.']);
      expect(similar.screen).toContain(`Also saved, and kept: fact #${first}`);
      expect(similar.code).toBe(0);
      expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(2);

      const again = await b.owner(['correct', '--scoped', WEEKLY]);
      expect(again.code).not.toBe(0);
      expect(again.screen).toContain(`You already saved these exact words (fact #${first})`);

      const replaced = await b.owner(['correct', '--scoped', newer, '--replaces', String(first)]);
      expect(replaced.screen).toContain(`Replaces fact #${first}: ${WEEKLY}`);
      expect(replaced.code).toBe(0);
      await b.session(async (s) => {
        const shown = await s.prompt(ASK_WEEKLY, 'claude-code');
        expect(shown).toContain(`- ${newer}`);
        expect(shown).not.toContain(`] ${WEEKLY}`);
      });
      expect((await b.json(['rules', 'list'])).rules.find((r: any) => r.rule === WEEKLY).status).toBe('retired');
    }, T);

    test('gbrain reads nothing into the words: without --sends they are only shown', async () => {
      const plain = await b.owner(['correct', '--scoped', 'Never send the quarterly budget automatically, only as a draft.']);
      expect(plain.screen).toContain('Treated as: shown to your agents when it applies; it never blocks a send');
      expect(plain.code).toBe(0);
      const saved = (await b.json(['correct', 'explain'])).active_rules.find((r: any) => r.claim.includes('quarterly budget'));
      expect({ disposition: saved.disposition, action: saved.action_class }).toEqual({ disposition: 'allow', action: 'guidance' });
      const wrong = await b.run(['correct', '--scoped', 'Sign as Sam.', '--sends', 'maybe']);
      expect(wrong.code).not.toBe(0);
      expect(wrong.err + wrong.out).toContain('one of: draft-only, ask-first, never');
    }, T);
  });

  describe('a brain other people use', () => {
    let b: Brain;
    beforeAll(async () => { b = await freshBrain(); }, T);

    test('nothing is saved or shown, and gbrain says why', async () => {
      expect((await b.owner(['correct', '--scoped', CHEERS])).code).toBe(0);
      await b.session(async (s) => { expect(await s.prompt(ASK_REPLY, 'claude-code')).toContain(CHEERS); });

      expect((await b.run(['config', 'set', 'access.serves', 'several'])).code).toBe(0);
      const explain = await b.json(['correct', 'explain']);
      expect({ eligible: explain.eligible, count: explain.active_rule_count, rules: explain.active_rules }).toEqual({ eligible: false, count: null, rules: [] });
      expect((await b.run(['correct', 'explain'])).out).toContain("This brain isn't eligible for private owner corrections, because access.serves is set to several.");

      const refused = await b.owner(['correct', '--scoped', WEEKLY]);
      expect(refused.code).not.toBe(0);
      expect(refused.screen).toContain('correction_brain_not_eligible');
      await b.session(async (s) => {
        expect((await s.call('save_scoped_correction', { correction: WEEKLY })).isError).toBe(true);
        expect(await s.prompt(ASK_REPLY, 'claude-code')).not.toContain('Cheers');
        expect(await s.prompt(ASK_WEEKLY, 'codex')).not.toContain('weekly update as a draft');
      });
      expect(await confirmedRule(b, WEEKLY)).toBeUndefined();
    }, T);
  });
});
