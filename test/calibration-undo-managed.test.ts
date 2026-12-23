import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { undoWave } from '../src/core/calibration/undo-wave.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { parseTakesFence, renderTakesFence } from '../src/core/takes-fence.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'calibration-undo-'));
const repo = join(home, 'canonical');
const env = { GBRAIN_HOME: home, GBRAIN_SOURCE: undefined, GBRAIN_BRAIN_ID: 'host' };
const waveVersion = 'v0.36.1.0';
const slug = 'notes/grades';
const automatic = 'gbrain:grade_takes';
let engine: BrainEngine;

function publish(operation: string, params: Record<string, unknown>) {
  return submitPageMutation({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default',
    remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } }, { operation, params: { slug, ...params } });
}

beforeAll(async () => withEnv(env, async () => {
  ({ engine } = await isolatedSharedSkillsEngine());
  mkdirSync(repo);
  await engine.setConfig('sync.repo_path', repo);
  await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [repo]);
  await claimWorktree(engine, 'default', repo);
  await registerLocalWriter(engine, 'cli');
  const content = '---\ntype: note\ntitle: Grades\n---\n\n' + renderTakesFence([1, 2, 3, 4].map(rowNum => ({
    rowNum, claim: `Forecast ${rowNum}`, kind: 'bet', holder: 'world', weight: 0.8, active: true,
  })));
  await publish('put_page', { content });
  const page = await engine.getPage(slug, { sourceId: 'default' });
  await engine.resolveTake(page!.id, 4, { quality: 'partial', resolvedBy: automatic });
  await activatePersistence(engine, { confirmQuiesced: true });
}), 120_000);

afterAll(async () => withEnv(env, async () => {
  if (engine) {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  }
  rmSync(home, { recursive: true, force: true });
}));

test('undo publishes only the wave grade and a later page write preserves the reversal', async () => withEnv(env, async () => {
  for (const [index, grader] of [automatic, 'manual', automatic].entries()) {
    await publish('takes_resolve', { row_num: index + 1, quality: 'incorrect', resolved_by: grader });
  }
  await engine.executeRaw(`INSERT INTO take_grade_cache(take_id,prompt_version,judge_model_id,evidence_signature,wave_version,verdict,confidence,applied)
    SELECT id,'prompt','judge','evidence',CASE WHEN row_num=3 THEN 'another-wave' ELSE $1 END,'incorrect',1,true FROM takes`, [waveVersion]);
  expect((await undoWave(engine, { waveVersion, dryRun: true })).resolutions_reverted).toBe(2);
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  const deleted = await publish('delete_page', { expected_revision: snapshot!.revision });
  const held = await undoWave(engine, { waveVersion }).catch(error => ({ error: error.message }));
  expect(held).toMatchObject({ resolutions_reverted: 0, warnings: [
    expect.stringContaining(`Take #1 on ${slug}`), expect.stringContaining(`Take #4 on ${slug}`),
  ] });
  await publish('restore_page', { expected_revision: deleted.revision });
  const remote = await registerLocalWriter(engine, 'stdio');
  const denied = await withVerifiedLocalRegistration(engine, remote, () => undoWave(engine, { waveVersion }))
    .catch(error => ({ code: error.code }));
  expect(denied).toMatchObject({ code: 'permission_denied' });
  const result = await undoWave(engine, { waveVersion }).catch(error => ({ error: error.message }));
  expect(result).toMatchObject({ resolutions_reverted: 2, grade_cache_unapplied: 2, warnings: [] });

  const graders = (body: string) => parseTakesFence(body).takes.map(t => t.resolvedBy);
  const expected = [undefined, 'manual', automatic, undefined];
  expect(graders(readFileSync(join(repo, slug + '.md'), 'utf8'))).toEqual(expected);
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(graders(page!.compiled_truth)).toEqual(expected);
  await publish('append_page', { text: 'Later note.' });
  expect(await engine.executeRaw('SELECT resolved_by FROM takes ORDER BY row_num')).toEqual(
    expected.map(value => ({ resolved_by: value ?? null })));
  expect((await undoWave(engine, { waveVersion })).resolutions_reverted).toBe(0);
}), 120_000);
