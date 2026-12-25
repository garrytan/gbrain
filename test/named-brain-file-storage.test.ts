/** File storage follows the brain that was named, on PGLite and through the shared file tools. The PostgreSQL pair is test/e2e/named-brain-file-storage-postgres.test.ts. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { persistenceSocketPathForConfig } from '../src/core/persistence/ipc.ts';
import { __resetBackupNoticeForTests, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { fileHashes } from './helpers/two-postgres-brains.ts';

const TEAM = 'example-team';

describe('two PGLite brains', () => {
  let root: string;
  let storage: string;
  let dir: string;
  const teamPath = () => join(root, 'team.pglite');
  const gbrain = (...args: string[]) => runCli(args, { home: root, cwd: root, timeoutMs: 120_000, env: { GBRAIN_BRAIN_ID: undefined, GBRAIN_MOUNTS_PATH: undefined } });

  const serve = async (cwd: string) => {
    const env = Object.fromEntries(Object.entries({ ...process.env, HOME: root, GBRAIN_HOME: root, GBRAIN_BRAIN_ID: undefined, GBRAIN_MOUNTS_PATH: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined })
      .filter((entry): entry is [string, string] => entry[1] !== undefined));
    const client = new Client({ name: 'named-storage', version: '1' }, { capabilities: {} });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', join(import.meta.dir, '..', 'src', 'cli.ts'), 'serve'], env, cwd, stderr: 'ignore' }));
    return client;
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'named-storage-'));
    storage = join(root, 'main-storage');
    dir = join(root, 'attachments');
    for (const path of [storage, dir, join(root, '.gbrain'), join(root, 'team-clone')]) mkdirSync(path);
    for (const path of [join(root, 'main.pglite'), teamPath()]) {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite', database_path: path });
      await engine.initSchema();
      if (path === teamPath()) {
        await engine.putPage('people/example', { type: 'person', title: 'Example', compiled_truth: 'Example person.', timeline: '' });
        await engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash)
          SELECT source_id, slug, id, 'floor-plan.txt', 'people/example/floor-plan.txt', 'text/plain', 1, 'sha256:00' FROM pages WHERE slug = 'people/example'`);
      }
      await engine.disconnect();
    }
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(root, 'main.pglite'), embedding_disabled: true, storage: { backend: 'local', localPath: storage } }), { mode: 0o600 });
    writeFileSync(join(root, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: TEAM, path: join(root, 'team-clone'), engine: 'pglite', database_path: teamPath() }] }), { mode: 0o600 });
    writeFileSync(join(dir, 'floor-plan.txt'), 'example floor plan\n');
    const stored = join(storage, 'people/example/floor-plan.txt');
    mkdirSync(dirname(stored), { recursive: true });
    writeFileSync(stored, 'the main brain\'s own file\n');
    const mirrored = await gbrain('files', 'mirror', dir);
    expect(mirrored.exitCode, mirrored.stderr).toBe(0);
  }, 180_000);
  afterAll(() => { __resetBackupNoticeForTests(); rmSync(root, { recursive: true, force: true }); });

  for (const [name, args] of [
    ['files redirect', () => ['files', 'redirect', dir]],
    ['files upload', () => ['files', 'upload', join(dir, 'floor-plan.txt'), '--page', 'people/example']],
    ['file_upload', () => ['call', 'file_upload', JSON.stringify({ path: join(dir, 'floor-plan.txt'), page_slug: 'people/other' })]],
    ['file_url', () => ['call', 'file_url', JSON.stringify({ storage_path: 'people/example/floor-plan.txt' })]],
  ] as const) {
    test(`${name} stops for a named brain and says it has no file storage`, async () => {
      const before = [fileHashes(storage), fileHashes(dir)];
      const run = await gbrain('--brain', TEAM, ...args());
      expect([fileHashes(storage), fileHashes(dir)]).toEqual(before);
      expect(run.exitCode).toBeGreaterThan(0);
      expect(run.stderr).toContain(`brain "${TEAM}" has no file storage`);
    }, 120_000);
  }

  test('a server for a named brain refuses the main brain\'s file storage too', async () => {
    const before = fileHashes(storage);
    // A remote caller may only upload from the server's working folder.
    const served = mkdtempSync(join(process.cwd(), '.named-brain-file-storage-'));
    writeFileSync(join(served, 'floor-plan.txt'), 'example floor plan\n');
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
    try {
      await withEnv({ GBRAIN_HOME: root, GBRAIN_BRAIN_ID: TEAM }, async () => {
        for (const remote of [true, false]) {
          const result = await dispatchToolCall(engine, 'file_upload', { path: join(served, 'floor-plan.txt') }, { remote, transport: 'stdio', sourceId: 'default' });
          expect(result.content[0]!.text).toContain(`brain \\"${TEAM}\\" has no file storage`);
        }
      });
    } finally {
      await engine.disconnect();
      rmSync(served, { recursive: true, force: true });
    }
    expect(fileHashes(storage)).toEqual(before);
  }, 60_000);

  for (const pin of [undefined, 'host']) {
    test(`a running server keeps refusing after its .gbrain-mount file ${pin ? 'names the main brain' : 'is removed'}`, async () => {
      const before = fileHashes(storage);
      const served = join(root, 'served');
      mkdirSync(served, { recursive: true });
      writeFileSync(join(served, '.gbrain-mount'), TEAM);
      writeFileSync(join(served, 'new-plan.txt'), 'another example plan\n');
      const client = await serve(served);
      try {
        const page = await client.callTool({ name: 'get_page', arguments: { slug: 'people/example' } });
        expect(JSON.stringify(page.content)).toContain('Example person.');
        rmSync(join(served, '.gbrain-mount'));
        if (pin) writeFileSync(join(served, '.gbrain-mount'), pin);
        const upload = await client.callTool({ name: 'file_upload', arguments: { path: join(served, 'new-plan.txt') } });
        expect(fileHashes(storage)).toEqual(before);
        expect(JSON.stringify(upload.content)).toContain('has no file storage');
      } finally {
        await client.close();
      }
    }, 120_000);
  }

  test('a main-brain server that waited for its database never answers on the named brain\'s socket', async () => {
    const served = join(root, 'served-main');
    mkdirSync(served);
    const holder = await serve(root);
    const client = await serve(served);
    try {
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['gbrain_status']);
      writeFileSync(join(served, '.gbrain-mount'), TEAM);
      await holder.close();
      const mainSocket = persistenceSocketPathForConfig({ engine: 'pglite', database_path: join(root, 'main.pglite') })!;
      const teamSocket = persistenceSocketPathForConfig({ engine: 'pglite', database_path: teamPath() })!;
      for (let i = 0, recovered = false; i < 60 && !(recovered && (existsSync(mainSocket) || existsSync(teamSocket))); i++) {
        recovered ||= JSON.stringify((await client.callTool({ name: 'gbrain_status', arguments: {} })).content).includes('recovered');
        await Bun.sleep(500);
      }
      expect({ main: existsSync(mainSocket), team: existsSync(teamSocket) }).toEqual({ main: true, team: false });
    } finally {
      await holder.close();
      await client.close();
    }
  }, 120_000);

  test('a purge reports the attachment it could not delete and leaves the main brain\'s file alone', async () => {
    const before = fileHashes(storage);
    const shown = await gbrain('--brain', TEAM, 'delete', 'people/example', '--purge', '--dry-run', '--json');
    const run = await gbrain('--brain', TEAM, 'delete', 'people/example', '--purge', '--expected-revision', JSON.parse(shown.stdout).expected_revision, '--json');
    // Purged, with a file left that the purge names.
    expect(run.exitCode, run.stderr).toBe(19);
    expect(fileHashes(storage)).toEqual(before);
    expect(run.stdout).toContain('people/example/floor-plan.txt');
  }, 120_000);
});
