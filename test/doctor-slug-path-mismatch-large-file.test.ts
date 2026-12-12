/**
 * `slug_path_mismatch`: an existing recorded file above the stamp reader's byte limit was classified as missing, so the
 * check reported ok without reading a stamp. It must count as unread and leave health unknown; a small stamped file passes.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { slugPathMismatchEntry } from '../src/commands/doctor/checks/slug-path-mismatch.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

setDefaultTimeout(60_000);

describe('slug_path_mismatch large recorded file', () => {
  let engine: BrainEngine;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-slug-large-'));

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); }, 60_000);

  async function setup(id: string, slug: string): Promise<string> {
    const root = join(home, id);
    mkdirSync(root, { recursive: true });
    await engine.executeRaw("INSERT INTO sources(id, name, local_path, config) VALUES ($1, $1, $2, '{}')", [id, root]);
    await engine.transaction(tx => withCoordinatedWrite(tx, [id], () =>
      tx.putPage(slug, { type: 'note', title: 'Example', compiled_truth: 'example body', timeline: '' }, { sourceId: id }), TEST_WRITE_ATTRIBUTION));
    await engine.executeRaw('UPDATE pages SET source_path=$3 WHERE source_id=$1 AND slug=$2', [id, slug, `${slug}.md`]);
    return join(root, `${slug}.md`);
  }
  const run = async (id: string) => ((await slugPathMismatchEntry.run({ engine, sourceIds: [id] } as unknown as DoctorContext)) as Check[])[0]!;

  test('a file one byte above 1 MiB counts as unread, not missing', async () => {
    const file = await setup('source-large', 'pearl--bay');
    writeFileSync(file, 'x'.repeat((1 << 20) + 1));
    const check = await run('source-large');
    const details = check.details as { files: { file_missing: number; not_read: number } };
    expect({ status: check.status, missing: details.files.file_missing, unread: details.files.not_read }).toEqual({ status: 'warn', missing: 0, unread: 1 });
  });

  test('a small file with the slug stamp still passes', async () => {
    const file = await setup('source-small', 'pearl--bay');
    writeFileSync(file, '---\ntype: note\ntitle: Example\nslug: pearl--bay\n---\n\nexample body\n');
    const check = await run('source-small');
    expect(check.status).toBe('ok');
  });
});
