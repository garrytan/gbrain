/**
 * The shadow child judges a read by the options it asked, also when they arrive escaped (codec.ts `$obj`).
 *
 * Authoring gate (docs/TESTING.md): (1) protects criterion 6 from a missed leak: an options object holding a key the codec
 * uses as a type tag is encoded as `{ "$obj": {...} }`, and the leak check read `excludePrivate` off that wrapper, found
 * none, and let a private row through as a plain difference. (2) Fails when such a read whose Rust answer holds a private
 * row is anything but `privacy_diverged` / `private_row_returned`, on the first read and on its rerun. (3) The existing
 * leak tests pass plain options only. (4) A real PGLite primary and the real supervisor; only the Rust engine is a fake.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { startRig, type Rig } from './helpers/shadow-stable-harness.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

let engine: PGLiteEngine;
let dataDir: string;
const rigs: Rig[] = [];
beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-escaped-'));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: dataDir } as never);
  await engine.initSchema();
  await engine.putPage('open/a', { type: 'note', title: 'A', compiled_truth: 'a', timeline: '' });
}, 120_000);
afterEach(() => { for (const r of rigs.splice(0)) r.cleanup(); });
afterAll(async () => { await engine.disconnect(); rmSync(dataDir, { recursive: true, force: true }); });

/** Options whose `$date` key makes the codec escape the whole object; the primary ignores the key. */
const OPTS = { limit: 100, excludePrivate: true, $date: 'not a tag' };
/** A row the read's `excludePrivate` hides: private by its frontmatter. */
const PRIVATE = { slug: 'hidden/x', source_id: 'default', title: 'hidden', type: 'note', frontmatter: { visibility: 'private' } };

describe('a read whose options arrive escaped', () => {
  test('the options really are escaped on the wire', () => {
    expect(encodeValue([OPTS])).toEqual([{ $obj: { limit: 100, excludePrivate: true, $date: 'not a tag' } }]);
  });

  test('a private row in the first Rust answer is privacy_diverged', async () => {
    const rig = await startRig({ primary: engine, unseeded: true });
    rigs.push(rig);
    rig.rust.listPages = async () => [...await engine.listPages(OPTS as never), PRIVATE];
    await rig.engine.listPages(OPTS as never);
    const [row] = await rig.finish();
    expect(row).toMatchObject({ op: 'listPages', outcome: 'privacy_diverged', reason: 'private_row_returned', private_read: true }); // before the fix: a diff the leak check never saw
  });

  test('a private row in the rerun\'s Rust answer is privacy_diverged', async () => {
    const rig = await startRig({ primary: engine });
    rigs.push(rig);
    let calls = 0; // the sample holds a row the privacy check cannot judge, so it gets a rerun; the rerun holds the private row
    rig.rust.listPages = async () => { const own = await engine.listPages(OPTS as never); return ++calls === 1 ? [...own, { title: 'no page identity' }] : [...own, PRIVATE]; };
    await rig.settled();
    await rig.engine.listPages(OPTS as never);
    const [row] = await rig.finish();
    expect(row).toMatchObject({ op: 'listPages', outcome: 'privacy_diverged', reason: 'private_row_returned', rerun: 'differed' }); // before the fix: skipped:privacy_check_incomplete
  });
});
