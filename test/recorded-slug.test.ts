import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { slugPathMismatchEntry } from '../src/commands/doctor/checks/slug-path-mismatch.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';

let engine: PGLiteEngine;
let root: string;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'orchard-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw("INSERT INTO sources(id, name, local_path) VALUES ('orchard', 'Orchard', $1)", [root]);
  await engine.transaction(tx => withCoordinatedWrite(tx, ['orchard'], () =>
    tx.putPage('plum', { type: 'note', title: 'Plum', compiled_truth: 'Spring' }, { sourceId: 'orchard' }),
    TEST_WRITE_ATTRIBUTION));
  await engine.executeRaw("UPDATE pages SET source_path='cherry.md' WHERE slug='plum' AND source_id='orchard'");
});
afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

test('a renamed file needs a stamp even for a plain slug', async () => {
  const run = async () => (await slugPathMismatchEntry.run({
    engine, sourceIds: ['orchard'],
  } as unknown as DoctorContext) as Check[])[0]!;
  const file = join(root, 'cherry.md');
  writeFileSync(file, '# Spring\n');
  expect((await run()).status).toBe('warn');
  writeFileSync(file, '---\nslug: plum\n---\n# Spring\n');
  const checked = await run();
  expect(checked.status).toBe('ok');
  expect(checked.details).toMatchObject({ files: { stamped: 1 } });
});
