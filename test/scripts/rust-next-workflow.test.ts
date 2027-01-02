import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';

type Step = { name?: string; run?: string };
type Job = { name?: string; 'runs-on'?: string; steps?: Step[] };
type Workflow = {
  on: {
    pull_request?: { branches?: string[]; paths?: string[] };
    push?: { branches?: string[]; paths?: string[] };
    workflow_dispatch?: unknown;
  };
  jobs: Record<string, Job>;
};

const ROOT = join(import.meta.dir, '..', '..');
const EXPECTED_PATHS = [
  'rust-next/stage1-integrated/**',
  'rust-next/Cargo.toml',
  'src/cli/rust-next/**',
  'src/core/rust-next/**',
  'src/core/brain-copy/**',
  'src/commands/engine-*.ts',
  'test/rust-next-*.test.ts',
  'test/helpers/rust-next-*.ts',
  '.github/workflows/rust-next.yml',
];

describe('rust-next.yml path scoping and durability jobs', () => {
  const workflow = loadYaml(
    readFileSync(join(ROOT, '.github/workflows/rust-next.yml'), 'utf8'),
  ) as Workflow;

  test('path-scopes pull_request and push triggers to stage1-integrated, rust-next/Cargo.toml, and the workflow file', () => {
    expect(workflow.on.pull_request?.branches).toEqual(['master']);
    expect(workflow.on.pull_request?.paths).toEqual(EXPECTED_PATHS);
    expect(workflow.on.push?.branches).toEqual(['master']);
    expect(workflow.on.push?.paths).toEqual(EXPECTED_PATHS);
    expect('workflow_dispatch' in workflow.on).toBe(true);
  });

  test('runs locked Linux x86_64 and macOS 26 arm64 F_FULLFSYNC durability jobs', () => {
    const linux = workflow.jobs['linux-x86_64'];
    const macos = workflow.jobs['macos-26-arm64-fullfsync'];
    // test/scripts/ci-runner-routing.test.ts evaluates the runner expression for each event.
    expect(linux?.['runs-on']).toContain("'ubicloud-standard-4-ubuntu-2404' || 'ubuntu-latest'");
    expect(macos?.['runs-on']).toBe('macos-26');

    const macosSteps = (macos?.steps ?? []).map(s => s.run ?? '').join('\n');
    expect(macosSteps).toContain('test "$(uname -m)" = "arm64"');
    expect(macosSteps).toContain('macos_fullfsync_file_and_dir_durability');
    expect(macosSteps).toContain('cargo test --workspace --release --locked');
  });

  test('moves brains on PGLite and on Postgres', () => {
    const move = workflow.jobs['linux-move'] as Omit<Job, 'steps'> & { strategy?: { matrix?: { database?: string[] } }; services?: Record<string, unknown>; steps?: Array<Step & { env?: Record<string, string> }> };
    expect(move?.strategy?.matrix?.database).toEqual(['pglite', 'postgres']);
    expect(Object.keys(move?.services ?? {})).toEqual(['postgres']);
    expect(move?.steps?.find(s => s.run?.includes('rust-next-move-engine'))?.env?.GBRAIN_TEST_COPY_DATABASE_URL).toContain("matrix.database == 'postgres'");
  });

  test('keeps stage1-integrated excluded from the default rust-next workspace and forbids unsafe_code', () => {
    const outerManifest = readFileSync(join(ROOT, 'rust-next/Cargo.toml'), 'utf8');
    const stage1Manifest = readFileSync(join(ROOT, 'rust-next/stage1-integrated/Cargo.toml'), 'utf8');
    expect(outerManifest).toContain('exclude = ["stage1-integrated"]');
    expect(stage1Manifest).toContain('unsafe_code = "forbid"');
  });
});
