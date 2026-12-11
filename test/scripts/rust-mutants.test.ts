/**
 * The Rust store mutant audit (scripts/rust-mutants/, .github/workflows/rust-mutant-audit.yml).
 *
 * Needs no addon, no cargo and no network. It pins the catalog's shape, the edit and summary logic, and
 * the workflow's report-only structure. It does NOT check that every find text still occurs once in the
 * Rust sources at HEAD: a refactor that moves a line must not turn this catalog into a blocking gate. The
 * nightly run reports such a mutant as `stale` (and `bun scripts/rust-mutants/run.ts check` lists them).
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import {
  CLI_PARITY_FILE,
  EXPECTED_IDS,
  type BaselineResult,
  type Catalog,
  type MutantResult,
  applyEdits,
  buildLogCompiledStore,
  classifyFailures,
  countOccurrences,
  fastPhaseFiles,
  loadCatalog,
  renderSummary,
  selectMutants,
  summarize,
} from '../../scripts/rust-mutants/lib.ts';

const ROOT = join(import.meta.dir, '../..');
const catalog = loadCatalog(ROOT);

type WorkflowJob = { needs?: string | string[]; if?: string; strategy?: { 'max-parallel'?: number; 'fail-fast'?: boolean; matrix?: string }; steps: { uses?: string; run?: string; if?: string }[]; 'timeout-minutes'?: number; env?: Record<string, string> };
type Workflow = { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, WorkflowJob>; env?: Record<string, string> };
const workflowText = readFileSync(join(ROOT, '.github/workflows/rust-mutant-audit.yml'), 'utf8');
const workflow = loadYaml(workflowText) as Workflow;

const result = (id: string, outcome: MutantResult['outcome'], failingFiles: string[] = [], reason?: string): MutantResult => ({
  id,
  outcome,
  reason,
  failingFiles,
  ignoredFailures: [],
  filesRun: 3,
  filesAvailable: 3,
  stoppedEarly: false,
  seconds: 1,
});
const okBaseline: BaselineResult = { outcome: 'ok', passed: ['test/engine-parity/a.test.ts', CLI_PARITY_FILE], failed: ['test/engine-parity/red.test.ts'], seconds: 1 };

describe('catalog', () => {
  test('lists M01 to M31 without the two unreachable mutants M08 and M29', () => {
    expect(catalog.mutants.map((m) => m.id)).toEqual(EXPECTED_IDS);
    expect(EXPECTED_IDS).toHaveLength(29);
    expect(EXPECTED_IDS).not.toContain('M08');
    expect(EXPECTED_IDS).not.toContain('M29');
  });

  test('every mutant names a description, an area and edits in the Rust store with a non-empty, changing find text', () => {
    for (const m of catalog.mutants) {
      expect(m.description.length, m.id).toBeGreaterThan(10);
      expect(m.area, m.id).not.toBe('');
      expect(m.edits.length, m.id).toBeGreaterThan(0);
      for (const edit of m.edits) {
        expect(edit.file, m.id).toMatch(/^rust\/crates\/gbrain-store\/src\/.+\.rs$/);
        expect(edit.find, m.id).not.toBe('');
        expect(edit.replace, m.id).not.toBe(edit.find);
      }
    }
  });

  test('records the Nov 20 audit: 23 caught and the six survivors, M22 kept with its equivalence note', () => {
    const survivors = catalog.mutants.filter((m) => m.nov20.result === 'survived').map((m) => m.id);
    expect(survivors).toEqual(['M07', 'M22', 'M25', 'M26', 'M27', 'M30']);
    expect(catalog.mutants.filter((m) => m.nov20.result === 'caught')).toHaveLength(23);
    expect(catalog.mutants.find((m) => m.id === 'M22')!.note).toContain('equivalent');
    expect(catalog.about).toContain('Reconstructed');
  });

  test('selectMutants keeps all for an empty list, narrows a list and refuses an unknown id', () => {
    expect(selectMutants(catalog, '')).toHaveLength(29);
    expect(selectMutants(catalog, undefined)).toHaveLength(29);
    expect(selectMutants(catalog, 'M12, M02').map((m) => m.id)).toEqual(['M02', 'M12']);
    expect(() => selectMutants(catalog, 'M08')).toThrow('M08');
  });
});

describe('applying edits', () => {
  const files: Record<string, string> = { 'a.rs': 'let x = 1;\nlet y = 2;\nlet y = 2;\n', 'b.rs': 'let z = 3;\n' };
  const read = (f: string): string => files[f]!;

  test('a find text that occurs once is replaced; nothing else changes', () => {
    const out = applyEdits([{ file: 'a.rs', find: 'let x = 1;', replace: 'let x = 2;' }], read);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.mutated.get('a.rs')).toBe('let x = 2;\nlet y = 2;\nlet y = 2;\n');
  });

  test('zero or two occurrences make the mutant stale and apply nothing', () => {
    const out = applyEdits(
      [
        { file: 'a.rs', find: 'let y = 2;', replace: 'let y = 3;' },
        { file: 'b.rs', find: 'let q = 9;', replace: 'let q = 8;' },
        { file: 'b.rs', find: 'let z = 3;', replace: 'let z = 4;' },
      ],
      read,
    );
    expect(out).toEqual({ ok: false, stale: [{ file: 'a.rs', count: 2 }, { file: 'b.rs', count: 0 }] });
  });

  test('a second edit in one file runs against the text the first edit left', () => {
    const out = applyEdits(
      [
        { file: 'b.rs', find: 'let z = 3;', replace: 'let z = 4;' },
        { file: 'b.rs', find: 'let z = 4;', replace: 'let z = 5;' },
      ],
      read,
    );
    expect(out.ok && out.mutated.get('b.rs')).toBe('let z = 5;\n');
    expect(countOccurrences('aaa', 'aa')).toBe(1);
    expect(countOccurrences('abc', '')).toBe(0);
  });
});

describe('proof and classification', () => {
  test('the build log must show cargo compiling gbrain-store', () => {
    expect(buildLogCompiledStore('   Compiling gbrain-store v0.1.0 (/work/rust/crates/gbrain-store)\n')).toBe(true);
    expect(buildLogCompiledStore('   Compiling serde v1.0.0\n    Finished release\n')).toBe(false);
    expect(buildLogCompiledStore('Fresh gbrain-store v0.1.0\n')).toBe(false);
  });

  test('a file that already failed in the baseline never counts as a catch', () => {
    expect(classifyFailures(['a', 'red'], ['a', 'b'])).toEqual({ failingFiles: ['a'], ignoredFailures: ['red'] });
    expect(classifyFailures(['red'], ['a'])).toEqual({ failingFiles: [], ignoredFailures: ['red'] });
  });

  test('the fast phase runs the files that caught the mutant on Nov 20, when they exist, then the CLI test', () => {
    const m = catalog.mutants.find((x) => x.id === 'M02')!;
    const available = ['test/engine-parity/pages.test.ts', 'test/engine-parity/other.test.ts', CLI_PARITY_FILE];
    expect(fastPhaseFiles(m, available)).toEqual(['test/engine-parity/pages.test.ts', CLI_PARITY_FILE]);
    expect(fastPhaseFiles(m, ['test/engine-parity/other.test.ts'])).toEqual([]);
  });
});

describe('summary', () => {
  const small: Catalog = { ...catalog, mutants: catalog.mutants.slice(0, 5) };
  const [m1, m2, m3, m4, m5] = small.mutants.map((m) => m.id) as [string, string, string, string, string];

  test('counts caught, survivors, stale and error, and a missing result is an error, never caught or survived', () => {
    const results = new Map<string, MutantResult>([
      [m1, result(m1, 'caught', ['test/engine-parity/a.test.ts'])],
      [m2, result(m2, 'survived')],
      [m3, result(m3, 'stale', [], 'pages.rs: find text occurs 0 times, not once')],
      [m4, result(m4, 'error', [], 'the build log has no "Compiling gbrain-store" line')],
    ]);
    const s = summarize(small, results, okBaseline);
    expect(s.caught).toEqual([m1]);
    expect(s.survived).toEqual([m2]);
    expect(s.stale).toEqual([m3]);
    expect(s.error).toEqual([m4, m5]);
    expect(s.headline).toBe('caught 1/5 (1 survived, 1 stale, 2 error)');
    expect(s.broken).toBe(false);
    expect(s.notes.join('\n')).toContain(`${m5} error: no result file`);
  });

  test('all 29 results give `caught 23/29` with the six survivors listed in the markdown', () => {
    const survivors = new Set(['M07', 'M22', 'M25', 'M26', 'M27', 'M30']);
    const results = new Map(catalog.mutants.map((m) => [m.id, survivors.has(m.id) ? result(m.id, 'survived') : result(m.id, 'caught', ['test/engine-parity/a.test.ts'])]));
    const s = summarize(catalog, results, okBaseline);
    expect(s.headline).toBe('caught 23/29 (6 survived)');
    expect(s.survived).toEqual([...survivors]);
    const md = renderSummary(catalog, s, results);
    expect(md).toContain('## Rust store mutant audit: caught 23/29 (6 survived)');
    for (const id of survivors) expect(md).toContain(`| ${id} |`);
    expect(md).toContain('Expected survivors');
    expect(md).toContain('M22');
  });

  test('a failed or missing baseline is a broken audit, the one case the summary job fails on', () => {
    const none = new Map<string, MutantResult>();
    expect(summarize(small, none, undefined).broken).toBe(true);
    const red: BaselineResult = { outcome: 'error', reason: 'the addon build failed (exit 101)', passed: [], failed: [], seconds: 1 };
    const s = summarize(small, none, red);
    expect(s.broken).toBe(true);
    expect(s.headline).toBe('no audit: the baseline run failed (the addon build failed (exit 101))');
  });
});

describe('the runner', () => {
  test('refuses to build while CARGO_TARGET_DIR is set, and still exits 0 with an error result', () => {
    const out = mkdtempSync(join(tmpdir(), 'rust-mutants-'));
    try {
      const run = Bun.spawnSync(['bun', join(ROOT, 'scripts/rust-mutants/run.ts'), 'M01', '--out', out], {
        cwd: ROOT,
        env: { ...process.env, CARGO_TARGET_DIR: join(out, 'shared-target') },
      });
      expect(run.exitCode).toBe(0);
      const written = JSON.parse(readFileSync(join(out, 'result-M01.json'), 'utf8')) as MutantResult;
      expect(written.outcome).toBe('error');
      expect(written.reason).toContain('CARGO_TARGET_DIR');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe('workflow', () => {
  const jobs = workflow.jobs;
  const uses = Object.values(jobs).flatMap((j) => j.steps.map((s) => s.uses).filter((u): u is string => !!u));

  test('runs on a schedule and by hand only: never on a pull request, a push or a merge queue', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  test('has the baseline, one mutant job per matrix id, and a summary that always runs', () => {
    expect(Object.keys(jobs)).toEqual(['plan', 'baseline', 'mutant', 'summary']);
    expect(jobs.mutant!.needs).toEqual(['plan', 'baseline']);
    expect(jobs.mutant!.if).toBe("${{ needs.baseline.outputs.outcome == 'ok' }}");
    expect(jobs.mutant!.strategy).toMatchObject({ 'fail-fast': false, 'max-parallel': 6, matrix: '${{ fromJSON(needs.plan.outputs.matrix) }}' });
    expect(jobs.summary!.if).toBe('${{ always() }}');
    expect(jobs.summary!.needs).toEqual(['plan', 'baseline', 'mutant']);
    for (const [name, job] of Object.entries(jobs)) expect(job['timeout-minutes'], name).toBeGreaterThan(0);
  });

  test('leaves CARGO_TARGET_DIR unset everywhere and never saves a cache', () => {
    expect(JSON.stringify(workflow)).not.toContain('CARGO_TARGET_DIR');
    expect(uses.some((u) => u.startsWith('actions/cache/save'))).toBe(false);
    expect(uses.some((u) => u.startsWith('actions/cache@'))).toBe(false);
  });

  test('every action is pinned to a full commit sha', () => {
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  });

  test('the mutant job runs the runner with the baseline result and takes the id from the matrix', () => {
    const run = jobs.mutant!.steps.map((s) => s.run ?? '').join('\n');
    expect(run).toContain('bun scripts/rust-mutants/run.ts "$MUTANT" --baseline');
    expect(jobs.mutant!.env!.MUTANT).toBe('${{ matrix.id }}');
  });
});
