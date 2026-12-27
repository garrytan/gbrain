/** Brains for the reinit-pglite tests: seed an old one, damage it, run the real command with its bound approval, read the new one. */
import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runReinitPglite } from '../../src/commands/reinit-pglite.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { runCli } from './cli-spawn.ts';
import { withEnv } from './with-env.ts';

const homes: string[] = [];
export const servers: Array<{ stop: (force: boolean) => unknown }> = [];
/** Each test file calls this from its afterAll. */
export function cleanUp(): void {
  for (const server of servers) server.stop(true);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
}

export function repo(home: string, name: string, files: Record<string, string>): string {
  const dir = join(home, name);
  for (const [path, title] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), `---\ntitle: ${title}\n---\n\n# ${title}\n\nThe widget plan.\n`);
  }
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x']]) {
    expect(spawnSync('git', ['-C', dir, ...args]).status).toBe(0);
  }
  return dir;
}

/** Every file of a datastore; the config copy the command adds to the moved one is not part of the brain. */
export function digest(dir: string): string {
  const hash = createHash('sha256');
  const files = (readdirSync(dir, { recursive: true }) as string[]).sort().filter(f => !/^\.gbrain-(lock|config-)/.test(f) && statSync(join(dir, f)).isFile());
  for (const file of files) hash.update(relative(dir, join(dir, file))).update(readFileSync(join(dir, file)));
  return hash.digest('hex');
}

export const openBrain = async (path: string) => { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite', database_path: path }); return e; };
export const addSource = (old: PGLiteEngine, id: string, path: string | null, config: Record<string, unknown> = {}, archived = false) =>
  old.executeRaw('INSERT INTO sources(id,name,local_path,config,archived) VALUES($1,$1,$2,$3::text::jsonb,$4)', [id, path, JSON.stringify(config), archived]);
export const setDefault = (old: PGLiteEngine, path: string) => old.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [path]);

interface OldBrain { home: string; brain: string; bak: string; config: string; before: string; env: Record<string, string | undefined> }
export type Damage = (brain: string) => void | Promise<void>;
/** The files of one table, cut to nothing: a plain read then answers with no rows and no error. */
export const emptied = (table: string): Damage => async brain => {
  const e = await openBrain(brain);
  const [row] = await e.executeRaw<{ path: string }>('SELECT pg_relation_filepath($1) AS path', [table]);
  await e.disconnect();
  truncateSync(join(brain, row!.path), 0);
};
export const noControlFile: Damage = brain => rmSync(join(brain, 'global', 'pg_control'));

/** A migrated brain nobody has written to, one per embedding shape: migrating takes seconds and every test starts with it, so each gets a copy. */
const migrated = new Map<string, string>();

export async function oldBrain(seed: (old: PGLiteEngine, home: string) => Promise<void>, damage?: Damage, opts: { dir?: string; model?: string; dims?: number } = {}): Promise<OldBrain> {
  const home = mkdtempSync(join(tmpdir(), 'reinit sources-'));
  homes.push(home);
  const brain = join(home, opts.dir ?? '.gbrain', 'brain.pglite'), config = join(home, '.gbrain', 'config.json');
  mkdirSync(join(home, '.gbrain'));
  mkdirSync(join(brain, '..'), { recursive: true });
  writeFileSync(config, JSON.stringify({ engine: 'pglite', database_path: brain, embedding_model: opts.model ?? 'openai:text-embedding-3-large', embedding_dimensions: opts.dims ?? 1536, openai_api_key: 'synthetic-key-in-config' }), { mode: 0o600 });
  const env = { GBRAIN_HOME: home, HOME: home, OPENAI_API_KEY: 'synthetic', ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined, GBRAIN_NON_INTERACTIVE: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined };
  await withEnv(env, async () => {
    const shape = `${opts.model}:${opts.dims}`;
    if (!migrated.has(shape)) {
      const template = mkdtempSync(join(tmpdir(), 'reinit template-'));
      homes.push(template);
      const first = await openBrain(join(template, 'brain.pglite'));
      await first.initSchema();
      await first.disconnect();
      migrated.set(shape, join(template, 'brain.pglite'));
    }
    cpSync(migrated.get(shape)!, brain, { recursive: true });
    const old = await openBrain(brain);
    await seed(old, home);
    await old.disconnect();
    await damage?.(brain);
  });
  return { home, brain, bak: `${brain}.bak`, config, before: digest(brain), env };
}

/** The command in this process, with its exit codes and output. */
export async function reinit(b: OldBrain, args: string[]): Promise<{ exits: number[]; text: string; errors: string }> {
  return withEnv(b.env, async () => {
    const exits: number[] = [];
    let text = '', errors = '';
    const real = { exit: process.exit, log: console.log, error: console.error, write: process.stdout.write };
    (process as any).exit = (code?: number) => { exits.push(code ?? 0); throw new Error('exit:' + code); };
    console.log = (...a: unknown[]) => { text += a.join(' ') + '\n'; };
    console.error = (...a: unknown[]) => { errors += a.join(' ') + '\n'; };
    (process.stdout as any).write = (chunk: unknown) => { text += String(chunk); return true; };
    try { await runReinitPglite(args); } catch (error) { if (!/^exit:/.test((error as Error).message)) throw error; }
    finally { process.exit = real.exit; console.log = real.log; console.error = real.error; process.stdout.write = real.write; }
    return { exits, text, errors };
  });
}
/** The user's approval: the refusal's plan hash, passed back with --yes --expect. */
export async function approved(b: OldBrain, args: string[] = ['--json']) {
  const asked = await reinit(b, ['--json']);
  expect(asked.exits).toEqual([3]);
  const consent = JSON.parse(asked.text);
  expect(digest(b.brain)).toBe(b.before);
  const done = await reinit(b, [...args, '--yes', '--expect', consent.plan_hash]);
  expect(done.exits).toEqual([1]);
  expect(digest(b.bak)).toBe(b.before);
  expect(readdirSync(join(b.brain, '..')).filter(f => f.startsWith('.reinit-read-'))).toEqual([]);
  return { ...done, consent, json: (args.includes('--json') ? JSON.parse(done.text) : {}) as Record<string, any> };
}
export const configCopy = (b: OldBrain) => join(b.bak, readdirSync(b.bak).find(f => f.startsWith('.gbrain-config-'))!);
export const contents = async (path: string) => {
  const e = await openBrain(path);
  try {
    return { sources: (await e.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id')).map(s => [s.id, s.local_path]),
      pages: (await e.executeRaw<{ p: string }>("SELECT source_id||':'||slug AS p FROM pages WHERE deleted_at IS NULL ORDER BY 1")).map(r => r.p) };
  } finally { await e.disconnect(); }
};
/** The real CLI on that brain, without any provider key of this machine. */
export const cli = async (b: OldBrain, args: string[], env: Record<string, string> = {}) => {
  const r = await runCli(args, { home: b.home, cwd: b.home, timeoutMs: 120_000, env: { OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined, GBRAIN_NON_INTERACTIVE: '1', ...env } });
  return { stdout: r.stdout, stderr: r.stderr, exit: r.exitCode };
};
export const words = (command: string) => (spawnSync('sh', ['-c', `for a in ${command.replace(/^gbrain /, '')}; do printf '%s\\n' "$a"; done`]).stdout.toString().trimEnd().split('\n'));
