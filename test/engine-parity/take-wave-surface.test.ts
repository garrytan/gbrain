/** Take grade listings and wave undo preserve other waves and manual resolutions on every engine. */
import { expect, test } from 'bun:test';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('grade listings and wave undo keep later manual resolutions and other waves', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'resolveTake',
    'listLatestTakeGrades', 'readLiveTakePage', 'listWaveAppliedTakeIds',
    'revertWaveTakeResolutions', 'unapplyWaveTakeGrades'],
}, async engine => {
  const page = await engine.putPage('notes/wave-surface-example', {
    type: 'note', title: 'Wave example', compiled_truth: 'Wave example', timeline: '',
  });
  await engine.addTakesBatch([1, 2, 3].map(row_num => ({
    page_id: page.id, row_num, claim: `claim ${row_num}`, kind: 'take' as const,
    holder: 'world', weight: 0.5,
  })));
  const takes = (await engine.listTakes({ page_id: page.id })).sort((a, b) => a.row_num - b.row_num);
  expect(takes).toHaveLength(3);
  const ids = takes.map(t => Number(t.id));
  for (let i = 0; i < 3; i++) {
    await engine.insertTakeGrade({ takeId: ids[i]!, promptVersion: 'surface-v1', judgeModelId: 'fixture',
      evidenceSignature: `evidence-${i}`, verdict: 'correct', confidence: 0.75,
      applied: true, gradedAt: `2025-01-0${i + 1}T00:00:00.000Z`, waveVersion: i === 2 ? 'other-wave' : 'target-wave' });
    await engine.resolveTake(page.id, i + 1, { quality: 'correct', resolvedBy: i === 1 ? 'manual-example' : 'target-wave' });
  }
  await engine.insertTakeGrade({ takeId: ids[0]!, promptVersion: 'surface-v2', judgeModelId: 'fixture',
    evidenceSignature: 'new-evidence', verdict: 'incorrect', confidence: 0.5,
    applied: false, gradedAt: '2025-02-01T00:00:00.000Z', waveVersion: 'later-wave' });

  const rows = await engine.listLatestTakeGrades({ verdict: null, minConfidence: null, applied: null, limit: 10 });
  expect(rows.map(r => r.take_id)).toEqual([ids[0], ids[2], ids[1]]);
  expect(rows[0]).toMatchObject({ verdict: 'incorrect', prompt_version: 'surface-v2', applied: false,
    page_slug: 'notes/wave-surface-example', source_id: 'default', row_num: 1 });
  expect(await engine.listLatestTakeGrades({ verdict: 'correct', minConfidence: 0.7, applied: true, limit: 1 }))
    .toMatchObject([{ take_id: ids[2] }]);
  expect(await engine.readLiveTakePage({ pageId: page.id, rowNum: 1, claim: 'claim 1' }))
    .toEqual({ slug: 'notes/wave-surface-example', source_id: 'default' });
  expect(await engine.readLiveTakePage({ pageId: page.id, rowNum: 1, claim: 'changed claim' })).toBeNull();
  expect(await engine.listWaveAppliedTakeIds('target-wave')).toEqual(ids.slice(0, 2));
  expect(await engine.listWaveAppliedTakeIds('missing-wave')).toEqual([]);
  expect(await engine.revertWaveTakeResolutions({ takeIds: ids.slice(0, 2), resolvedBy: 'target-wave', dryRun: true })).toBe(1);
  expect(await engine.revertWaveTakeResolutions({ takeIds: ids.slice(0, 2), resolvedBy: 'target-wave', dryRun: false })).toBe(1);
  expect(await engine.revertWaveTakeResolutions({ takeIds: ids.slice(0, 2), resolvedBy: 'target-wave', dryRun: false })).toBe(0);
  const after = await engine.listTakes({ page_id: page.id });
  expect(after.find(t => Number(t.id) === ids[1])?.resolved_by).toBe('manual-example');
  expect(after.find(t => Number(t.id) === ids[2])?.resolved_by).toBe('target-wave');
  expect(await engine.unapplyWaveTakeGrades({ waveVersion: 'target-wave', dryRun: true })).toBe(2);
  expect(await engine.listWaveAppliedTakeIds('target-wave')).toEqual(ids.slice(0, 2));
  expect(await engine.unapplyWaveTakeGrades({ waveVersion: 'target-wave', dryRun: false })).toBe(2);
  expect(await engine.listWaveAppliedTakeIds('target-wave')).toEqual([]);
  expect(await engine.listWaveAppliedTakeIds('other-wave')).toEqual([ids[2]]);
});

// Part 8.6 pin: every case is served on the Rust engine; a typed refusal there is the regression, not a pass.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/take-wave-surface.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
