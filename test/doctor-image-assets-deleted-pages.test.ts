/**
 * doctor `image_assets` counted the files rows of soft-deleted pages. Sync soft-deletes an image's page when the image
 * is removed from the repo, and when it is renamed (the image is published as a new page at the new slug, see
 * `prepareManagedSyncImage`); the old row stays with the deleted page until the purge. So after an image was renamed or
 * deleted, doctor warned "missing from disk ... restore missing files from git, or delete the pages whose file is gone"
 * about a page that is already deleted, until the retention purge ran.
 *
 * Behavioral test through the `buildChecks` seam, as test/doctor-image-assets-remote.test.ts; the image rows come from
 * `importImageFile`, the writer sync uses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importImageFile } from '../src/core/import-file.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { buildChecks, type Check } from '../src/commands/doctor.ts';

let engine: PGLiteEngine;
let repoRoot: string;

/** A valid 1x1 PNG; a trailing byte after IEND gives each image its own bytes. */
const png = (n: number) => Buffer.concat([
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  Buffer.from([n]),
]);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  repoRoot = mkdtempSync(join(tmpdir(), 'gbrain-image-assets-deleted-'));
  mkdirSync(join(repoRoot, 'assets'));
  await engine.setConfig('sync.repo_path', repoRoot);
});

/** Put an image in the repo and import it the way sync does. */
async function importRepoImage(rel: string, n: number): Promise<void> {
  writeFileSync(join(repoRoot, rel), png(n));
  const result = await importImageFile(engine, join(repoRoot, rel), rel, { noEmbed: true });
  expect(result.status).toBe('imported');
}

async function imageAssetsCheck(): Promise<Check> {
  const check = (await buildChecks(engine, [])).find(c => c.name === 'image_assets');
  expect(check).toBeDefined();
  return check!;
}

describe('doctor image_assets leaves out the images of deleted pages', () => {
  test('an image removed from the repo, whose page sync soft-deleted, is not reported missing', async () => {
    await importRepoImage('assets/chart.png', 1);
    unlinkSync(join(repoRoot, 'assets/chart.png'));
    expect(await engine.softDeletePage('assets/chart.png')).not.toBeNull();

    const check = await imageAssetsCheck();
    expect(check.message).not.toContain('missing from disk');
    expect(check.status).toBe('ok');
  });

  test('a renamed image (new page at the new slug, old page soft-deleted) is one image, present', async () => {
    await importRepoImage('assets/diagram.png', 2);
    renameSync(join(repoRoot, 'assets/diagram.png'), join(repoRoot, 'assets/diagram-v2.png'));
    const moved = await importImageFile(engine, join(repoRoot, 'assets/diagram-v2.png'), 'assets/diagram-v2.png', { noEmbed: true });
    expect(moved.status).toBe('imported');
    expect(await engine.softDeletePage('assets/diagram.png')).not.toBeNull();

    const check = await imageAssetsCheck();
    expect(check.status).toBe('ok');
    expect(check.message).toBe('1 image(s) all present on disk');
  });

  test('control: an image of a live page whose file vanished still warns', async () => {
    await importRepoImage('assets/live.png', 3);
    await importRepoImage('assets/gone.png', 4);
    unlinkSync(join(repoRoot, 'assets/gone.png'));

    const check = await imageAssetsCheck();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('1 of 2 image(s) missing from disk (e.g. assets/gone.png)');
  });
});
