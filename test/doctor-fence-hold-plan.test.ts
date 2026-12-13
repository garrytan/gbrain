import { expect, test } from 'bun:test';
import { classifyWaveFindings } from '../src/commands/doctor/remediate.ts';
import { WAVE_CHECKS, type WaveFinding } from '../src/commands/doctor/wave-checks.ts';

function plan(fences: number) {
  const spec = WAVE_CHECKS.find(item => item.id === 'git_held_files')!;
  const finding: WaveFinding = { spec, state: 'finding', check: {
    name: spec.id, status: 'warn', message: 'One file held',
    details: { held: 1, fences, source_ids: ['grove'] },
  } };
  return classifyWaveFindings([finding], [finding], { repairs: [], repairs_skipped: [] })[0];
}

test('a fence-only Git hold is planned as a fences repair', () => {
  expect(plan(1).repair_kind).toBe('fences');
});

test('a header hold keeps the frontmatter repair', () => {
  expect(plan(0).repair_kind).toBe('frontmatter');
});

test('a cleared fence-only hold keeps its fences repair kind', () => {
  const spec = WAVE_CHECKS.find(item => item.id === 'git_held_files')!;
  const mk = (state: 'finding' | 'ok', details: Record<string, unknown>): WaveFinding => ({ spec, state, check: {
    name: spec.id, status: state === 'ok' ? 'ok' : 'warn', message: 'held', details,
  } });
  const out = classifyWaveFindings([mk('finding', { held: 1, fences: 1, source_ids: ['grove'] })], [mk('ok', { held: 0, fences: 0 })], { repairs: [], repairs_skipped: [] })[0];
  expect(out).toMatchObject({ class: 'cleared', repair_kind: 'fences' });
});
