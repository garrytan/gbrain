/**
 * The checked-in per-rule baselines under scripts/agent-contract-baselines/
 * (for example scripts/agent-contract-baselines/stdio-inherit.tsv) match the
 * real tree: scripts/check-agent-contract.ts exits 0 against them, so a change
 * that shrinks or grows a baseline row runs this lane.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { registeredCodes, scan } from '../../scripts/check-agent-contract.ts';

const ROOT = resolve(import.meta.dir, '..', '..');

describe('agent-contract baselines', () => {
  test('scripts/check-agent-contract.ts passes against the checked-in baselines', () => {
    const run = spawnSync('bun', [join(ROOT, 'scripts', 'check-agent-contract.ts')], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout).toContain('check-agent-contract: OK');
  }, 150_000);

  function expectWellFormed(baseline: string): void {
    const rows = readFileSync(join(ROOT, baseline), 'utf8')
      .split('\n').filter(line => line && !line.startsWith('#'));
    const paths = rows.map(row => row.split('\t')[0]);
    expect(new Set(paths).size).toBe(paths.length);
    for (const row of rows) expect(Number(row.split('\t')[1])).toBeGreaterThan(0);
  }

  test('stdio-inherit.tsv lists each file once with a positive count', () => {
    expectWellFormed('scripts/agent-contract-baselines/stdio-inherit.tsv');
  });

  test('hand-built-command.tsv lists each file once with a positive count', () => {
    expectWellFormed('scripts/agent-contract-baselines/hand-built-command.tsv');
  });

  test('follows only constants spread transitively from CODES', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-agent-contract-registry-'));
    try {
      mkdirSync(join(root, 'src', 'core'), { recursive: true });
      writeFileSync(join(root, 'src', 'core', 'error-registry.ts'), [
        "import { ENGINE_CODES } from './error-registry-engine-swap.ts';",
        'export const CODES = {',
        '  root_registered: {},',
        '  ...ENGINE_CODES,',
        '} as const;',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'src', 'core', 'error-registry-engine-swap.ts'), [
        "import { SHADOW_SEED_CODES } from './error-registry-shadow-seed.ts';",
        'export const ENGINE_SWAP_CODES = { engine_swap_refused: {} } as const;',
        'export const ENGINE_CODES = {',
        '  ...SHADOW_SEED_CODES,',
        '  ...ENGINE_SWAP_CODES,',
        '} as const;',
        'export const UNREFERENCED_CODES = {',
        '  ignored_unregistered: {},',
        '} as const;',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'src', 'core', 'error-registry-shadow-seed.ts'), [
        'export const SHADOW_SEED_CODES = {',
        '  shadow_seed: {},',
        '} as const;',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'src', 'throws.ts'), [
        "import { opError } from './core/ops/contract.ts';",
        "opError('root_registered', 'registered');",
        "opError('engine_swap_refused', 'registered through a transitive spread');",
        "opError('shadow_seed', 'registered through a transitive spread');",
        "opError('ignored_unregistered', 'unrelated registry constant');",
        '',
      ].join('\n'));

      expect([...registeredCodes(root)!].sort()).toEqual(['engine_swap_refused', 'root_registered', 'shadow_seed']);
      expect(scan(root).filter(hit => hit.rule === 'unregistered-code').map(hit => hit.text)).toEqual(['ignored_unregistered']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('marker-literal.tsv lists each file once with a positive count', () => {
    expectWellFormed('scripts/agent-contract-baselines/marker-literal.tsv');
  });
});
