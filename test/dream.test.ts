/**
 * Unit tests for src/commands/dream.ts — CLI alias over runCycle.
 *
 * dream is intentionally thin. These tests exercise the CLI surface
 * (argv parsing, brainDir resolution, output format, exit codes)
 * against a REAL runCycle + real library calls, backed by an
 * in-memory PGLite engine.
 *
 * Why no mocks: `mock.module` in bun is process-global and leaks
 * across test files (a stub of ../src/commands/orphans.ts breaks
 * every test that imports shouldExclude/deriveDomain/formatOrphansText).
 * Testing against real calls is honest and mock-leak-free.
 *
 * Cost model: ONE engine per file (beforeAll + afterAll disconnect,
 * resetPgliteState per test) and ONE build-once git fixture
 * (fixture.reset() per test = git clean -fdx + reset --hard). No test
 * here commits to the repo and runCycle never auto-commits, so reset()
 * needs no commit rewind; untracked artifacts a phase drops into the
 * repo are cleaned per test. The fixture's empty initial commit keeps
 * rev-parse HEAD working; the tree stays empty so lint/backlinks have
 * nothing to scan → status=clean.
 *
 * What this test file does NOT cover: the exhaustive dryRun-×-phases-×-
 * lock matrix, which test/core/cycle.test.ts handles (in isolation).
 * Here we only verify that dream.ts routes args correctly.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, spyOn } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { makeGitFixture, type GitFixture } from './helpers/git-fixture.ts';
import { runDream } from '../src/commands/dream.ts';
import { ALL_PHASES, SOURCE_FRESHNESS_PHASES } from '../src/core/cycle.ts';

// ─── Shared fixtures (built once; reset per test) ──────────────────

let engine: PGLiteEngine;
let fixture: GitFixture;
let repo: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  repo = mkdtempSync(join(tmpdir(), 'gbrain-dream-repo-'));
  fixture = await makeGitFixture(repo);
}, 300_000); // OAuth v25 + git init; needs breathing room under full-suite + parallel-agent load

afterAll(async () => {
  await engine.disconnect();
  rmSync(repo, { recursive: true, force: true });
}, 300_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  // Keyless by choice: a full cycle must not reach a real embedding provider,
  // and since a failed phase now exits 1 (E4) an unkeyed provider would end
  // the in-process run. The embed phase reports skipped(embedding_disabled).
  await engine.setConfig('embedding_disabled', 'true');
  fixture.reset();
}, 300_000);

// ─── brainDir resolution ───────────────────────────────────────────

describe('runDream — brainDir resolution', () => {
  test('explicit --dir takes precedence over engine config', async () => {
    await engine.setConfig('sync.repo_path', '/configured/dir');
    const report = await runDream(engine, ['--dir', repo, '--json']);
    expect(report).toBeTruthy();
    if (report) expect(report.brain_dir).toBe(repo);
  });

  test('no --dir + engine-configured: uses engine.getConfig("sync.repo_path")', async () => {
    await engine.setConfig('sync.repo_path', repo);
    const report = await runDream(engine, ['--json']);
    expect(report).toBeTruthy();
    if (report) expect(report.brain_dir).toBe(repo);
  });

  test('no --dir + engine=null exits 1', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, []);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(spy).toHaveBeenCalledWith(1);
    spy.mockRestore();
    errSpy.mockRestore();
  });

  test('--dir pointing at nonexistent path exits 1', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, ['--dir', '/does/not/exist/hopefully']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(spy).toHaveBeenCalledWith(1);
    spy.mockRestore();
    errSpy.mockRestore();
  });
});

// ─── Phase selection (single-phase runs stay fast) ─────────────────

describe('runDream — --phase <name> restricts the cycle', () => {
  test('--phase lint produces a report with exactly one phase = lint', async () => {
    const report = await runDream(engine, ['--dir', repo, '--phase', 'lint', '--json']);
    expect(report).toBeTruthy();
    if (report) {
      expect(report.phases.length).toBe(1);
      expect(report.phases[0].phase).toBe('lint');
    }
  });

  test('--phase orphans produces a report with exactly one phase = orphans', async () => {
    const report = await runDream(engine, ['--dir', repo, '--phase', 'orphans', '--json']);
    expect(report).toBeTruthy();
    if (report) {
      expect(report.phases.length).toBe(1);
      expect(report.phases[0].phase).toBe('orphans');
    }
  });

  test('--phase garbage exits 1 with an error message', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, ['--dir', repo, '--phase', 'garbage']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(errSpy).toHaveBeenCalled();
    spy.mockRestore();
    errSpy.mockRestore();
  });

  // #4493: repeated --phase flags all run (previously only the FIRST was
  // read; the rest were silently dropped and the run still exited 0).
  // runCycle executes named phases in canonical cycle order.
  test('--phase lint --phase orphans runs BOTH phases', async () => {
    const report = await runDream(engine, [
      '--dir', repo, '--phase', 'lint', '--phase', 'orphans', '--json',
    ]);
    expect(report).toBeTruthy();
    if (report) {
      expect(report.phases.map(p => p.phase)).toEqual(['lint', 'orphans']);
    }
  });

  test('#4493: repeated identical --phase values collapse to one run', async () => {
    const report = await runDream(engine, [
      '--dir', repo, '--phase', 'lint', '--phase', 'lint', '--json',
    ]);
    expect(report).toBeTruthy();
    if (report) {
      expect(report.phases.map(p => p.phase)).toEqual(['lint']);
    }
  });

  test('#4493: an unknown value in ANY repeat position exits with an error', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, ['--dir', repo, '--phase', 'lint', '--phase', 'garbage']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/Unknown phase "garbage"/);
    spy.mockRestore();
    errSpy.mockRestore();
  });

  test('#4493: --once with multiple phases exits 2 (single-target contract)', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, ['--dir', repo, '--phase', 'lint', '--phase', 'orphans', '--once']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(spy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--once supports a single --phase target/);
    spy.mockRestore();
    errSpy.mockRestore();
  });

  test('#4493: --phase with a missing value exits 2 instead of silently running the full cycle', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, ['--dir', repo, '--phase']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(spy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--phase <name>: missing value/);
    spy.mockRestore();
    errSpy.mockRestore();
  });
});

// ─── --once (issue #2860) ───────────────────────────────────────────

describe('runDream — --once (issue #2860)', () => {
  test('bare --once (no --phase) exits 2 with a usage hint', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--dir', repo, '--once']);
      throw new Error('expected runDream to exit');
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--once requires an explicit --phase <name>/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  // Codex P3 finding: --input implicitly sets `phase = 'synthesize'` and
  // --drain implicitly sets `phase = 'extract_atoms'` — an EARLIER version
  // of the --once validation checked the derived `phase` value, which was
  // already non-null by the time it ran, so both of these silently slipped
  // past the "explicit --phase required" contract (and --once became a
  // no-op: --drain returns before onceForPhase is ever read; --input
  // already bypasses the synthesize gate on its own). The fix validates
  // against `phaseWasExplicit` (whether the user actually typed --phase)
  // instead of the derived value.
  test('--input <file> --once (no explicit --phase) exits 2 — an implied phase does not count', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--dir', repo, '--input', '/tmp/gbrain-2860-nonexistent.txt', '--once']);
      throw new Error('expected runDream to exit');
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--once requires an explicit --phase <name>/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  test('--drain --once (no explicit --phase) exits 2 — an implied phase does not count', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--dir', repo, '--drain', '--once']);
      throw new Error('expected runDream to exit');
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--once requires an explicit --phase <name>/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  // Codex review finding: --help must short-circuit BEFORE the bare---once
  // usage error, matching the same IRON RULE pinned above for --source
  // ("--help --source whatever prints help and exits 0").
  test('--help --once (no --phase) prints help and exits 0, not the usage error', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runDream(engine, ['--help', '--once']);
      expect(result).toBeUndefined();
    } catch (e: any) {
      throw new Error('--help with --once should NOT exit; got: ' + e.message);
    }
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.flat().join(' ')).toMatch(/Usage: gbrain dream/);
    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  test('--phase patterns --once bypasses dream.patterns.enabled=false without writing config', async () => {
    await engine.setConfig('dream.patterns.enabled', 'false');
    const report = await runDream(engine, ['--dir', repo, '--phase', 'patterns', '--once', '--json']);
    expect(report).toBeTruthy();
    if (report) {
      expect(report.phases.length).toBe(1);
      // Bypassed 'disabled' → falls through to the next gate. No
      // reflections seeded, so it reports insufficient_evidence, not
      // 'disabled' — proving --once actually forced the run.
      expect(report.phases[0].phase).toBe('patterns');
      expect((report.phases[0].details as { reason?: string }).reason).toBe('insufficient_evidence');
    }
    expect(await engine.getConfig('dream.patterns.enabled')).toBe('false');
  });

  test('--phase patterns (no --once) with dream.patterns.enabled=false still skips as disabled', async () => {
    await engine.setConfig('dream.patterns.enabled', 'false');
    const report = await runDream(engine, ['--dir', repo, '--phase', 'patterns', '--json']);
    expect(report).toBeTruthy();
    if (report) {
      expect((report.phases[0].details as { reason?: string }).reason).toBe('disabled');
    }
  });
});

// ─── Output format ─────────────────────────────────────────────────

describe('runDream — output format', () => {
  test('--json emits parsable CycleReport JSON with schema_version', async () => {
    const lines: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((msg: string) => { lines.push(String(msg)); });
    // The JSON payload itself goes through console.log (captured above), so a
    // raw process.stdout.write during the run can only be a progress/summary
    // leak that would corrupt the payload — progress belongs on stderr.
    const stdoutSpy = spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await runDream(engine, ['--dir', repo, '--phase', 'lint', '--json']);
      expect(stdoutSpy).not.toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
      logSpy.mockRestore();
    }
    const parsed = JSON.parse(lines.join('\n'));
    expect(parsed.schema_version).toBe('1');
    expect(parsed).toHaveProperty('status');
    expect(parsed).toHaveProperty('phases');
    expect(parsed).toHaveProperty('totals');
  });

  // #394 / takeover of #854: the embed phase's `[dry-run] Would embed ...`
  // summary must not leak onto stdout ahead of the JSON CycleReport.
  test('--dry-run --json emits only JSON even when embed has stale chunks', async () => {
    await engine.putPage('concepts/testing', {
      type: 'concept',
      title: 'Testing',
      compiled_truth: 'Testing keeps JSON contracts honest.',
      timeline: '',
    });
    await engine.upsertChunks('concepts/testing', [
      { chunk_index: 0, chunk_text: 'Testing keeps JSON contracts honest.', chunk_source: 'compiled_truth' },
    ]);

    const lines: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((msg: string) => { lines.push(String(msg)); });
    await runDream(engine, ['--dir', repo, '--phase', 'embed', '--dry-run', '--json']);
    logSpy.mockRestore();

    const output = lines.join('\n');
    expect(output.trimStart().startsWith('{')).toBe(true);
    const parsed = JSON.parse(output);
    expect(parsed.schema_version).toBe('1');
    expect(parsed.phases[0].phase).toBe('embed');
    // The stale chunk was still counted in the structured report.
    expect(parsed.phases[0].details.would_embed).toBe(1);
  });

  // The extract phase's `Links: created ...` / `Extract --stale: ...` summaries
  // must not leak onto stdout ahead of the JSON CycleReport either.
  test('--phase extract --json emits only JSON when the checkout has pages', async () => {
    mkdirSync(join(repo, 'concepts'), { recursive: true });
    writeFileSync(join(repo, 'concepts', 'testing.md'), '# Testing\nSee [[concepts/contracts]].\n');
    writeFileSync(join(repo, 'concepts', 'contracts.md'), '# Contracts\nStay honest.\n');

    const lines: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((msg: string) => { lines.push(String(msg)); });
    await runDream(engine, ['--dir', repo, '--phase', 'extract', '--json']);
    logSpy.mockRestore();

    const output = lines.join('\n');
    expect(output.trimStart().startsWith('{')).toBe(true);
    const parsed = JSON.parse(output);
    expect(parsed.phases[0].phase).toBe('extract');
    expect(parsed.phases[0].details.pages_processed).toBe(2);
    expect(parsed.totals.pages_extracted).toBe(2);
  });

  test('human output for clean status mentions "Brain is healthy"', async () => {
    const lines: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((msg: string) => { lines.push(String(msg)); });
    // Single-phase lint run on a clean repo → status=clean.
    await runDream(engine, ['--dir', repo, '--phase', 'lint']);
    logSpy.mockRestore();
    expect(lines.join('\n')).toContain('Brain is healthy');
  });
});

// ─── Dry-run propagation ───────────────────────────────────────────

describe('runDream — dry-run propagates through to runCycle', () => {
  test('--dry-run produces a report where no DB-mutating work happened', async () => {
    // Before: empty pages table.
    const { rows: before } = await (engine as any).db.query('SELECT COUNT(*)::int AS n FROM pages');
    expect(before[0].n).toBe(0);

    await runDream(engine, ['--dir', repo, '--dry-run', '--json']);

    // After dry-run: still 0 pages. The cycle ran but wrote nothing.
    const { rows: after } = await (engine as any).db.query('SELECT COUNT(*)::int AS n FROM pages');
    expect(after[0].n).toBe(0);
  });
});

// ─── Exit-code semantics ───────────────────────────────────────────

describe('runDream — exit-code semantics', () => {
  test('clean/ok/partial statuses do not call process.exit', async () => {
    const spy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('UNEXPECTED_EXIT'); });
    await runDream(engine, ['--dir', repo, '--phase', 'lint', '--json']);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ─── v0.41.13: --source / --source-id wiring (supersedes PR #1559) ────
//
// Covers:
//   - argv repetition + conflict rules (parseArgs path)
//   - engine-null guard (D1 from eng review)
//   - assertSourceExists propagation (resolveSourceId path)
//   - archived-source guard (D2)
//   - --source-id alias equivalence (D3)
//   - --help short-circuit ordering (C-8)
//   - typed-error propagation (T3: TypeError must NOT be swallowed)
//   - end-to-end dream→doctor (D5): writeback flips cycle_freshness
//   - back-compat regression: bare `gbrain dream` writes no per-source stamp

describe('runDream — --source / --source-id (v0.41.13)', () => {
  async function seedSource(id: string, archived: boolean = false): Promise<void> {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, archived, created_at)
       VALUES ($1, $2, $3, '{}'::jsonb, $4, NOW())
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = EXCLUDED.archived`,
      [id, id, repo, archived],
    );
  }

  async function readLastFullCycleAt(sourceId: string): Promise<string | null> {
    const sources = await engine.listAllSources();
    const s = sources.find(x => x.id === sourceId);
    if (!s) return null;
    const raw = (s.config as any)?.last_full_cycle_at;
    return typeof raw === 'string' ? raw : null;
  }

  function phaseByName(report: any, name: string): any {
    return report?.phases?.find((p: any) => p.phase === name);
  }

  function expectNoImplicitSourceExclusions(report: any): void {
    expect(report?.phases.map((p: any) => p.phase)).toEqual(ALL_PHASES);
    for (const p of report.phases) {
      expect(p.details?.reason).not.toBe('excluded_from_implicit_source_cycle');
    }
  }

  // ─── parseArgs: --source missing / conflict / repetition ────────────

  test('--source with no value exits 2 with usage hint', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--source']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--source.*missing value/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  test('--source-id with no value exits 2 with usage hint', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--source-id']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/--source-id.*missing value/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  test('--source X --source Y (repeated, different values) exits 2', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--source', 'foo', '--source', 'bar']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/specify --source once/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  test('--source X --source X (repeated, same value) is accepted', async () => {
    await seedSource('alpha');
    const report = await runDream(engine, ['--dir', repo, '--phase', 'lint', '--source', 'alpha', '--source', 'alpha', '--json']);
    expect(report).toBeTruthy();
    if (report) expect(['ok', 'clean']).toContain(report.status);
  }, 300_000);

  test('--source X --source-id Y (conflict) exits 2', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(engine, ['--source', 'foo', '--source-id', 'bar']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/use --source OR --source-id, not both/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  // ─── Help short-circuit ordering (C-8 IRON RULE) ────────────────────

  test('--help --source whatever prints help and exits 0 (no engine-null error)', async () => {
    // engine null + --source set would normally exit 1, but --help short-circuits first.
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runDream(null, ['--help', '--source', 'anything']);
      expect(result).toBeUndefined();
    } catch (e: any) {
      throw new Error('--help with --source should NOT exit; got: ' + e.message);
    }
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.flat().join(' ')).toMatch(/Usage: gbrain dream/);
    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  // ─── Engine-null guard (D1) ─────────────────────────────────────────

  test('engine=null + --source set exits 1 with "requires a connected brain"', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDream(null, ['--source', 'whatever']);
    } catch (e: any) {
      expect(e.message).toBe('EXIT');
    }
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(/requires a connected brain/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  // ─── Unknown source (resolveSourceId throw) ─────────────────────────

  test('--source <unknown> exits 1 with assertSourceExists hint', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    let thrown = '';
    try {
      await runDream(engine, ['--source', 'no-such-source']);
    } catch (e: any) {
      thrown = e.message;
    }
    // Review fix: assertSourceExists now says "not found or is archived." —
    // dream's isResolverUserError must match BOTH wordings (like
    // code-callers/code-callees) so the resolver's user error surfaces as a
    // clean stderr line + exit 1, never a propagated stack trace.
    expect(thrown).toBe('EXIT');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const errOut = errSpy.mock.calls.flat().join(' ');
    expect(errOut).toMatch(/Source "no-such-source" not found/);
    expect(errOut).toMatch(/gbrain sources list/);
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  // ─── Archived source guard (D2) ─────────────────────────────────────

  test('--source <archived> exits 1 and leaves last_full_cycle_at untouched', async () => {
    await seedSource('archived-thing', /* archived = */ true);
    const before = await readLastFullCycleAt('archived-thing');
    expect(before).toBeNull();

    const exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    let thrown = '';
    try {
      await runDream(engine, ['--source', 'archived-thing']);
    } catch (e: any) {
      thrown = e.message;
    }
    // New contract: resolver throws the actionable error; either surface
    // must name the archived state and a recovery path.
    const errOut = errSpy.mock.calls.flat().join(' ') + ' ' + thrown;
    expect(errOut).toMatch(/archived/);
    expect(errOut).toMatch(/restore|sources list/);

    const after = await readLastFullCycleAt('archived-thing');
    expect(after).toBeNull(); // archived guard prevents writeback
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  // ─── Happy path: --source writes last_full_cycle_at (the bug fix) ───

  test('--source <existing> writes last_full_cycle_at on success (PR #1559 regression)', async () => {
    await seedSource('media-corpus');
    const before = await readLastFullCycleAt('media-corpus');
    expect(before).toBeNull();

    const t0 = Date.now();
    const report = await runDream(engine, ['--dir', repo, '--source', 'media-corpus', '--phase', 'lint', '--json']);
    expect(report).toBeTruthy();
    if (report) expect(['ok', 'clean']).toContain(report.status);

    const after = await readLastFullCycleAt('media-corpus');
    expect(after).not.toBeNull();
    const writtenMs = new Date(after!).getTime();
    expect(writtenMs).toBeGreaterThanOrEqual(t0);
    expect(writtenMs).toBeLessThanOrEqual(Date.now() + 1000);
  }, 300_000);

  // ─── Back-compat: bare `gbrain dream` does NOT write per-source stamp ─

  test('gbrain dream (no --source) stamps only the source whose local_path matches --dir (#1869)', async () => {
    // Pre-#1869 this asserted NO source was ever stamped without an explicit
    // --source — which is exactly the bug: a path-scoped `gbrain dream --dir`
    // run never landed a freshness stamp and doctor's cycle_freshness stayed
    // stale forever. New truth: the source whose local_path matches the
    // resolved brain dir is derived and stamped; unrelated sources stay
    // untouched (cross-source isolation).
    await seedSource('alpha'); // local_path = repo → derived + stamped
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, archived, created_at)
       VALUES ($1, $2, $3, '{}'::jsonb, false, NOW())`,
      ['beta', 'beta', '/somewhere/else'],
    );
    const report = await runDream(engine, ['--dir', repo, '--phase', 'lint', '--json']);
    expect(report).toBeTruthy();
    expect(await readLastFullCycleAt('alpha')).not.toBeNull();
    expect(await readLastFullCycleAt('beta')).toBeNull();
  }, 300_000);

  // ─── #4700: bare dream against a default-like source runs the FULL cycle ─

  test('bare dream runs the full cycle for a non-default sources.default target (#4700)', async () => {
    await seedSource('primary');
    await engine.setConfig('sources.default', 'primary');
    await engine.setConfig('sync.repo_path', repo);

    const report = await runDream(engine, ['--dry-run', '--json']);
    expect(report).toBeTruthy();
    expectNoImplicitSourceExclusions(report);
  }, 300_000);

  test('bare dream runs the full cycle for the sole non-default source (#4700)', async () => {
    await seedSource('solo');
    await engine.setConfig('sync.repo_path', repo);

    const report = await runDream(engine, ['--dry-run', '--json']);
    expect(report).toBeTruthy();
    expectNoImplicitSourceExclusions(report);
  }, 300_000);

  test('bare dream survives a stale sources.default: warns and falls back to the sole non-default source (#4700 review fix)', async () => {
    await seedSource('solo');
    // sources.default points at a source that no longer exists (deleted or
    // never restored) — the tier-5 fail-open posture treats it as absent.
    await engine.setConfig('sources.default', 'ghost-gone');
    await engine.setConfig('sync.repo_path', repo);

    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    let report: any;
    let errOut = '';
    try {
      report = await runDream(engine, ['--dry-run', '--json']);
      errOut = errSpy.mock.calls.flat().join(' ');
    } finally {
      errSpy.mockRestore();
    }
    expect(report).toBeTruthy();
    expectNoImplicitSourceExclusions(report); // fell back to 'solo' as the implicit default
    expect(errOut).toMatch(/ghost-gone/);
    expect(errOut).toMatch(/sources\.default/);
  }, 300_000);

  test('explicit --source remains a freshness-only source cycle even when it is sources.default', async () => {
    await seedSource('primary');
    await engine.setConfig('sources.default', 'primary');

    const report = await runDream(engine, ['--source', 'primary', '--dry-run', '--json']);
    expect(report).toBeTruthy();
    const synthesize = phaseByName(report, 'synthesize');
    expect(synthesize?.details?.reason).toBe('excluded_from_implicit_source_cycle');
    for (const phase of SOURCE_FRESHNESS_PHASES) {
      expect(phaseByName(report, phase)?.details?.reason).not.toBe('excluded_from_implicit_source_cycle');
    }
  }, 300_000);

  // ─── #4700 path-derived arm (#4745 ship-review gap): a `--dir` run derives
  // its source from the checkout; when that source IS the brain's default-like
  // source the run is still the canonical default cycle (full phase set), and
  // when it is some OTHER source it stays a freshness-only source cycle.
  // Two non-default sources with distinct local_paths so sole-non-default
  // routing cannot be what decides it — only sources.default can.

  test('--dir on the default-like source (sources.default) keeps the FULL implicit cycle', async () => {
    await seedSource('primary'); // local_path = repo → derived from --dir
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, archived, created_at)
       VALUES ('other', 'other', '/somewhere/else', '{}'::jsonb, false, NOW())`,
    );
    await engine.setConfig('sources.default', 'primary');

    const report = await runDream(engine, ['--dir', repo, '--dry-run', '--json']);
    expect(report).toBeTruthy();
    expectNoImplicitSourceExclusions(report);
  }, 300_000);

  test('--dir on a NON-default-like source stays freshness-only even though sources.default names another source', async () => {
    await seedSource('other'); // local_path = repo → derived from --dir
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, archived, created_at)
       VALUES ('primary', 'primary', '/somewhere/else', '{}'::jsonb, false, NOW())`,
    );
    await engine.setConfig('sources.default', 'primary');

    const report = await runDream(engine, ['--dir', repo, '--dry-run', '--json']);
    expect(report).toBeTruthy();
    // Freshness-only: the brain-wide phases are recorded as excluded...
    expect(phaseByName(report, 'synthesize')?.details?.reason).toBe('excluded_from_implicit_source_cycle');
    // ...while the per-source freshness phases still run.
    for (const phase of SOURCE_FRESHNESS_PHASES) {
      expect(phaseByName(report, phase)?.details?.reason).not.toBe('excluded_from_implicit_source_cycle');
    }
  }, 300_000);

  // ─── --source-id alias equivalence (D3) ─────────────────────────────

  test('--source-id <existing> is equivalent to --source (writes timestamp)', async () => {
    await seedSource('beta');
    const before = await readLastFullCycleAt('beta');
    expect(before).toBeNull();

    const report = await runDream(engine, ['--dir', repo, '--source-id', 'beta', '--phase', 'lint', '--json']);
    expect(report).toBeTruthy();
    if (report) expect(['ok', 'clean']).toContain(report.status);

    const after = await readLastFullCycleAt('beta');
    expect(after).not.toBeNull();
  }, 300_000);

  // ─── T3: TypeError MUST propagate (not swallowed by predicate-gated catch) ─

  test('non-resolver-user errors propagate uncaught (T3)', async () => {
    // Monkey-patch executeRaw to throw a synthetic TypeError on the
    // assertSourceExists SELECT. The typed-error catch in runDream only
    // matches resolver-user-error message shapes; a TypeError thrown
    // from any source-resolution path must bubble up with its original
    // stack trace (proving real programmer bugs are NOT hidden behind
    // operator-error UX). The patch MUST restore in finally — the engine
    // is shared file-wide; a leaked patch breaks every later test's
    // resetPgliteState.
    await seedSource('gamma');
    const original = (engine as any).executeRaw;
    let restored = false;
    try {
      // Throw a TypeError on the source-lookup SELECT that assertSourceExists runs.
      // Other executeRaw calls (used by engine internals during cycle) keep
      // working so the test exercises ONLY the resolution-path failure.
      (engine as any).executeRaw = async function(this: PGLiteEngine, sql: string, params?: unknown[]) {
        if (typeof sql === 'string' && /FROM\s+sources\s+WHERE\s+id\s*=/i.test(sql)) {
          throw new TypeError('synthetic-test-bug');
        }
        return original.call(this, sql, params);
      };
      await expect(
        runDream(engine, ['--dir', repo, '--source', 'gamma', '--phase', 'lint', '--json'])
      ).rejects.toThrow(/synthetic-test-bug/);
    } finally {
      (engine as any).executeRaw = original;
      restored = true;
    }
    expect(restored).toBe(true);
  });
});

// ─── #4730: --drain --dry-run --json payload shape ─────────────────────
//
// The dry-run preview never runs the drain loop, so it hand-builds the
// result envelope. It must carry the SAME #4730 keys as a real drain
// (`failures`, `omitted_failure_count`) so a `--json` consumer can parse
// both shapes with one schema.

describe('runDream — --drain --dry-run --json payload (#4730)', () => {
  test('carries failures: [] and omitted_failure_count: 0 alongside the legacy counters', async () => {
    const lines: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((msg: string) => { lines.push(String(msg)); });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Empty brain → remaining 0 → no EXIT_DRAIN_INCOMPLETE exit.
      await runDream(engine, ['--drain', '--dry-run', '--json']);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
    const line = lines.find(l => l.trim().startsWith('{'));
    expect(line).toBeDefined();
    const payload = JSON.parse(line!);
    expect(payload).toMatchObject({
      phase: 'extract_atoms',
      status: 'ok',
      dry_run: true,
      extracted: 0,
      remaining: 0,
      failure_count: 0,
      failures: [],
      omitted_failure_count: 0,
      last_error: null,
    });
    expect(Array.isArray(payload.failures)).toBe(true);
    expect(payload.failure_count).toBe(payload.failures.length + payload.omitted_failure_count);
  }, 300_000);
});

// ─── synthesize targeting flags (--input / --date / --from / --to) ──

async function dreamExit(args: string[]): Promise<{ code: number | undefined; stderr: string }> {
  let code: number | undefined;
  const exitSpy = spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c; throw new Error('EXIT'); }) as never);
  const errSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runDream(engine, ['--dir', repo, ...args]);
  } catch (e: any) {
    if (e.message !== 'EXIT') throw e;
  } finally {
    exitSpy.mockRestore();
  }
  const stderr = errSpy.mock.calls.flat().join(' ');
  errSpy.mockRestore();
  return { code, stderr };
}

async function dreamJson(args: string[]) {
  const lines: string[] = [];
  const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  const exitSpy = spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`EXIT ${c}`); }) as never);
  try {
    await runDream(engine, ['--dir', repo, ...args, '--dry-run', '--json']);
  } catch (e: any) {
    if (!String(e.message).startsWith('EXIT')) throw e;
  } finally {
    logSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return JSON.parse(lines.join('\n')) as { phases: Array<{ phase: string; status: string; summary: string; details?: Record<string, unknown> }> };
}

describe('runDream — synthesize targeting flags', () => {
  test('malformed dates, an inverted range and --input with a date filter exit 2 with the reason', async () => {
    const cases: Array<[string[], string]> = [
      [['--date', '2026-4-1'], '--date must be YYYY-MM-DD; got "2026-4-1"'],
      [['--from', '04/01/2026'], '--from must be YYYY-MM-DD'],
      [['--to', 'tomorrow'], '--to must be YYYY-MM-DD'],
      [['--from', '2026-04-25', '--to', '2026-04-01'], '--from (2026-04-25) is after --to (2026-04-01); empty range'],
      [['--input', '/tmp/gbrain-dream-fixture.txt', '--from', '2026-04-01'], '--input cannot be combined with --date / --from / --to'],
    ];
    for (const [args, message] of cases) {
      const r = await dreamExit(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain(message);
    }
  });

  test('#13482: a blank, missing or impossible date is refused instead of selecting every transcript', async () => {
    const corpus = mkdtempSync(join(tmpdir(), 'gbrain-dream-corpus-'));
    try {
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
      for (const day of ['2026-01-05', '2026-02-05']) writeFileSync(join(corpus, `${day}-example.txt`), 'User: the launch plan.\nAssistant: noted.\n'.repeat(80));
      const one = await dreamJson(['--phase', 'synthesize', '--date', '2026-01-05']);
      expect(one.phases[0].details).toMatchObject({ transcripts_discovered: 1 });
      for (const flag of ['--date', '--from', '--to']) {
        for (const value of [[''], ['  '], [], ['2026-13-45'], ['2026-02-30']]) {
          const r = await dreamExit(['--phase', 'synthesize', '--dry-run', flag, ...value]);
          expect({ flag, value, code: r.code, stderr: r.stderr }).toEqual({ flag, value, code: 2,
            stderr: expect.stringMatching(new RegExp(`${flag} (needs a date|".*" is not a date gbrain can read)\\. Nothing was started\\.[^]*${flag} 2026-03-01`)) });
        }
      }
    } finally {
      rmSync(corpus, { recursive: true, force: true });
    }
  });

  test('--input implies --phase synthesize and reaches the phase even with no corpus dir configured', async () => {
    const missing = join(repo, '..', 'gbrain-dream-missing-transcript.txt');
    const report = await dreamJson(['--input', missing]);
    expect(report.phases.map(p => p.phase)).toEqual(['synthesize']);
    expect(JSON.stringify(report.phases[0])).toContain(`could not read transcript at ${missing}`);
    const unscoped = await dreamJson(['--phase', 'synthesize']);
    expect(unscoped.phases[0].details).toMatchObject({ reason: 'not_configured' });
  });

  test('#10318 --input with a phase list that omits synthesize, or with no file, is a usage error', async () => {
    const other = await dreamExit(['--phase', 'extract_atoms', '--input', join(repo, 'transcript-example.txt'), '--dry-run']);
    expect(other.code).toBe(2);
    expect(other.stderr).toContain('--input is read only by the synthesize phase');
    for (const value of [[], ['']]) {
      const missing = await dreamExit(['--phase', 'synthesize', '--dry-run', '--input', ...value]);
      expect(missing.code).toBe(2);
      expect(missing.stderr).toContain('--input <file>: missing value');
    }
    const both = await dreamJson(['--phase', 'lint', '--phase', 'synthesize', '--input', join(repo, '..', 'gbrain-dream-missing-transcript.txt')]);
    expect(both.phases.map(p => p.phase)).toContain('synthesize');
  });

  test('--date, --from and --to reach the synthesize phase as explicit targets (they bypass the cooldown)', async () => {
    const corpus = mkdtempSync(join(tmpdir(), 'gbrain-dream-corpus-'));
    try {
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
      await engine.setConfig('dream.synthesize.last_completion_ts', new Date().toISOString());
      const cooled = await dreamJson(['--phase', 'synthesize']);
      expect(cooled.phases[0].details).toMatchObject({ reason: 'cooldown_active' });
      for (const target of [['--date', '2026-04-01'], ['--from', '2026-04-01'], ['--to', '2026-04-25']]) {
        const report = await dreamJson(['--phase', 'synthesize', ...target]);
        expect(report.phases[0], target.join(' ')).toMatchObject({ status: 'ok', summary: 'no transcripts to process' });
      }
    } finally {
      rmSync(corpus, { recursive: true, force: true });
    }
  });
});

describe('runDream — help and human totals', () => {
  test('--help documents dry-run synthesis cost and the cycle timezone setting', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runDream(engine, ['--help']);
      const help = logSpy.mock.calls.flat().join('\n');
      expect(help).toContain('skips the synthesis subagents');
      expect(help.toLowerCase()).toContain('zero llm calls');
      expect(help).toContain('gbrain config set cycle.timezone');
    } finally {
      logSpy.mockRestore();
    }
  });

  test('a cycle with work prints the totals line including the synth and patterns counters', async () => {
    await engine.putPage('notes/lonely-example', { type: 'note', title: 'Lonely', compiled_truth: 'No links here.', timeline: '' });
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runDream(engine, ['--dir', repo, '--phase', 'orphans']);
      const totals = logSpy.mock.calls.flat().map(String).find(l => l.includes('totals:'));
      expect(totals).toMatch(/orphans=[1-9]\d* synth_transcripts=0 synth_pages=0 patterns=0$/);
    } finally {
      logSpy.mockRestore();
    }
  });
});

// ─── v0.41.13 D5: end-to-end dream → checkCycleFreshness parity ───────
//
// Closes the column-rename drift class: if a future PR renames
// last_full_cycle_at on one side but not the other, both isolated
// tests stay green but production breaks. This exercises the FULL
// chain through the exact seam both sides consume.

describe('runDream → checkCycleFreshness end-to-end (D5)', () => {
  test('stale source becomes fresh after dream --source (column-name drift guard)', async () => {
    // Seed source with last_full_cycle_at backdated 25h (above warn floor).
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, archived, created_at)
       VALUES ('gamma', 'gamma', $1, jsonb_build_object('last_full_cycle_at', $2::text), false, NOW())`,
      [repo, stale],
    );

    // Doctor sees stale (warn or fail; we only care that it's NOT ok)
    const { checkCycleFreshness } = await import('../src/commands/doctor.ts');
    const beforeCheck = await checkCycleFreshness(engine);
    expect(beforeCheck.status).not.toBe('ok');

    // Run dream against the stale source.
    const report = await runDream(engine, ['--dir', repo, '--source', 'gamma', '--phase', 'lint', '--json']);
    expect(report).toBeTruthy();
    if (report) expect(['ok', 'clean']).toContain(report.status);

    // Doctor now sees fresh.
    const afterCheck = await checkCycleFreshness(engine);
    expect(afterCheck.status).toBe('ok');
  }, 300_000);
});
