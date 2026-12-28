/**
 * persistence-validation.yml's managed-sync convergence gate runs in three cells, each naming its chaos modes through
 * GBRAIN_TEST_CONVERGENCE_MODES (GST-4289). Every mode test/sync-convergence.serial.test.ts defines must run in exactly
 * one cell on every event, or a mode would silently stop running.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';

const root = join(import.meta.dir, '../..');
type Step = { env?: Record<string, string>; run?: string };
type Job = { if?: string; name?: string; strategy: { matrix: { modes: string[]; bun: string[] } }; steps: Step[] };
const job = (loadYaml(readFileSync(join(root, '.github/workflows/persistence-validation.yml'), 'utf8')) as { jobs: Record<string, Job> }).jobs.convergence!;
const source = readFileSync(join(root, 'test/sync-convergence.serial.test.ts'), 'utf8');
const block = source.slice(source.indexOf('const MODES = {'), source.indexOf('} as const satisfies Record<string, { title: string; skip: string | null }>'));
const modes = [...block.matchAll(/^\s+'?([a-z-]+)'?: \{ title:/gm)].map(m => m[1]!);

describe('managed-sync convergence cells (GST-4289)', () => {
  test('the harness defines the modes this guard reads', () => {
    expect(modes).toEqual(['a', 'b', 'c', 'c-db', 'd', 'e', 'f', 'g', 'lease', 'knock-on', 'systemic']);
  });

  test('every mode runs in exactly one of three cells', () => {
    const cells = job.strategy.matrix.modes.map(cell => cell.split(','));
    expect(cells).toHaveLength(3);
    const listed = cells.flat();
    expect(listed.filter((mode, i) => listed.indexOf(mode) !== i)).toEqual([]);
    expect([...listed].sort()).toEqual([...modes].sort());
  });

  test('each cell passes its modes to the harness, names them, and keeps its own evidence; no cell is event-gated', () => {
    const step = job.steps.find(entry => entry.env?.GBRAIN_TEST_CONVERGENCE === '1')!;
    expect(step.env!.GBRAIN_TEST_CONVERGENCE_MODES).toBe('${{ matrix.modes }}');
    expect(job.name).toContain('${{ matrix.modes }}');
    expect(JSON.stringify(job.steps)).toContain('convergence-bun-${{ matrix.bun }}-${{ matrix.modes }}');
    expect(job.if).not.toContain('matrix');
    expect(job.if).not.toContain('event_name');
  });
});
