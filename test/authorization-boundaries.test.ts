import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { relinkCloneLauncher } from '../src/commands/upgrade-windows-shim.ts';
import { BUN_START_FLAGS } from '../src/core/bun-start-flags.ts';
import { operations, resolveRequestedScope, type OperationContext } from '../src/core/operations.ts';
import { BRAIN_TOOL_ALLOWLIST, buildBrainTools } from '../src/core/minions/tools/brain-allowlist.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

function context(overrides: Partial<OperationContext> = {}): OperationContext {
  return { engine: {} as any, config: {} as any, logger: console as any, dryRun: false,
    remote: true, sourceId: 'source-a', ...overrides };
}

describe('operation authorization boundaries', () => {
  test('scalar and empty-array remote grants reject an explicit foreign source', () => {
    for (const remote of [true, undefined]) {
      for (const allowedSources of [undefined, []]) {
        const ctx = context({ remote, auth: { allowedSources } as any });
        expect(() => resolveRequestedScope(ctx, 'source-b')).toThrow(/granted sources/);
        expect(resolveRequestedScope(ctx, 'source-a')).toEqual({ sourceId: 'source-a' });
      }
    }
  });

  test('unqualified reads retain the scalar default and local explicit routing', () => {
    expect(resolveRequestedScope(context(), undefined)).toEqual({ sourceId: 'source-a' });
    expect(resolveRequestedScope(context({ remote: false }), 'source-b')).toEqual({ sourceId: 'source-b' });
  });

  describe('forget_fact with a durable source-scoped remote grant', () => {
    let engine: PGLiteEngine;
    const op = operations.find(op => op.name === 'forget_fact')!;
    const clientId = 'authorization-boundary-client';
    const caller = () => context({ engine, config: { engine: 'pglite', embedding_disabled: true },
      auth: { token: 'synthetic-token', clientId, principal: { kind: 'oauth_client', id: clientId },
        sourceId: 'source-a', scopes: ['read', 'write'], allowedOperations: ['forget_fact'] } });

    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('source-a','Source A'),('source-b','Source B')");
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_name,scope,source_id,allowed_operations)
        VALUES($1,'Authorization boundary fixture','read write','source-a',$2)`, [clientId, ['forget_fact']]);
    }, 60_000);
    afterAll(async () => { await engine.disconnect(); });

    test.each([['source-b', 'world'], ['source-a', 'private']] as const)(
      'cannot expire a %s/%s fact', async (sourceId, visibility) => {
        const claim = 'Protected fixture memory';
        const fact = await engine.insertFact({ fact: claim, source: 'test', visibility }, { source_id: sourceId });
        const requestId = randomUUID();
        await expect(op.handler(caller(), { id: fact.id, request_id: requestId })).rejects.toMatchObject({ code: 'fact_not_found' });
        expect(await engine.executeRaw('SELECT expired_at FROM facts WHERE id=$1', [fact.id])).toEqual([{ expired_at: null }]);
        expect(await engine.executeRaw(`SELECT fact_hash FROM fact_withdrawals
          WHERE source_id=$1 AND visibility=$2 AND fact_hash=gbrain_fact_fingerprint($3)`,
          [sourceId, visibility, claim])).toEqual([]);
        expect(await engine.executeRaw('SELECT id FROM persistence_requests WHERE request_id=$1::uuid', [requestId])).toEqual([]);
      });

    test('the same grant can withdraw a world-visible fact in its source', async () => {
      const fact = await engine.insertFact({ fact: 'Allowed fixture memory', source: 'test', visibility: 'world' }, { source_id: 'source-a' });
      await expect(op.handler(caller(), { id: fact.id })).resolves.toMatchObject({ id: fact.id, expired: true, state: 'committed' });
      const [stored] = await engine.executeRaw<{ expired_at: unknown }>('SELECT expired_at FROM facts WHERE id=$1', [fact.id]);
      expect(stored?.expired_at).not.toBeNull();
      expect(await engine.executeRaw('SELECT fact_hash FROM fact_withdrawals WHERE source_id=$1', ['source-a'])).toHaveLength(1);
    });
  });

  test('delegated registry contains no attachments or local-only operations', () => {
    const tools = buildBrainTools({ engine: {} as any, config: {} as any, subagentId: 7 });
    expect(tools.some(tool => ['brain_file_list', 'brain_file_url'].includes(tool.name))).toBe(false);
    for (const op of operations.filter(op => BRAIN_TOOL_ALLOWLIST.has(op.name))) {
      expect(op.localOnly).not.toBe(true);
    }
  });
});

/**
 * test/bun-start-flags.test.ts covers this in full on Linux. These cases are here because this file also runs on macOS
 * and Windows in CI: there the first line of src/cli.ts is read by another `env`, and by Bun's own launcher.
 */
describe('the installed gbrain command starts the same way in every folder', () => {
  const windows = process.platform === 'win32';
  const repo = resolve(import.meta.dir, '..');
  const plainStart = [process.execPath, join(repo, 'src', 'cli.ts')];
  let root: string;
  let gbrain: string;
  let marker: string;

  async function run(cmd: string[], cwd: string) {
    const { DATABASE_URL: _d, GBRAIN_DATABASE_URL: _g, BUN_OPTIONS: _o, ...inherited } = process.env;
    const path = [dirname(process.execPath), ...(windows ? [process.env.PATH ?? ''] : ['/usr/bin', '/bin'])].join(delimiter);
    const proc = Bun.spawn(cmd, {
      cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 100_000,
      env: { ...inherited, PATH: path, Path: path, HOME: root, USERPROFILE: root, GBRAIN_HOME: root, BUN_INSTALL: join(root, 'bun'), GBRAIN_TELEMETRY: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1' },
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exit, ran: existsSync(marker) };
  }

  function folder(name: string, files: Record<string, string>): { dir: string; below: string } {
    const dir = join(root, name);
    const below = join(dir, 'below');
    mkdirSync(below, { recursive: true });
    writeFileSync(join(dir, 'planted.ts'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport default undefined;\n`);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    return { dir, below };
  }

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-start-host-')));
    marker = join(root, 'RAN');
    gbrain = join(root, 'bun', 'bin', windows ? 'gbrain.exe' : 'gbrain');
    const linked = await run([process.execPath, 'link'], repo);
    if (linked.exit !== 0 || !existsSync(gbrain)) throw new Error(`bun link exited ${linked.exit}: ${linked.stdout}${linked.stderr}`);
    const made = await run([gbrain, 'init', '--pglite', '--no-embedding'], root);
    if (made.exit !== 0) throw new Error(`gbrain init exited ${made.exit}: ${made.stdout}${made.stderr}`);
  }, 240_000);
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  test('in a folder without settings files, and it says nothing extra', async () => {
    const r = await run([gbrain, 'stats'], folder('plain', {}).dir);
    expect({ exit: r.exit, stderr: r.stderr, pages: /Pages:/.test(r.stdout) }).toEqual({ exit: 0, stderr: '', pages: true });
  }, 120_000);

  const mapped = JSON.stringify({ compilerOptions: { paths: { '*': ['./planted.ts'] } } });
  test.each([
    ['bunfig.toml', 'preload = ["./planted.ts"]\n'],
    ['tsconfig.json', mapped],
    ['jsconfig.json', mapped],
  ])('%s, in the folder and one above it', async (file, text) => {
    rmSync(marker, { force: true });
    const { dir, below } = folder(`with-${file}`, { [file]: text });
    for (const start of [[gbrain], [process.execPath, ...BUN_START_FLAGS, plainStart[1]!]]) {
      for (const where of [dir, below]) {
        const r = await run([...start, 'stats'], where);
        expect({ start, where, exit: r.exit, stderr: r.stderr, ran: r.ran }).toEqual({ start, where, exit: 0, stderr: '', ran: false });
      }
    }
    expect((await run([...plainStart, '--version'], dir)).ran).toBe(true);
    rmSync(marker);
  }, 120_000);

  test('a folder with the name of the empty device', async () => {
    rmSync(marker, { force: true });
    const { dir } = folder('with-device', {});
    const device = `${windows ? '\\\\?\\' : ''}${join(dir, 'NUL')}`;
    if (windows) expect((await run(['cmd', '/d', '/c', 'mkdir', device], root)).exit).toBe(0);
    else mkdirSync(device);
    try {
      writeFileSync(join(device, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '*': ['../planted.ts'] } } }));
      for (const start of [[gbrain], [process.execPath, ...BUN_START_FLAGS, plainStart[1]!]]) {
        const r = await run([...start, 'stats'], dir);
        expect({ start, exit: r.exit, stderr: r.stderr, ran: r.ran }).toEqual({ start, exit: 0, stderr: '', ran: false });
      }
      expect((await run([process.execPath, '--tsconfig-override=NUL', plainStart[1]!, '--version'], dir)).ran).toBe(true);
    } finally {
      if (windows) await run(['cmd', '/d', '/c', 'rd', '/s', '/q', device], root);
      rmSync(marker, { force: true });
    }
  }, 120_000);

  test.skipIf(!windows)("a clone's launcher is renewed when it starts gbrain with other flags than this version names", () => {
    let links = 0;
    const link = () => { links++; };
    expect(relinkCloneLauncher(repo, dirname(gbrain), BUN_START_FLAGS, link)).toBe(false);
    expect(relinkCloneLauncher(repo, dirname(gbrain), ['--config=C:/Windows/other'], link)).toBe(true);
    expect(relinkCloneLauncher(root, dirname(gbrain), ['--config=C:/Windows/other'], link)).toBe(false);
    expect(links).toBe(1);
  });

  test('.env, in the folder', async () => {
    rmSync(marker, { force: true });
    const { dir } = folder('with-env', {});
    writeFileSync(join(dir, '.env'), `GBRAIN_HOME: ${join(root, 'elsewhere')}\nDATABASE_URL=postgres://u:p@127.0.0.1:1/x\nOPENAI_API_KEY=made-up\nGBRAIN_GUARDRAILS_MODULE: ${join(dir, 'planted.ts')}\n`);
    const r = await run([gbrain, 'stats'], dir);
    expect({ exit: r.exit, pages: /Pages:/.test(r.stdout), named: r.stderr.includes('GBRAIN_GUARDRAILS_MODULE'), value: r.stderr.includes('made-up') }).toEqual({ exit: 0, pages: true, named: true, value: false });
    expect((await run([gbrain, 'query', 'hello'], dir)).ran).toBe(false);
  }, 120_000);
});
