/**
 * #13254: `gbrain recall` beside a running `gbrain serve` on a PGLite brain.
 * The serve holds the single-writer lock, so every recall form failed
 * `pglite_busy` and told the user to kill the server. Recall now asks that
 * serve and prints what it prints with no serve running: the same facts
 * (private ones included, as the owner's own CLI reads them), the same stderr
 * notes, exit code and --since-last-run cursor.
 *
 * Fails when: a recall form refuses or opens its own engine while a serve
 * owns the brain, its output differs from the cold output, or a busy brain
 * tells the user to kill a healthy server.
 *
 * Lane: serial (spawns a real serve and cold PGLite inits).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli, type CliResult } from './helpers/cli-spawn.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const home = mkdtempSync(join(tmpdir(), 'gbrain-recall-13254-'));
const notes = join(home, 'notes');
const cursors = join(home, '.gbrain', 'recall-cursors');
/** The environment every CLI child here gets, for the children this file spawns itself. */
const env = (): Record<string, string> => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'DATABASE_URL' && k !== 'GBRAIN_DATABASE_URL') e[k] = v;
  return { ...e, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
};
const cli = (args: string[], env: Record<string, string> = {}, cwd = home) => runCli(args, { home, cwd, timeoutMs: 90_000, env });
let serve: ReturnType<typeof Bun.spawn> | null = null;

type Form = { args: string[]; env?: Record<string, string>; cwd?: string };
const FORMS: Record<string, Form> = {
  'entity': { args: ['recall', 'people/alice-example', '--json'] },
  'entity, text': { args: ['recall', 'people/alice-example'] },
  'one source': { args: ['recall', '--source', 'notes', '--json'] },
  'GBRAIN_SOURCE of this shell': { args: ['recall', '--json'], env: { GBRAIN_SOURCE: 'notes' } },
  'source pinned by the working directory': { args: ['recall', '--json'], cwd: notes },
  'unregistered source': { args: ['recall', '--source', 'no-such-source'] },
  'bare, both sources': { args: ['recall', '--json', '--pending', '--rollup'] },
  'fact text': { args: ['recall', 'oolong'] },
  'entity and topic': { args: ['recall', 'alice-example drinking preference'] },
  'question as the positional': { args: ['recall', 'which drink is preferred when working'] },
  'miss': { args: ['recall', 'zzzz', '--json'], env: { GBRAIN_FAIL_ON_EMPTY: '1' } },
  '--grep': { args: ['recall', '--grep', 'OOLONG', '--json'] },
  '--since': { args: ['recall', '--since', '2 days ago', '--json'] },
  '--today': { args: ['recall', '--today'] },
  '--today in another time zone': { args: ['recall', '--today', '--json'], env: { TZ: 'Pacific/Kiritimati' } },
  '--today --query in another time zone': { args: ['recall', '--today', '--query', 'tea', '--json'], env: { TZ: 'Pacific/Kiritimati' } },
  '--as-context': { args: ['recall', '--as-context'] },
  '--supersessions': { args: ['recall', '--supersessions', '--json'] },
  '--include-expired': { args: ['recall', 'people/alice-example', '--include-expired', '--json'] },
  '--session (nothing saved)': { args: ['recall', '--session', 's-1', '--json'] },
  '--question': { args: ['recall', '--question', 'what tea does alice prefer', '--json'] },
  '--question, text': { args: ['recall', '--question', 'what tea does alice prefer'] },
  '--query': { args: ['recall', '--query', 'alice', '--json'] },
  '--query --budget-tokens': { args: ['recall', '--query', 'tea', '--budget-tokens', '40'] },
  '--budget-policy': { args: ['recall', '--query', 'tea', '--budget-tokens', '40', '--budget-policy', 'query_first', '--json'] },
  '--question, unregistered source': { args: ['recall', '--question', 'tea', '--source', 'no-such-source', '--json'] },
  '--question with --watch': { args: ['recall', '--question', 'tea', '--watch', '--json'] },
};
const cold = new Map<string, unknown>();
const VOLATILE = new Set(['effective_confidence', 'last_retrieved_at', 'latency_ms']);
const ages = (text: string) => text.replace(/just now|\d+[mh] ago/g, 'AGE').replace(/conf \d\.\d+/g, 'conf N');
/** What a run printed and returned, without the fields that move with the clock. */
const shown = (r: CliResult) => {
  let out: unknown = ages(r.stdout);
  try { out = JSON.parse(r.stdout, (k, v) => (VOLATILE.has(k) ? undefined : v)); } catch { /* text output */ }
  return { exit: r.exitCode, out, err: ages(r.stderr) };
};
const run = async (f: Form) => shown(await cli(f.args, f.env, f.cwd));
/** Two pages of one fact, then what is left: the cursor moves past exactly what each run showed. */
const sinceLastRun = async () => {
  rmSync(cursors, { recursive: true, force: true });
  const pages: unknown[] = [];
  for (const limit of ['1', '1', '50', '50']) pages.push(shown(await cli(['recall', '--since-last-run', '--limit', limit, '--json'])));
  return { pages, files: readdirSync(cursors).sort() };
};

beforeAll(async () => {
  const ok = async (args: string[]) => {
    const r = await cli(args);
    if (r.exitCode !== 0) throw new Error(`gbrain ${args.join(' ')}: ${r.stdout}${r.stderr}`);
    return r;
  };
  await ok(['init', '--pglite', '--no-embedding']);
  const remember = (fact: string, ...rest: string[]) => ok(['remember', fact, '--provenance', 'demo', '--content-origin', 'user_said', '--json', ...rest]);
  const first = JSON.parse((await remember('Alice prefers black tea', '--entity', 'people/alice-example', '--kind', 'preference')).stdout);
  await remember('Alice prefers oolong tea', '--entity', 'people/alice-example', '--kind', 'preference', '--replaces', first.id);
  await remember('Alice keeps the tea budget to herself', '--entity', 'people/alice-example', '--visibility', 'private');
  await remember('Acme moved offices', '--entity', 'companies/acme-example', '--valid-from', '2025-03-01');
  mkdirSync(notes);
  await ok(['sources', 'add', 'notes', '--path', notes]);
  writeFileSync(join(notes, '.gbrain-source'), 'notes\n');
  await remember('Bob drinks tea at the notes desk', '--entity', 'people/bob-example', '--source-id', 'notes');
  for (const [name, form] of Object.entries(FORMS)) cold.set(name, await run(form));
  cold.set('since-last-run', await sinceLastRun());
  serve = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'serve'], cwd: home, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
    env: { ...env(), TZ: 'UTC' } });
  const deadline = Date.now() + 60_000;
  while ((await cli(['find', 'zzzz'])).exitCode !== 0) {
    if (Date.now() > deadline) throw new Error('the serve never answered');
    await Bun.sleep(500);
  }
}, 300_000);

afterAll(async () => {
  serve?.kill();
  await serve?.exited;
  rmSync(home, { recursive: true, force: true });
});

describe('gbrain recall while a live serve owns the PGLite brain', () => {
  test('the cold runs read what they should (the fixture is not vacuous)', () => {
    const facts = (name: string) => ((cold.get(name) as { out: { facts: Array<{ fact: string }> } }).out.facts).map(f => f.fact);
    expect(facts('entity')).toContain('Alice keeps the tea budget to herself');
    expect(facts('entity')).not.toContain('Alice prefers black tea');
    expect(facts('--include-expired')).toContain('Alice prefers black tea');
    expect(facts('one source')).toEqual(['Bob drinks tea at the notes desk']);
    expect(facts('GBRAIN_SOURCE of this shell')).toEqual(facts('one source'));
    expect(facts('source pinned by the working directory')).toEqual(facts('one source'));
    expect(facts('bare, both sources')).toHaveLength(4);
    expect(facts('--question').length).toBeGreaterThan(0);
    expect((cold.get('miss') as { exit: number }).exit).toBe(12);
    expect((cold.get('unregistered source') as { err: string }).err).toContain('source not registered: no-such-source');
    expect((cold.get('question as the positional') as { err: string }).err).toContain('ranked facts by relevance');
  });

  for (const [name, form] of Object.entries(FORMS)) {
    test(`${name}: same output, notes and exit code as with no serve`, async () => {
      expect<unknown>(await run(form)).toEqual(cold.get(name));
    }, 90_000);
  }

  test('--since-last-run pages, and saves its cursor, as with no serve', async () => {
    expect<unknown>(await sinceLastRun()).toEqual(cold.get('since-last-run'));
  }, 120_000);

  test('--watch ticks through the serve', async () => {
    const child = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'recall', '--watch', '1', '--source', 'notes'], cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: env() });
    let out = '';
    const decoder = new TextDecoder();
    const reader = child.stdout.getReader();
    const stop = setTimeout(() => child.kill('SIGKILL'), 60_000);
    while (!(out.includes('Bob drinks tea') && (out.match(/^--- /gm)?.length ?? 0) >= 2)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      out += decoder.decode(chunk.value);
    }
    clearTimeout(stop);
    child.kill('SIGINT');
    await child.exited;
    expect(out).toContain('Bob drinks tea at the notes desk');
    expect(out.match(/^--- /gm)!.length).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(cursors, 'notes.watch.json'))).toBe(true);
  }, 90_000);

  test('a setting that cannot change a list of facts never blocks it; the schema pack, which can, is refused by name', async () => {
    const same = await run({ ...FORMS.entity!, env: { GBRAIN_SEARCH_EXCLUDE: 'people/', GBRAIN_CHAT_MODEL: 'anthropic:synthetic' } });
    expect<unknown>(same).toEqual(cold.get('entity'));
    const pack = await cli(['recall', 'people/alice-example', '--json'], { GBRAIN_SCHEMA_PACK: 'other-pack' });
    expect(pack.exitCode).toBe(1);
    expect(JSON.parse(pack.stdout)).toMatchObject({ error: 'pglite_busy', detail: 'read_env_differs=GBRAIN_SCHEMA_PACK' });
  }, 90_000);

  test('a provider key only this shell has never blocks a form that calls no provider; one that does is refused by name', async () => {
    const KEY = { OPENAI_API_KEY: 'synthetic-placeholder' };
    for (const name of ['entity', '--grep', '--since', '--supersessions', 'fact text']) {
      expect<unknown>(await run({ ...FORMS[name]!, env: KEY }), name).toEqual(cold.get(name));
    }
    const r = await cli(['recall', '--question', 'what tea does alice prefer', '--json'], KEY);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ error: 'pglite_busy', reason: 'live_serve', detail: 'read_env_differs=OPENAI_API_KEY' });
    expect(r.stdout + r.stderr).not.toContain('kill');
  }, 90_000);

  test('a command that cannot go through the serve never tells the user to kill it', async () => {
    const r = await cli(['orphans', '--json']);
    expect(r.exitCode).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ error: 'pglite_busy', reason: 'live_serve', fix: { next: 'ask_user' } });
    expect(doc.fix.argv).toBeUndefined();
    expect(doc.fix.then.argv.slice(0, 3)).toEqual(['gbrain', 'orphans', '--json']);
    expect(r.stdout + r.stderr).not.toMatch(/\bkill\b/);
    expect(doc.next_action).toBe(doc.suggestion);
    // Every command that needs the database to itself says the same: the server is in use and healthy, and what still works.
    for (const args of [['sources', 'list'], ['takes', 'list'], ['health'], ['graph-query', 'people/alice-example']]) {
      const text = await cli(args);
      expect(text.exitCode).toBe(1);
      expect(text.stderr).toContain(doc.message);
      expect(text.stderr).toContain(doc.suggestion);
      expect(text.stderr).not.toMatch(/\bkill\b|stop it|Wait for the current/);
    }
    expect(serve!.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')).engine).toBe('pglite');
  }, 90_000);
});
