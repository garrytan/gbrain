import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-skipped-copy-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('an unchanged copy inherits the page and take when a later commit deletes its original', async () => {
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, async () => {
    const sourceId = 'skipped-copy';
    const repo = join(home, 'repo');
    mkdirSync(join(repo, 'notes'), { recursive: true });
    mkdirSync(join(repo, 'plans'));
    mkdirSync(join(repo, 'excluded'));
    const fixture = await makeGitFixture(repo);
    const original = join(repo, 'notes', 'plan.md');
    writeFileSync(original, '---\nid: release-plan\ntitle: Release plan\n---\n\nShip the update.\n');
    fixture.commitAll('add plan');
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, repo]);
    const sync = (full = false) => performSync(engine, {
      repoPath: repo, sourceId, full, exclude: ['excluded/**'], noPull: true, noEmbed: true, noExtract: true, concurrency: 1,
    });
    await sync();
    const page = await engine.getPage('notes/plan', { sourceId });
    expect(page).toBeTruthy();
    await engine.addTakesBatch([{ page_id: page!.id, row_num: 1, claim: 'The update will ship.', kind: 'bet', holder: 'world', weight: 1 }]);

    copyFileSync(original, join(repo, 'plans', 'plan.md'));
    copyFileSync(original, join(repo, 'notes', 'backup.md'));
    copyFileSync(original, join(repo, 'excluded', 'plan.md'));
    fixture.commitAll('copy plan');
    await sync();
    expect(await engine.getPage('plans/plan', { sourceId })).toBeNull();
    expect(await engine.getPage('notes/backup', { sourceId })).toBeNull();

    rmSync(original);
    fixture.commitAll('remove original');
    const result = await sync();
    expect(result).toMatchObject({ renamed: 1, deleted: 0 });
    expect(await engine.getPage('plans/plan', { sourceId })).toMatchObject({ id: page!.id, source_path: 'plans/plan.md' });
    expect(await engine.listTakes({ sourceId, page_slug: 'plans/plan' })).toMatchObject([{ claim: 'The update will ship.' }]);
    expect((await sync()).status).toBe('up_to_date');
    await sync(true);
    expect(await engine.getPage('plans/plan', { sourceId })).toMatchObject({ id: page!.id });
    expect(await engine.getPage('excluded/plan', { sourceId })).toBeNull();
  });
});
