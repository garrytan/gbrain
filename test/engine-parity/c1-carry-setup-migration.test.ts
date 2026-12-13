/** C1: setup inventory preserves active source identity, ASCII order and real roots without SQL on Rust. */
import { expect } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { runSharedSkillsMigration } from '../../src/core/shared-skills/migration.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const ROOT = '/var/tmp/c1-migration-source-fixture';

parityTest('setup 0.53.0 preserves sorted active source identities and a nonempty canonical root', {
  methods: ['putPage', 'readSourceState', 'getConfig', 'setConfig'],
}, async (engine, backend) => {
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(`${ROOT}/note.md`, 'A local fixture note.\n');
  for (const id of ['z-root', 'a-empty', 'a-0', 'archived']) {
    await createSource(engine, backend, id, {}, id === 'z-root' ? ROOT : undefined);
  }
  await archiveSource(engine, backend, 'archived');
  await engine.putPage('notes/fixture', { type: 'note', title: 'Fixture', compiled_truth: 'A local fixture note.', timeline: '', frontmatter: {} }, { sourceId: 'z-root' });
  const expected = new Map(await Promise.all(['a-0', 'a-empty', 'default', 'z-root'].map(async id => [id, await engine.readSourceState(id)] as const)));
  const report = await runSharedSkillsMigration({ engine, config: {} as never, remote: false, sourceId: 'default', dryRun: false, logger: console })
    .catch(error => { throw new Error(`setup inventory must be served on every arm: ${error.message}`, { cause: error }); });
  expect(report.sources.map(s => s.source_id)).toEqual(['a-0', 'a-empty', 'default', 'z-root']);
  for (const source of report.sources) {
    expect(source.source_incarnation).toBe(expected.get(source.source_id)!.incarnation);
    expect(source.source_incarnation).toMatch(/^[0-9a-f-]{36}$/);
    expect(source.root).toBe(expected.get(source.source_id)!.local_path);
    expect(JSON.parse((await engine.getConfig(`shared_skills.migration.v1.${source.source_id}.${source.source_incarnation}`))!)).toEqual(source);
  }
  expect(report.sources.find(s => s.source_id === 'z-root')!.stages).toContainEqual({ stage: 'ownership', status: 'action_required', reason: 'writer_not_quiesced: stop/exclude older filesystem writers and skill servers, claim the canonical root, then explicitly activate the shared-skill writer protocol.' });
  for (const source of report.sources.filter(s => s.source_id !== 'z-root')) {
    expect(source.status).toBe('complete');
    expect(source.stages[0]!.reason).toStartWith('no_pages:');
  }
  return JSON.stringify({ ...report, brain_id: '<generated-brain-id>', sources: report.sources.map(s => ({ ...s, source_incarnation: '<generated-incarnation>' })) });
});
