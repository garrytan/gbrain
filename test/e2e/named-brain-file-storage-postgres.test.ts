/** File storage belongs to the main brain: a command for another brain never uploads to it, reads from it, deletes from it, or removes a local original. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileHashes, TEAM, TwoPostgresBrains } from '../helpers/two-postgres-brains.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

describeDb('file storage when a named brain is chosen', () => {
  const brains = new TwoPostgresBrains(DATABASE_URL!);
  let storage: string;
  let dir: string;
  const main = async (...args: string[]) => {
    const run = await brains.gbrain(args);
    expect(run.exitCode, run.stderr).toBe(0);
  };
  const files = (engine: typeof brains.own) => engine.executeRaw('SELECT source_id, page_slug, storage_path, content_hash FROM files ORDER BY id');
  const everything = async () => ({ stored: fileHashes(storage), local: fileHashes(dir), own: await files(brains.own), team: await files(brains.team) });

  beforeAll(() => brains.open(), 180_000);
  afterAll(() => brains.close(), 60_000);
  beforeEach(async () => {
    await brains.reset();
    storage = brains.folder('main-storage');
    brains.writeSettings({ storage: { backend: 'local', localPath: storage } });
    dir = brains.folder('attachments');
    writeFileSync(join(dir, 'floor-plan.txt'), 'example floor plan\n');
  }, 60_000);
  afterEach(() => brains.removeHome());

  for (const [command, prepare, args] of [
    ['redirect', async () => { await main('files', 'mirror', dir); }, () => ['redirect', dir]],
    ['restore', async () => { await main('files', 'mirror', dir); await main('files', 'redirect', dir); }, () => ['restore', dir]],
    ['upload', async () => {}, () => ['upload', join(dir, 'floor-plan.txt'), '--page', 'people/example']],
    ['sync', async () => {}, () => ['sync', dir]],
    ['mirror', async () => {}, () => ['mirror', dir]],
    ['upload-raw', async () => { writeFileSync(join(dir, 'large.bin'), Buffer.alloc(101 * 1024 * 1024)); }, () => ['upload-raw', join(dir, 'large.bin'), '--page', 'people/example']],
  ] as const) {
    test(`files ${command} is refused and changes nothing`, async () => {
      await prepare();
      const before = await everything();
      const run = await brains.gbrain(['--brain', TEAM, 'files', ...args()]);
      expect(await everything()).toEqual(before);
      expect(run.exitCode, run.stdout).toBeGreaterThan(0);
      expect(run.stderr).toContain(`"${TEAM}"`);
    }, 180_000);

    test(`files ${command} still works on the main brain while another one is mounted`, async () => {
      await prepare();
      const before = await everything();
      await main('files', ...args());
      expect(await everything()).not.toEqual(before);
      expect(await files(brains.team)).toEqual([]);
    }, 180_000);
  }

  test('purging a page from a named brain leaves the main brain\'s stored file with the same path', async () => {
    const stored = join(storage, 'people/example/floor-plan.txt');
    mkdirSync(dirname(stored), { recursive: true });
    writeFileSync(stored, 'the main brain\'s own file\n');
    await brains.team.putPage('people/example', { type: 'person', title: 'Example', compiled_truth: 'Example person.', timeline: '' });
    await brains.team.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash)
      SELECT source_id, slug, id, 'floor-plan.txt', 'people/example/floor-plan.txt', 'text/plain', 1, 'sha256:00' FROM pages WHERE slug = 'people/example'`);
    const before = fileHashes(storage);
    const shown = await brains.gbrain(['--brain', TEAM, 'delete', 'people/example', '--purge', '--dry-run', '--json']);
    const run = await brains.gbrain(['--brain', TEAM, 'delete', 'people/example', '--purge', '--expected-revision', JSON.parse(shown.stdout).expected_revision, '--json']);
    expect(fileHashes(storage)).toEqual(before);
    expect(await brains.slugs(brains.team), run.stderr).toEqual([]);
    expect(run.stdout).toContain('people/example/floor-plan.txt');
  }, 180_000);

  test('a server whose named brain was unreachable at first reconnects to that brain, not to the one its folder names later', async () => {
    const person = (title: string) => ({ type: 'person' as const, title, compiled_truth: `${title} person.`, timeline: '' });
    await brains.own.putPage('people/example', person('Main'));
    await brains.team.putPage('people/example', person('Team'));
    const before = fileHashes(storage);
    const served = brains.folder('served', TEAM);
    writeFileSync(join(served, 'new-plan.txt'), 'another example plan\n');
    brains.mount(true, 'postgresql://postgres:fake@127.0.0.1:1/none');
    const client = await brains.serve(served);
    try {
      rmSync(join(served, '.gbrain-mount'));
      brains.mount(true);
      let page = '';
      for (let i = 0; i < 40 && !page.includes(' person.'); i++) {
        page = JSON.stringify((await client.callTool({ name: 'get_page', arguments: { slug: 'people/example' } })).content);
        if (!page.includes(' person.')) await Bun.sleep(500);
      }
      expect(page).toContain('Team person.');
      const upload = await client.callTool({ name: 'file_upload', arguments: { path: join(served, 'new-plan.txt') } });
      expect(JSON.stringify(upload.content)).toContain('has no file storage');
      expect(fileHashes(storage)).toEqual(before);
    } finally {
      await client.close();
    }
  }, 180_000);
});
