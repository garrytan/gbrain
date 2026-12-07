import { expect, test } from 'bun:test';
import { macosScope } from '../../scripts/rust-macos-scope.mjs';
const pkg = { scripts: { 'rust:build': 'bun rust/scripts/build.ts', prerust: 'other' }, devDependencies: { '@napi-rs/cli': '3' }, version: '1' };
const file = (filename: string, previous_filename?: string) => ({ filename, previous_filename });
const env = { EVENT: 'pull_request', REPO: 'example/repo', PR: '12', HEAD_SHA: 'b'.repeat(40) };
function run(files: unknown, before: any = pkg, after: any = pkg, fail = '', event = 'pull_request', head = 'b'.repeat(40)) {
  return macosScope({ ...env, EVENT: event, HEAD_SHA: head, CHANGED_FILES: String(Array.isArray(files) ? files.length : 1) }, (path: string) => {
    if (fail && path.includes(fail)) throw new Error('failed or bounded-out API');
    if (path.includes('/files?')) return [files];
    if (path.endsWith('/pulls/12')) return { base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) } };
    if (path.includes('/compare/')) return { merge_base_commit: { sha: 'c'.repeat(40) } };
    if (path.includes('/contents/')) return { encoding: 'base64', content: Buffer.from(JSON.stringify(path.includes('c'.repeat(40)) ? before : after)).toString('base64') };
    throw new Error(path);
  });
}
for (const name of ['rust:build', 'prerust:build', 'postrust:build']) test(`${name} package edit runs macOS`, () => {
  expect(run([file('package.json')], pkg, { ...pkg, scripts: { ...pkg.scripts, [name]: 'changed' } }).macos).toBe(true);
});
test('napi CLI edit runs macOS', () => expect(run([file('package.json')], pkg, { ...pkg, devDependencies: { '@napi-rs/cli': '4' } }).macos).toBe(true));
test('unrelated package edit skips macOS', () => expect(run([file('package.json')], pkg, { ...pkg, version: '2' }).macos).toBe(false));
test('push always runs macOS', () => expect(run([file('package.json')], pkg, pkg, '', 'push').macos).toBe(true));
test('NUL paths fail closed', () => expect(run([file('safe\0rust/native.rs')]).macos).toBe(true));
test('rename from Rust path runs macOS', () => expect(run([file('docs/moved.md', 'rust/old.rs')]).macos).toBe(true));
test('non-ASCII Rust path runs macOS', () => expect(run([file('rust/日本語.rs')]).macos).toBe(true));
test('newline in unrelated path cannot spoof package or Rust paths', () => expect(run([file('docs/note\nrust/x')]).macos).toBe(false));
test('file-list API failure runs full job', () => expect(run([file('package.json')], pkg, pkg, '/files?')).toEqual({ rust: true, macos: true }));
test('failed or bounded-out merge-base API runs full job', () => expect(run([file('package.json')], pkg, pkg, '/compare/')).toEqual({ rust: true, macos: true }));
test('failed or bounded-out package API runs full job', () => expect(run([file('package.json')], pkg, pkg, '/contents/')).toEqual({ rust: true, macos: true }));
test('package comparison uses PR merge base, not base tip', () => {
  const refs: string[] = [];
  const result = macosScope({ ...env, CHANGED_FILES: '1' }, (path: string) => {
    if (path.includes('/files?')) return [[file('package.json')]];
    if (path.endsWith('/pulls/12')) return { base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) } };
    if (path.includes('/compare/')) return { merge_base_commit: { sha: 'c'.repeat(40) } };
    refs.push(path.split('ref=')[1]!);
    return { encoding: 'base64', content: Buffer.from(JSON.stringify(pkg)).toString('base64') };
  });
  expect(refs).toEqual(['c'.repeat(40), 'b'.repeat(40)]);
  expect(result.macos).toBe(false);
});
test('missing merge base runs full job before any package read', () => {
  const calls: string[] = [];
  const result = macosScope({ ...env, CHANGED_FILES: '1' }, (path: string) => {
    calls.push(path);
    if (path.includes('/files?')) return [[file('package.json')]];
    return path.endsWith('/pulls/12') ? { base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) } } : {};
  });
  expect(result).toEqual({ rust: true, macos: true });
  expect(calls.some(p => p.includes('/compare/'))).toBe(true);
  expect(calls.some(p => p.includes('/contents/'))).toBe(false);
});
test('a rerun whose PR head moved runs full job', () => {
  expect(run([file('package.json')], pkg, { ...pkg, version: '2' }, '', 'pull_request', 'd'.repeat(40))).toEqual({ rust: true, macos: true });
  expect(run([file('docs/a.md')], pkg, pkg, '', 'pull_request', 'd'.repeat(40))).toEqual({ rust: true, macos: true });
});
test('empty paths and renames without a source path fail closed', () => {
  expect(run([file('')])).toEqual({ rust: true, macos: true });
  expect(run([{ filename: 'docs/moved.md', status: 'renamed' }])).toEqual({ rust: true, macos: true });
});
for (const field of ['peerDependencies', 'overrides', 'resolutions']) test(`napi CLI ${field} edit runs macOS`, () => {
  expect(run([file('package.json')], pkg, { ...pkg, [field]: { '@napi-rs/cli': '4' } }).macos).toBe(true);
});
test('truncated file list runs full job', () => expect(macosScope({ ...env, CHANGED_FILES: '2' }, () => [[file('docs/a')]])).toEqual({ rust: true, macos: true }));

test('workflow bounds API glue and defaults every failed classification to the full job', async () => {
  const { readFileSync } = await import('node:fs');
  const { load } = await import('js-yaml');
  const { spawnSync } = await import('node:child_process');
  const workflow: any = load(readFileSync(new URL('../../.github/workflows/rust-engine.yml', import.meta.url), 'utf8'));
  const scope = workflow.jobs.scope.steps.find((s: any) => s.id === 'scope').run;
  expect(scope).toContain('timeout -k 2 45 node scripts/rust-macos-scope.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/macos-scope-`);
  const output = `${dir}/github-output`;
  try {
    const r = spawnSync('bash', ['-euo', 'pipefail', '-c', scope], { cwd: '/', env: { PATH: process.env.PATH, EVENT: 'pull_request', GITHUB_OUTPUT: output }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(readFileSync(output, 'utf8')).toContain('darwin-arm64');
    expect(readFileSync(output, 'utf8')).toContain('rust=true');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(workflow.on.pull_request.paths).toContain('package.json');
  expect(workflow.on.push.paths).toContain('package.json');
  const checkout = workflow.jobs.scope.steps.find((s: any) => s.uses?.startsWith('actions/checkout@'));
  expect(checkout.with.ref).toBe('${{ github.event.pull_request.base.sha }}');
  const step = workflow.jobs.scope.steps.find((s: any) => s.id === 'scope');
  expect(step.env.HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}');
  expect(step.env.SCOPE_CODE).toBe(`\${{ steps.${checkout.id}.outcome }}`);
  expect(readFileSync(new URL('../../.github/workflows/rust-engine.yml', import.meta.url), 'utf8')).toContain('first 300 changed files');
});
test('a failed classifier checkout keeps the full job even when the script exists', async () => {
  const { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { load } = await import('js-yaml');
  const { spawnSync } = await import('node:child_process');
  const workflow: any = load(readFileSync(new URL('../../.github/workflows/rust-engine.yml', import.meta.url), 'utf8'));
  const scope = workflow.jobs.scope.steps.find((s: any) => s.id === 'scope').run;
  const dir = mkdtempSync(`${tmpdir()}/macos-scope-`);
  try {
    mkdirSync(`${dir}/scripts`);
    writeFileSync(`${dir}/scripts/rust-macos-scope.mjs`, 'console.log(JSON.stringify({ rust: false, macos: false }))');
    for (const [outcome, narrowed] of [['failure', false], ['success', true]] as const) {
      const output = `${dir}/out-${outcome}`;
      const r = spawnSync('bash', ['-euo', 'pipefail', '-c', scope], { cwd: dir, env: { PATH: process.env.PATH, EVENT: 'pull_request', SCOPE_CODE: outcome, GITHUB_OUTPUT: output }, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(readFileSync(output, 'utf8').includes('darwin-arm64')).toBe(!narrowed);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('type declaration declares every runtime export', async () => {
  const { readFileSync } = await import('node:fs');
  const declaration = readFileSync(new URL('../../scripts/rust-macos-scope.d.mts', import.meta.url), 'utf8');
  const runtime = await import('../../scripts/rust-macos-scope.mjs');
  for (const name of Object.keys(runtime)) expect(declaration).toContain(`export function ${name}(`);
});
