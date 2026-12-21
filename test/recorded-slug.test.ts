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
  await engine.transaction(tx => withCoordinatedWrite(tx, ['orchard'], async () => {
    await tx.putPage('plum', { type: 'note', title: 'Plum', compiled_truth: 'Spring' }, { sourceId: 'orchard' });
    await tx.putPage('docs/guide', { type: 'note', title: 'Guide', compiled_truth: 'MDX doc' }, { sourceId: 'orchard' });
    await tx.putPage('src-app-ts', { type: 'code', title: 'app.ts', compiled_truth: 'export const x = 1;', page_kind: 'code' }, { sourceId: 'orchard' });
    await tx.putPage('src-core-auth-ts', { type: 'code', title: 'auth.ts', compiled_truth: 'export const y = 2;', page_kind: 'code' }, { sourceId: 'orchard' });
    await tx.putPage('people/alice-smith', { type: 'person', title: 'Alice Smith', compiled_truth: 'Person' }, { sourceId: 'orchard' });
    await tx.putPage('media/logo.png', { type: 'note', title: 'logo.png', compiled_truth: '', page_kind: 'image' }, { sourceId: 'orchard' });
  }, TEST_WRITE_ATTRIBUTION));
  await engine.executeRaw("UPDATE pages SET source_path='cherry.md' WHERE slug='plum' AND source_id='orchard'");
  await engine.executeRaw("UPDATE pages SET source_path='docs/guide.mdx' WHERE slug='docs/guide' AND source_id='orchard'");
  await engine.executeRaw("UPDATE pages SET source_path='People/Alice Smith.md' WHERE slug='people/alice-smith' AND source_id='orchard'");
  await engine.executeRaw("UPDATE pages SET source_path='src/app.ts', page_kind='code' WHERE slug='src-app-ts' AND source_id='orchard'");
  await engine.executeRaw("UPDATE pages SET source_path='src/core/auth.ts', page_kind='code' WHERE slug='src-core-auth-ts' AND source_id='orchard'");
  await engine.executeRaw("UPDATE pages SET source_path='assets/logo.png', page_kind='image' WHERE slug='media/logo.png' AND source_id='orchard'");
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

test('renamed plain-slug file warns until stamped, while matching .mdx and code pages are not scanned as candidates (#12901)', async () => {
  const run = async () => {
    const res = await slugPathMismatchEntry.run({
      engine, sourceId: 'orchard', sourceIds: ['orchard'], remote: false,
    } as unknown as DoctorContext);
    if (!Array.isArray(res)) throw new Error('expected Check[]');
    return res[0] as Check & { details: { count: number; inspected: number; files: Record<string, number> } };
  };

  writeFileSync(join(root, 'cherry.md'), '---\ntitle: Plum\n---\nSpring\n');
  const unstamped = await run();
  expect(unstamped.status).toBe('warn');
  expect(unstamped.details.count).toBe(1);
  expect(unstamped.details.files.unstamped).toBe(1);
  // Only the renamed page (plum -> cherry.md) should enter the candidate scan; matching .mdx and code pages are skipped.
  expect(unstamped.details.inspected).toBe(1);

  writeFileSync(join(root, 'cherry.md'), '---\nslug: plum\ntitle: Plum\n---\nSpring\n');
  const stamped = await run();
  expect(stamped.status).toBe('ok');
  expect(stamped.details.files.stamped).toBe(1);
  expect(stamped.details.inspected).toBe(1);
});
