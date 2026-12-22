/**
 * #13323: `gbrain reinit-pglite` rebuilds from the note folders the old brain knew. The list lives only in the brain it
 * moves aside, so each test seeds an old brain, runs the real command with its bound approval, and reads the new one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runReinitPglite } from '../src/commands/reinit-pglite.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
beforeAll(() => {
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array(1536).fill(0.01)), usage: { tokens: 1 } })) as never);
});
afterAll(() => {
  __setEmbedTransportForTests(null);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function repo(home: string, name: string, files: Record<string, string>): string {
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

function digest(dir: string): string {
  const hash = createHash('sha256');
  const files = (readdirSync(dir, { recursive: true }) as string[]).sort().filter(f => !f.startsWith('.gbrain-lock') && statSync(join(dir, f)).isFile());
  for (const file of files) hash.update(relative(dir, join(dir, file))).update(readFileSync(join(dir, file)));
  return hash.digest('hex');
}

interface Result { exits: number[]; json: Record<string, any>; text: string; errors: string; sources: Array<{ id: string; local_path: string | null; config: Record<string, unknown> }>; pages: string[]; settings: Record<string, string>; managed: boolean; bak: string }

async function rebuild(seed: (old: PGLiteEngine, home: string) => Promise<void>, opts: { args?: string[]; damage?: (brain: string) => void; env?: Record<string, string | undefined>; text?: boolean } = {}): Promise<Result> {
  const home = mkdtempSync(join(tmpdir(), 'reinit sources-'));
  homes.push(home);
  const brain = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(home, '.gbrain'));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: brain, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536 }));
  return withEnv({ GBRAIN_HOME: home, HOME: home, OPENAI_API_KEY: 'synthetic', ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined,
    GBRAIN_NON_INTERACTIVE: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, ...opts.env }, async () => {
    const old = new PGLiteEngine();
    await old.connect({ engine: 'pglite', database_path: brain });
    await old.initSchema();
    await seed(old, home);
    await old.disconnect();
    opts.damage?.(brain);
    const before = digest(brain);
    const run = async (args: string[]) => {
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
    };
    const extra = opts.args ?? [];
    const asked = await run(['--json', ...extra]);
    expect(asked.exits).toEqual([3]);
    const done = await run([...(opts.text ? [] : ['--json']), ...extra, '--yes', '--expect', JSON.parse(asked.text).plan_hash]);
    expect(digest(`${brain}.bak`)).toBe(before);
    expect(readdirSync(join(home, '.gbrain')).filter(f => f.startsWith('.reinit-read-'))).toEqual([]);
    const next = new PGLiteEngine();
    await next.connect({ engine: 'pglite', database_path: brain });
    try {
      const sources = (await next.executeRaw<{ row: any }>("SELECT jsonb_build_object('id',id,'local_path',local_path,'config',config) AS row FROM sources ORDER BY id")).map(r => typeof r.row === 'string' ? JSON.parse(r.row) : r.row);
      const pages = (await next.executeRaw<{ p: string }>("SELECT source_id||':'||slug AS p FROM pages WHERE deleted_at IS NULL ORDER BY 1")).map(r => r.p);
      const settings = Object.fromEntries((await next.executeRaw<{ key: string; value: string }>("SELECT key,value FROM config WHERE key LIKE 'sync.%'")).map(r => [r.key, r.value]));
      const [persistence] = await next.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain');
      return { exits: done.exits, text: done.text, errors: done.errors, json: opts.text ? {} : JSON.parse(done.text.trim().split('\n').at(-1)!), sources, pages, settings, managed: persistence?.enabled === true, bak: `${brain}.bak` };
    } finally { await next.disconnect(); }
  }) as Promise<Result>;
}

const addSource = (old: PGLiteEngine, id: string, path: string | null, config: Record<string, unknown> = {}, archived = false) =>
  old.executeRaw('INSERT INTO sources(id,name,local_path,config,archived) VALUES($1,$1,$2,$3::text::jsonb,$4)', [id, path, JSON.stringify(config), archived]);
const setDefault = (old: PGLiteEngine, path: string) => old.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [path]);

describe('reinit-pglite imports the folders the old brain knew', () => {
  test('one folder is found again and imported', async () => {
    let notes = '';
    const r = await rebuild(async (old, home) => { notes = repo(home, 'notes', { 'widget-plan.md': 'Widget plan' }); await setDefault(old, notes); });
    expect(r.exits).toEqual([]);
    expect(r.json).toMatchObject({ status: 'success', synced: true, sources: [{ source_id: 'default', path: notes, status: 'synced', added: 1 }], not_added: [] });
    expect(r.pages).toEqual(['default:widget-plan']);
    expect(r.sources.find(s => s.id === 'default')!.local_path).toBe(notes);
    expect(r.managed).toBe(false);
  }, 240_000);

  test('a default folder kept only in sync.repo_path is found', async () => {
    const r = await rebuild(async (old, home) => { await old.setConfig('sync.repo_path', repo(home, 'notes', { 'widget-plan.md': 'Widget plan' })); });
    expect(r.exits).toEqual([]);
    expect(r.json.synced).toBe(true);
    expect(r.pages).toEqual(['default:widget-plan']);
  }, 240_000);

  test('several folders keep their settings, excluded files stay out, and run state is left behind', async () => {
    const r = await rebuild(async (old, home) => {
      await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan', 'drafts/secret.md': 'Secret draft' }));
      await addSource(old, 'work', repo(home, 'work', { 'acme-plan.md': 'Acme plan' }), { federated: false, last_full_cycle_at: '2026-01-01T00:00:00Z' });
      await old.setConfig('sync.exclude', 'drafts/');
    }, { env: { GBRAIN_SOURCE: 'work' } });
    expect(r.exits).toEqual([]);
    expect(r.json).toMatchObject({ status: 'success', synced: true });
    expect(r.pages).toEqual(['default:widget-plan', 'work:acme-plan']);
    expect(r.sources.find(s => s.id === 'work')!.config).toEqual(expect.objectContaining({ federated: false }));
    expect(r.sources.find(s => s.id === 'work')!.config).not.toHaveProperty('last_full_cycle_at');
    expect(r.settings['sync.exclude']).toBe('drafts/');
  }, 240_000);

  test('--no-sync registers the folders, imports nothing and says so', async () => {
    const r = await rebuild(async (old, home) => { await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' })); }, { args: ['--no-sync'] });
    expect(r.exits).toEqual([]);
    expect(r.json).toMatchObject({ status: 'success', synced: false, sources: [{ source_id: 'default', status: 'not_synced' }] });
    expect(r.pages).toEqual([]);
    expect(r.sources.find(s => s.id === 'default')!.local_path).toContain('notes');
  }, 240_000);

  test('a brain that never had a folder has nothing to import and is not called synced', async () => {
    const r = await rebuild(async () => {});
    expect(r.exits).toEqual([]);
    expect(r.json).toMatchObject({ status: 'success', synced: false, sources: [], not_added: [] });
  }, 240_000);
});

describe('reinit-pglite without an embedding key', () => {
  test('imports the folder and names the embeddings still to do', async () => {
    const r = await rebuild(async (old, home) => { await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' })); }, { env: { OPENAI_API_KEY: undefined } });
    expect(r.pages).toEqual(['default:widget-plan']);
    expect(r.exits).toEqual([]);
    expect(r.json).toMatchObject({ synced: true, embeddings_pending: true, embed_command: 'gbrain embed --stale' });
  }, 240_000);
});

describe('reinit-pglite says what it could not bring back and exits 1', () => {
  test('a missing folder fails by name while the other folder is imported', async () => {
    const r = await rebuild(async (old, home) => {
      await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' }));
      await addSource(old, 'work', join(home, 'gone'));
    });
    expect(r.exits).toEqual([1]);
    expect(r.json).toMatchObject({ status: 'error', reason: 'sync_incomplete', synced: false, next: ['gbrain sources set-path work <folder>'] });
    expect(r.json.sources.map((s: any) => [s.source_id, s.status])).toEqual([['default', 'synced'], ['work', 'failed']]);
    expect(r.pages).toEqual(['default:widget-plan']);
  }, 240_000);

  test('connectors, access rules and archived sources are listed, never registered', async () => {
    const r = await rebuild(async (old, home) => {
      await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' }));
      const ruled = repo(home, 'ruled', { 'closed.md': 'Closed' });
      await addSource(old, 'mail', null, { kind: 'google' });
      await addSource(old, 'ruled', ruled, { access_store: 'db' });
      await addSource(old, 'old', join(home, 'old'), {}, true);
    });
    expect(r.exits).toEqual([1]);
    expect(r.json).toMatchObject({ status: 'error', reason: 'sync_incomplete', synced: false });
    expect(r.json.not_added.map((s: any) => [s.source_id, s.reason])).toEqual([['mail', 'connector'], ['old', 'archived'], ['ruled', 'access_rules']]);
    expect(r.sources.map(s => s.id)).toEqual(['default']);
    expect(r.pages).toEqual(['default:widget-plan']);
  }, 240_000);

  test('an archived source alone is reported but is no failure', async () => {
    const r = await rebuild(async (old, home) => {
      await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' }));
      await addSource(old, 'old', join(home, 'old'), {}, true);
    });
    expect(r.exits).toEqual([]);
    expect(r.json).toMatchObject({ status: 'success', synced: true, not_added: [{ source_id: 'old', reason: 'archived' }] });
  }, 240_000);

  const damages: Array<[string, (brain: string) => void]> = [
    ['with no PG_VERSION', brain => rmSync(join(brain, 'PG_VERSION'))],
    ['with torn table files', brain => { for (const f of readdirSync(join(brain, 'base'), { recursive: true }) as string[]) { const p = join(brain, 'base', f); if (statSync(p).isFile()) truncateSync(p, Math.floor(statSync(p).size / 3)); } }],
    ['with no control file', brain => rmSync(join(brain, 'global', 'pg_control'))],
  ];
  for (const [name, damage] of damages) test(`an old brain ${name} registers no folder and names the next steps`, async () => {
    const r = await rebuild(async (old, home) => { await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' })); }, { damage });
    expect(r.exits).toEqual([1]);
    expect(r.json).toMatchObject({ status: 'error', reason: 'old_brain_unreadable', synced: false, sources: [] });
    expect(r.json.next[0]).toContain('gbrain sources set-path default');
    expect(r.sources.map(s => [s.id, s.local_path])).toEqual([['default', null]]);
    expect(r.pages).toEqual([]);
  }, 240_000);

  test('the text output names the reason, the next step and a rollback that works', async () => {
    const r = await rebuild(async (old, home) => { await setDefault(old, join(home, 'gone')); }, { text: true });
    expect(r.exits).toEqual([1]);
    expect(r.text).not.toContain('Reinit complete');
    expect(r.errors).toContain('gbrain sources set-path default <folder>');
    const rollback = r.text.trim().split('\n').at(-1)!.trim();
    const kept = digest(r.bak);
    expect(spawnSync('sh', ['-c', rollback]).status).toBe(0);
    expect(digest(r.bak.replace(/\.bak$/, ''))).toBe(kept);
  }, 240_000);
});
