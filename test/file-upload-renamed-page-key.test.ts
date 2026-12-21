/**
 * An upload stores its bytes at `<page slug>/<file name>`. A page renamed away from that slug keeps its attachment under
 * the old key (the files row follows the page, the object does not move). An upload of another file with the same name
 * to the old slug, where no page lives now, must not write over that object.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runFiles } from '../src/commands/files.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;
let store: string;
let n = 0;

const ctx = () => ({
  engine, config: { engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: store } },
  logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default',
}) as never;
const upload = (path: string, page_slug: string) => operationsByName.file_upload!.handler(ctx(), { path, page_slug });
const page = (slug: string) =>
  engine.putPage(slug, { title: slug, type: 'note', compiled_truth: `${slug}.`, timeline: '', frontmatter: {} });

function file(name: string, bytes: string): string {
  const dir = join(root, `in-${++n}`);
  mkdirSync(dir);
  writeFileSync(join(dir, name), bytes);
  return join(dir, name);
}

async function cli(args: string[]): Promise<void> {
  const quiet = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
  try {
    await withEnv({ GBRAIN_HOME: join(root, 'home') }, () => runFiles(engine, args));
  } finally {
    for (const spy of quiet) spy.mockRestore();
  }
}

/** The attachments a page lists, each with the bytes the store holds under its key. */
async function attachments(slug: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ storage_path: string }>(
    `SELECT f.storage_path FROM files f JOIN pages p ON p.id = f.page_id
      WHERE p.slug = $1 AND p.source_id = 'default' ORDER BY f.storage_path`, [slug]);
  return rows.map(row => {
    const object = join(store, row.storage_path);
    return `${row.storage_path}: ${existsSync(object) ? readFileSync(object, 'utf8') : '(no object)'}`;
  });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-upload-renamed-key-'));
  store = join(root, 'store');
  mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
  writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: store } }));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe('an upload never writes over the attachment of a page renamed away from its slug', () => {
  test('file_upload: no page at the old slug', async () => {
    await page('inbox/scan-2');
    await upload(file('scan.pdf', 'alice-example scan'), 'inbox/scan-2');
    await engine.updateSlug('inbox/scan-2', 'people/alice-example-2');
    await upload(file('scan.pdf', 'bob-example scan'), 'inbox/scan-2').catch(() => undefined); // refusing is fine; overwriting is not
    expect(await attachments('people/alice-example-2')).toEqual(['inbox/scan-2/scan.pdf: alice-example scan']);
  });

  test('gbrain files upload: no page at the old slug', async () => {
    await page('inbox/scan-3');
    await cli(['upload', file('scan.pdf', 'alice-example scan'), '--page', 'inbox/scan-3']);
    await engine.updateSlug('inbox/scan-3', 'people/alice-example-3');
    await cli(['upload', file('scan.pdf', 'bob-example scan'), '--page', 'inbox/scan-3']).catch(() => undefined);
    expect(await attachments('people/alice-example-3')).toEqual(['inbox/scan-3/scan.pdf: alice-example scan']);
  });

  test('gbrain files upload-raw (object storage lane): no page at the old slug', async () => {
    await page('inbox/photo-4');
    await cli(['upload-raw', file('photo.png', 'alice-example photo'), '--page', 'inbox/photo-4']);
    await engine.updateSlug('inbox/photo-4', 'people/alice-example-4');
    await cli(['upload-raw', file('photo.png', 'bob-example photo'), '--page', 'inbox/photo-4']).catch(() => undefined);
    expect(await attachments('people/alice-example-4')).toEqual(['inbox/photo-4/photo.png: alice-example photo']);
  });

  test('control: a new version of the same page\'s attachment still replaces it', async () => {
    await page('companies/acme-example-5');
    await upload(file('invoice.pdf', 'january'), 'companies/acme-example-5');
    await expect(upload(file('invoice.pdf', 'february'), 'companies/acme-example-5')).resolves.toMatchObject({ status: 'uploaded' });
    expect(await attachments('companies/acme-example-5')).toEqual(['companies/acme-example-5/invoice.pdf: february']);
  });
});
