/**
 * A directory anywhere under a registered source's local_path resolves to that
 * source, at every depth and on every platform. On Windows realpath returns
 * backslash paths, so a containment test that appends a hard-coded '/' only
 * ever matched the source root itself and a subfolder fell through to
 * `default`. The containment check is the separator-aware
 * resolvedPrefixContained: a sibling sharing the name prefix never matches,
 * and the deepest registered source wins.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRegisteredLocalPathSource, resolveSourceForRepoPath, resolveSourceId, resolveSourceWithTier } from '../src/core/source-resolver.ts';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-subfolder-')));
const alpha = join(work, 'alpha');
const alphaTwo = join(work, 'alpha-two');
const inner = join(alpha, 'inner');
const beta = join(work, 'beta');
const outside = join(work, 'elsewhere');
let engine: PGLiteEngine;

beforeAll(async () => {
  for (const d of [join(alpha, 'sub', 'deep'), join(alphaTwo, 'x'), join(inner, 'z'), beta, outside]) mkdirSync(d, { recursive: true });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const [id, p] of [['alpha', alpha], ['alpha-two', alphaTwo], ['inner', inner], ['beta', beta]]) {
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path', [id, p]);
  }
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(work, { recursive: true, force: true });
});

async function resolveAll(cwd: string) {
  return {
    cwd,
    id: await resolveSourceId(engine, null, cwd),
    tier: (await resolveSourceWithTier(engine, null, cwd)).tier,
    registered: await resolveRegisteredLocalPathSource(engine, cwd),
    repoPath: (await resolveSourceForRepoPath(engine, cwd))?.source_id ?? null,
  };
}

describe('a subfolder of a registered source resolves to that source', () => {
  test('the root and every depth below it resolve to the source, at tier local_path', async () => {
    for (const cwd of [alpha, join(alpha, 'sub'), join(alpha, 'sub', 'deep')]) {
      expect(await resolveAll(cwd)).toEqual({ cwd, id: 'alpha', tier: 'local_path', registered: 'alpha', repoPath: 'alpha' });
    }
  });

  test('a sibling whose name shares the prefix is its own source, never the shorter one', async () => {
    for (const cwd of [alphaTwo, join(alphaTwo, 'x')]) {
      expect(await resolveAll(cwd)).toEqual({ cwd, id: 'alpha-two', tier: 'local_path', registered: 'alpha-two', repoPath: 'alpha-two' });
    }
  });

  test('the deepest registered source wins inside a nested one', async () => {
    for (const cwd of [inner, join(inner, 'z')]) {
      expect(await resolveAll(cwd)).toEqual({ cwd, id: 'inner', tier: 'local_path', registered: 'inner', repoPath: 'inner' });
    }
  });

  test('a directory outside every source matches none of them', async () => {
    for (const cwd of [outside, work]) {
      const r = await resolveAll(cwd);
      expect(r.registered).toBeNull();
      expect(r.repoPath).toBeNull();
      expect(['alpha', 'alpha-two', 'inner', 'beta']).not.toContain(r.id);
    }
  });
});
