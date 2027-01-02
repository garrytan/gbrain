/**
 * Tests for scripts/skillify-check.ts.
 *
 * Covers:
 *   - Runs against a known-well-skilled file (publish.ts) and produces a
 *     result object with score > 0.
 *   - --json emits parseable JSON with the expected shape.
 *   - --recent audits the recently changed source files and no others.
 *   - A bogus target path reports required gaps (missing code file, etc.).
 */

import { describe, test, expect } from 'bun:test';
import { dirname, join } from 'path';

const REPO = join(__dirname, '..');
const SCRIPT = join(REPO, 'scripts', 'skillify-check.ts');
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

async function run(args: string[], cwd: string = REPO): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, 'run', SCRIPT, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd,
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
}

describe('skillify-check CLI', () => {
  test('text mode runs against a known-skilled file', async () => {
    // publish is one of the gbrain commands with SKILL.md + tests +
    // resolver entry. Should get a non-zero score.
    const result = await run(['src/commands/publish.ts']);
    expect(result.stdout).toContain('[publish]');
    expect(result.stdout).toContain('SKILL.md exists');
    expect(result.stdout).toContain('Unit tests');
    expect(result.stdout).toContain('Resolver entry');
    // Score format: "N/10"
    expect(result.stdout).toMatch(/\d+\/\d+/);
  });

  test('--json emits a parseable array with the expected shape', async () => {
    const result = await run(['src/commands/publish.ts', '--json']);
    expect(result.stdout.trim()).toMatch(/^\[/);
    const parsed = JSON.parse(result.stdout);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(1);
    const r = parsed[0];
    expect(r.path).toBe('src/commands/publish.ts');
    expect(r.skillName).toBe('publish');
    expect(Array.isArray(r.items)).toBe(true);
    expect(r.items.length).toBeGreaterThanOrEqual(10);
    expect(typeof r.score).toBe('number');
    expect(typeof r.total).toBe('number');
    expect(typeof r.recommendation).toBe('string');
    // Every item has the expected keys
    for (const item of r.items) {
      expect(typeof item.name).toBe('string');
      expect(typeof item.passed).toBe('boolean');
      expect(typeof item.required).toBe('boolean');
    }
  });

  // Its own project: on a fresh checkout every file of this repository is recent, and auditing them all outran the 30 s limit.
  test('--recent audits exactly the source files changed in the last 7 days', async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'skillify-recent-')));
    try {
      const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      const write = (path: string, modified?: Date) => {
        mkdirSync(dirname(join(project, path)), { recursive: true });
        writeFileSync(join(project, path), '');
        if (modified) utimesSync(join(project, path), modified, modified);
      };
      const recent = ['scripts/fresh.py', 'src/commands/fresh.ts', 'src/core/fresh.mjs'];
      for (const path of recent) write(path);
      for (const path of ['scripts/stale.py', 'src/commands/stale.ts', 'src/core/stale.mjs']) write(path, old);
      write('package.json');
      write('src/core/fresh.md');

      const result = await run(['--recent', '--json'], project);
      expect([0, 1]).toContain(result.exitCode);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.map((r: { path: string }) => r.path).sort()).toEqual(recent.map(path => join(project, path)));
      for (const r of parsed) {
        expect(typeof r.score).toBe('number');
        expect(typeof r.recommendation).toBe('string');
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test('bogus target reports `Code file exists: false` as a required gap', async () => {
    const result = await run(['src/definitely-not-a-real-file.ts', '--json']);
    const parsed = JSON.parse(result.stdout);
    const codeCheck = parsed[0].items.find((i: any) => i.name === 'Code file exists');
    expect(codeCheck.passed).toBe(false);
    expect(codeCheck.required).toBe(true);
    // Overall recommendation should flag the gap.
    expect(parsed[0].recommendation).toMatch(/skillify|create|missing/);
    // Exit code non-zero
    expect(result.exitCode).toBe(1);
  });

  test('large JSON audits retain every result beyond the synchronous capture limit', async () => {
    const targets = Array.from({ length: 1000 }, () => 'src/commands/publish.ts');
    const result = await run([...targets, '--json']);
    expect([0, 1]).toContain(result.exitCode);
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(1024 * 1024);
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toHaveLength(targets.length);
    expect(parsed.map((item: { path: string }) => item.path)).toEqual(targets);
    const anyFailed = parsed.some((entry: { items: { passed: boolean; required: boolean }[] }) =>
      entry.items.some(item => !item.passed && item.required));
    expect(result.exitCode).toBe(anyFailed ? 1 : 0);
  });
});

// ---------------------------------------------------------------------------
// check-resolvable wiring (per plan-eng-review — no silent pass on missing binary)
// ---------------------------------------------------------------------------

import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, utimesSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { afterEach } from 'bun:test';

function runWithPath(opts: { path: string }): { stdout: string; stderr: string } {
  // Use bun's absolute path so spawnSync doesn't need bun on the scoped PATH.
  // PATH is what skillify-check's own `spawnSync('gbrain', ...)` will search.
  const bunBin = process.execPath || 'bun';
  const res = spawnSync(bunBin, ['run', SCRIPT, '--json', 'src/commands/publish.ts'], {
    encoding: 'utf-8',
    cwd: REPO,
    env: { ...process.env, PATH: opts.path },
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  return {
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

describe('skillify-check ↔ gbrain check-resolvable wiring', () => {
  const created: string[] = [];
  afterEach(() => {
    while (created.length) {
      const p = created.pop()!;
      try { rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test('loud failure when gbrain binary is not on PATH (no silent pass)', () => {
    const emptyPath = mkdtempSync(join(tmpdir(), 'no-gbrain-'));
    created.push(emptyPath);
    const r = runWithPath({ path: emptyPath });
    // Loud warning must appear on stderr.
    expect(r.stderr).toContain('gbrain check-resolvable not runnable');
    const parsed = JSON.parse(r.stdout);
    const gate = parsed[0].items.find((i: any) => i.name === 'check-resolvable gate');
    expect(gate).toBeDefined();
    // Gate MUST NOT pass when the binary is unavailable.
    expect(gate.passed).toBe(false);
    expect(gate.detail).toContain('unavailable');
  });

  test('happy path: synthetic gbrain on PATH returns ok=true, gate passes', () => {
    const fakeBinDir = mkdtempSync(join(tmpdir(), 'fake-gbrain-'));
    created.push(fakeBinDir);
    const fakeBin = join(fakeBinDir, 'gbrain');
    writeFileSync(
      fakeBin,
      `#!/bin/sh
cat <<'JSON'
{"ok":true,"skillsDir":"/fake","report":{"ok":true,"issues":[],"summary":{"total_skills":0,"reachable":0,"unreachable":0,"overlaps":0,"gaps":0}},"autoFix":null,"deferred":[{"check":5,"name":"trigger_routing_eval","issue":""},{"check":6,"name":"brain_filing","issue":""}],"error":null,"message":null}
JSON
`,
    );
    chmodSync(fakeBin, 0o755);
    const r = runWithPath({ path: `${fakeBinDir}:${process.env.PATH}` });
    // No silent-pass warning.
    expect(r.stderr).not.toContain('gbrain check-resolvable not runnable');
    const parsed = JSON.parse(r.stdout);
    const gate = parsed[0].items.find((i: any) => i.name === 'check-resolvable gate');
    expect(gate).toBeDefined();
    expect(gate.passed).toBe(true);
    expect(gate.detail).toContain('all skill-tree checks pass');
  });
});
