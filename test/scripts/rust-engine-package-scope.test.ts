import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';

const root = join(import.meta.dir, '../..');
const workflowPath = process.env.RUST_ENGINE_WORKFLOW ?? join(root, '.github/workflows/rust-engine.yml');
type Workflow = { on: { push: { paths: string[] } }; jobs: { scope: { steps: Array<{ id?: string; run?: string }> } } };
const workflow = load(readFileSync(workflowPath, 'utf8')) as Workflow;
const script = workflow.jobs.scope.steps.find(step => step.id === 'scope')!.run!;
const sha = (letter: string) => letter.repeat(40);

function targets(event: 'pull_request' | 'push', before: string, after: string, files = 'package.json', unreadable = false) {
  const dir = mkdtempSync(join(tmpdir(), 'rust-engine-package-scope-'));
  try {
    const git = join(dir, 'git'), gh = join(dir, 'gh'), output = join(dir, 'out');
    writeFileSync(git, `#!/usr/bin/env bash
case "$*" in
  *' diff --name-only '*) ${unreadable ? 'exit 1' : "printf '%s\\n' \"$FILES\""} ;;
  *' show '*${sha('a')}:package.json*) printf '%s' "$BASE_PACKAGE" ;;
  *' show '*${sha('b')}:package.json*) printf '%s' "$HEAD_PACKAGE" ;;
esac
`);
    writeFileSync(gh, '#!/usr/bin/env bash\nprintf "%s\\n" "$FILES"\n');
    chmodSync(git, 0o755); chmodSync(gh, 0o755);
    const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: {
      PATH: `${dir}:${process.env.PATH}`, EVENT: event, PR: '1', CHANGED_FILES: '1', REPO: 'example/repo', BASE: sha('a'), HEAD: sha('b'), FILES: files,
      BASE_PACKAGE: before, HEAD_PACKAGE: after, GITHUB_OUTPUT: output,
    } });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(readFileSync(output, 'utf8').split('\n').find(line => line.startsWith('targets='))!.slice(8)) as Array<{ target: string }>;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const pkg = (scripts: Record<string, string>, napi = '2.18.4') => JSON.stringify({ scripts, devDependencies: { '@napi-rs/cli': napi } });
const linux = [{ target: 'linux-x64-glibc', runner: 'ubuntu-latest' }];
const macos = [...linux, { target: 'darwin-arm64', runner: 'macos-26' }];
const matches = (patterns: string[], file: string) => patterns.some(pattern => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '.*').replaceAll('*', '[^/]*')}$`).test(file));

describe('rust-engine package.json macOS scope', () => {
  for (const event of ['pull_request', 'push'] as const) {
    test(`${event}: a build script or napi CLI edit enables macOS`, () => {
      for (const key of ['prerust:build', 'rust:build', 'postrust:build']) {
        expect(targets(event, pkg({ [key]: 'old' }), pkg({ [key]: 'new' }))).toEqual(macos);
      }
      expect(targets(event, pkg({ 'rust:build': 'same' }, '2.18.4'), pkg({ 'rust:build': 'same' }, '2.19.0'))).toEqual(macos);
    });

    test(`${event}: an unrelated package edit stays Linux-only`, () => {
      expect(targets(event, pkg({ 'rust:build': 'same', test: 'old' }), pkg({ 'rust:build': 'same', test: 'new' }))).toEqual(linux);
    });

    test(`${event}: unparseable package JSON and an unreadable diff fail open to macOS`, () => {
      expect(targets(event, pkg({ 'rust:build': 'same' }), '{')).toEqual(macos);
      expect(targets(event, pkg({ 'rust:build': 'same' }), pkg({ 'rust:build': 'same' }), 'package.json', true)).toEqual(macos);
    });
  }

  test('every literal addon cache input enables PR macOS or triggers a push', () => {
    const caches = readFileSync(workflowPath, 'utf8').matchAll(/git rev-parse HEAD:([\w./-]+)|package\.json/g);
    const inputs = [...new Set([...caches].map(m => m[1] === 'rust' ? 'rust/Cargo.toml' : m[1] ?? 'package.json'))];
    expect(inputs.length).toBeGreaterThan(0);
    for (const file of inputs) {
      const prMacos = targets('pull_request', pkg({ 'rust:build': 'same' }), pkg({ 'rust:build': 'same' }), file).some(t => t.target === 'darwin-arm64');
      expect({ file, covered: prMacos || matches(workflow.on.push.paths, file) }).toEqual({ file, covered: true });
    }
  });

  test('only GitHub repository names and SHA event fields reach git', () => {
    expect(script).toContain('[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]');
    expect(script).toContain('[[ "${BASE:-}" =~ ^[0-9a-f]{40}$ ]]');
    expect(script).toContain('[[ "${HEAD:-}" =~ ^[0-9a-f]{40}$ ]]');
  });
});
