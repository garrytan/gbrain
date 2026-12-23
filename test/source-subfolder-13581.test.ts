/**
 * #13581: every folder below a source belongs to that source. The lookup compared paths with a hardcoded `/`, and Windows
 * paths use `\`, so there only the source's top folder matched and a save from a subfolder went to `default`. Real folders,
 * so the Windows job of test.yml runs this with Windows paths.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolveRegisteredLocalPathSource, resolveSourceForRepoPath, resolveSourceId, resolveSourceWithTier } from '../src/core/source-resolver.ts';
import { stubSourceMembers } from './helpers/source-members-stub.ts';
import { withEnv } from './helpers/with-env.ts';

describe('every folder below a source belongs to that source', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13581-')));
  const notes = join(root, 'notes'), nested = join(notes, 'projects', 'team'), sibling = join(root, 'notes-old');
  const engine = {
    kind: 'pglite', getConfig: async () => null,
    ...stubSourceMembers([{ id: 'default' }, { id: 'notes', local_path: notes }, { id: 'team', local_path: nested }]),
  } as unknown as BrainEngine;
  beforeAll(() => { for (const dir of [join(nested, 'plans', 'spring'), join(sibling, 'inbox')]) mkdirSync(dir, { recursive: true }); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** What each of the four lookups says about a folder. */
  const lookups = (dir: string) => withEnv({ GBRAIN_SOURCE: undefined }, async () => ({
    id: await resolveSourceId(engine, null, dir),
    tier: (await resolveSourceWithTier(engine, null, dir)).tier,
    registered: await resolveRegisteredLocalPathSource(engine, dir),
    repo: (await resolveSourceForRepoPath(engine, dir))?.source_id ?? null,
  }));

  test('the top folder and every depth below it', async () => {
    for (const dir of [notes, join(notes, 'projects')]) expect(await lookups(dir)).toEqual({ id: 'notes', tier: 'local_path', registered: 'notes', repo: 'notes' });
  });

  test('inside a source within a source, the inner one wins', async () => {
    for (const dir of [nested, join(nested, 'plans'), join(nested, 'plans', 'spring')]) {
      expect(await lookups(dir)).toEqual({ id: 'team', tier: 'local_path', registered: 'team', repo: 'team' });
    }
  });

  test.if(process.platform === 'win32')('a folder typed in other letter case, as after `cd C:\\\\NOTES`', async () => {
    expect(await lookups(join(notes, 'projects').toUpperCase())).toEqual({ id: 'notes', tier: 'local_path', registered: 'notes', repo: 'notes' });
  });

  test('a folder whose name only starts the same, or the folder above, belongs to no source', async () => {
    for (const dir of [sibling, join(sibling, 'inbox'), root]) expect(await lookups(dir)).toMatchObject({ registered: null, repo: null, tier: expect.not.stringContaining('local_path') });
  });
});
