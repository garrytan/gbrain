/**
 * Prompt 1 A8 regressions:
 *   1. Plain `gbrain doctor` defaults to a concise summary (headline + warnings/failures only);
 *      `--verbose` lists every passing/info/skipped check; `--only` shows named checks; `--json` stays full.
 *   2. A keyless-by-choice brain (`--no-embedding` / `embedding_disabled: true`) is not penalized
 *      for missing embeddings in `brain_score` (healthy linked keyless brain no longer scores 50/100).
 *   3. `skill_currency` does not falsely claim "(running inside the gbrain repo)" when invoked from
 *      a non-repo cwd / global install fallback (`install_path`).
 *
 * All fixtures are synthetic (alice-example, acme-example) and run hermetically in temp homes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks, doctorReportRemote } from '../src/commands/doctor.ts';
import { skillCurrencyCheck } from '../src/commands/doctor/skill-checks.ts';
import { explicitlyRequestedChecks, printDoctorCheckLines } from '../src/commands/doctor/render-human.ts';
import { findGbrainRoot } from '../src/core/skillpack/bundle.ts';
import { makeDoctorHome, runGbrain, type DoctorHome } from './helpers/doctor-json-golden.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const homes: DoctorHome[] = [];
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  for (const h of homes) h.cleanup();
});

async function makeKeylessLinkedBrain(prefix: string, withTimeline = false): Promise<DoctorHome> {
  const h = makeDoctorHome(prefix);
  homes.push(h);
  // Real first install has no partial skills workspace in HOME (test install_path fallback).
  rmSync(h.skillsDir, { recursive: true, force: true });

  const notes = join(h.home, 'notes');
  mkdirSync(join(notes, 'people'), { recursive: true });
  mkdirSync(join(notes, 'companies'), { recursive: true });
  const tl = withTimeline ? '\n## Timeline\n\n- **2025-01-10** | Joined Acme\n' : '';
  writeFileSync(
    join(notes, 'people', 'alice-example.md'),
    `---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\nWorks at [[companies/acme-example]].\n${tl}`,
  );
  writeFileSync(
    join(notes, 'companies', 'acme-example.md'),
    `---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\nFounded by [[people/alice-example]].\n${tl}`,
  );

  for (const args of [
    ['init', '--pglite', '--no-embedding'],
    ['import', notes, '--no-embed'],
    ['extract', 'links', '--source', 'db', '--include-frontmatter'],
  ]) {
    const res = await runGbrain(h, args);
    if (res.exitCode !== 0) throw new Error(`gbrain ${args.join(' ')} failed (${res.exitCode}): ${res.stderr}`);
  }
  return h;
}

describe('Prompt 1 A8: doctor default summary, keyless brain_score, and skill_currency', () => {
  test('plain doctor defaults to concise summary, --verbose lists all checks, --only shows named check, --json stays full', async () => {
    const h = await makeKeylessLinkedBrain('doctor-a8-summary');

    const summary = await runGbrain(h, ['doctor']);
    expect(summary.exitCode).toBe(0);
    const summaryLines = summary.stdout.trim().split('\n');
    expect(summaryLines.length).toBeLessThan(35);
    expect(summary.stdout).toContain('GBrain Health Check');
    expect(summary.stdout).toContain('Overall health score: 100/100. All checks passed.');
    expect(summary.stdout).toContain('passing, info, or skipped');
    expect(summary.stdout).toContain('re-run with `--verbose` to list all checks.');
    expect(summary.stdout).not.toContain('run `gbrain doctor --verbose`');
    expect(summary.stdout).not.toContain('  [OK] ');
    expect(summary.stdout).not.toContain('  [INFO] ');

    const verbose = await runGbrain(h, ['doctor', '--verbose']);
    expect(verbose.exitCode).toBe(0);
    const verboseLines = verbose.stdout.trim().split('\n');
    expect(verboseLines.length).toBeGreaterThan(200);
    expect(verbose.stdout).toContain('  [OK] connection: Connected, 2 pages');
    expect(verbose.stdout).toContain('  [INFO] embeddings:');

    const only = await runGbrain(h, ['doctor', '--only', 'connection']);
    expect(only.exitCode).toBe(0);
    expect(only.stdout).toContain('  [OK] connection: Connected, 2 pages');

    const jsonRun = await runGbrain(h, ['doctor', '--json']);
    expect(jsonRun.exitCode).toBe(0);
    const report = jsonRun.json as {
      schema_version: number;
      status: string;
      health_score: number;
      brain_checks_score: number;
      capped_by?: string[];
      checks: Array<{ name: string; status: string; message: string; severity?: string; readiness_state?: string }>;
    };
    expect(report.schema_version).toBe(2);
    expect(report.checks.length).toBeGreaterThan(200);
    expect(report.status).toBe('healthy');
    expect(report.health_score).toBe(100);
    expect(report.brain_checks_score).toBe(100);
    expect(report.capped_by).toEqual(['embeddings_disabled']);

    const brainScore = report.checks.find((c) => c.name === 'brain_score');
    expect(brainScore).toBeDefined();
    expect(brainScore!.status).toBe('ok');
    expect(brainScore!.message).toContain('Brain score 77/100');
    expect(brainScore!.message).toContain('embed off by choice');
    expect(brainScore!.message).not.toContain('embed 0/35');

    const skillCurr = report.checks.find((c) => c.name === 'skill_currency');
    expect(skillCurr).toBeDefined();
    expect(skillCurr!.status).toBe('ok');
    expect(skillCurr!.severity).toBe('info');
    expect(skillCurr!.readiness_state).toBe('not_applicable');
    expect(skillCurr!.message).not.toContain('running inside the gbrain repo');
    expect(skillCurr!.message).toContain('bundled skills');
  }, 240_000);

  test('plain doctor still prints failures and warnings while hiding passing checks', async () => {
    const h = makeDoctorHome('doctor-a8-warns');
    homes.push(h);
    const init = await runGbrain(h, ['init', '--pglite', '--no-embedding']);
    expect(init.exitCode).toBe(0);

    // Passing h.skillsDir (only 1 skill) triggers a real skill_currency WARN.
    const summary = await runGbrain(h, ['doctor', '--skills-dir', h.skillsDir]);
    expect(summary.exitCode).toBe(0);
    const lines = summary.stdout.trim().split('\n');
    expect(lines.length).toBeLessThan(40);
    expect(summary.stdout).toContain('  [WARN] skill_currency:');
    expect(summary.stdout).not.toContain('  [OK] connection:');
    expect(summary.stdout).toContain('--verbose');
  }, 180_000);

  test('keyless brain_score: 100/100 when all non-embed components pass, still warns when graph is poor, still penalizes non-keyless', async () => {
    await resetPgliteState(engine);
    await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_disabled'");

    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: 'Works at Acme.',
      timeline: '',
      frontmatter: {},
    });
    await engine.putPage('companies/acme-example', {
      type: 'company',
      title: 'Acme Example',
      compiled_truth: 'Founded by Alice.',
      timeline: '',
      frontmatter: {},
    });
    await engine.upsertChunks('people/alice-example', [{ chunk_index: 0, chunk_text: 'Works at Acme.', chunk_source: 'compiled_truth' }]);
    await engine.upsertChunks('companies/acme-example', [{ chunk_index: 0, chunk_text: 'Founded by Alice.', chunk_source: 'compiled_truth' }]);
    await engine.addLink('people/alice-example', 'companies/acme-example', 'works_at');
    await engine.addLink('companies/acme-example', 'people/alice-example', 'founded_by');
    await engine.addTimelineEntry('people/alice-example', { date: '2025-01-10', source: 'note', summary: 'Joined Acme' });
    await engine.addTimelineEntry('companies/acme-example', { date: '2025-01-10', source: 'note', summary: 'Founded' });

    // Non-keyless brain without embeddings MUST still penalize missing embeddings (65/100 -> warn).
    const enabledChecks = await buildChecks(engine, ['--only', 'brain_score'], null);
    const enabledScore = enabledChecks.find((c) => c.name === 'brain_score');
    expect(enabledScore).toBeDefined();
    expect(enabledScore!.status).toBe('warn');
    expect(enabledScore!.message).toContain('Brain score 65/100');
    expect(enabledScore!.message).toContain('embed 0/35');

    // Enable keyless-by-choice in DB config: same brain now scores 100/100 ok!
    await engine.setConfig('embedding_disabled', 'true');
    const keylessChecks = await buildChecks(engine, ['--only', 'brain_score'], null);
    const keylessScore = keylessChecks.find((c) => c.name === 'brain_score');
    expect(keylessScore).toBeDefined();
    expect(keylessScore!.status).toBe('ok');
    expect(keylessScore!.message).toBe('Brain score 100/100 (embed off by choice)');

    // Remote doctor also stops penalizing disabled embeddings.
    const remote = await doctorReportRemote(engine);
    const remoteScore = remote.checks.find((c) => c.name === 'brain_score');
    expect(remoteScore).toBeDefined();
    expect(remoteScore!.status).toBe('ok');
    expect(remoteScore!.message).toBe('Brain score 100/100 (embed off by choice)');

    // Keyless brain with genuinely unlinked/orphaned pages still warns.
    await resetPgliteState(engine);
    await engine.setConfig('embedding_disabled', 'true');
    await engine.putPage('people/bob-example', {
      type: 'person',
      title: 'Bob Example',
      compiled_truth: 'No links.',
      timeline: '',
      frontmatter: {},
    });
    await engine.upsertChunks('people/bob-example', [{ chunk_index: 0, chunk_text: 'No links.', chunk_source: 'compiled_truth' }]);
    const poorChecks = await buildChecks(engine, ['--only', 'brain_score'], null);
    const poorScore = poorChecks.find((c) => c.name === 'brain_score');
    expect(poorScore).toBeDefined();
    expect(poorScore!.status).toBe('warn');
    expect(poorScore!.message).toContain('Brain score 15/100');
    expect(poorScore!.message).toContain('embed off by choice');
  }, 120_000);

  test('skillCurrencyCheck distinguishes real repo checkout from install_path / non-repo cwd', () => {
    const root = findGbrainRoot();
    expect(root).not.toBeNull();
    const bundledSkills = join(root!, 'skills');

    // Actually inside the gbrain repo checkout -> keeps repo message.
    const inRepo = skillCurrencyCheck(bundledSkills, { cwd: root! });
    expect(inRepo.status).toBe('ok');
    expect(inRepo.message).toBe('skill currency not applicable (running inside the gbrain repo)');

    // Resolved via install_path fallback -> never claims running inside the gbrain repo.
    const fromInstallPath = skillCurrencyCheck(bundledSkills, { source: 'install_path', cwd: '/tmp' });
    expect(fromInstallPath.status).toBe('ok');
    expect(fromInstallPath.severity).toBe('info');
    expect(fromInstallPath.readiness_state).toBe('not_applicable');
    expect(fromInstallPath.message).not.toContain('running inside the gbrain repo');
    expect(fromInstallPath.message).toContain('bundled skills');

    // Even without source, running from a cwd outside the repo -> never claims running inside the gbrain repo.
    const outsideCwd = skillCurrencyCheck(bundledSkills, { cwd: '/tmp' });
    expect(outsideCwd.status).toBe('ok');
    expect(outsideCwd.message).not.toContain('running inside the gbrain repo');
  });

  test('summary keeps requested --probe, --probe-pglite, --fix, --index-audit, --content-audit results and ok checks carrying issues visible', async () => {
    expect(explicitlyRequestedChecks([])).toBeUndefined();
    expect(explicitlyRequestedChecks(['--probe'])?.has('embedding_provider')).toBe(true);
    expect(explicitlyRequestedChecks(['--probe-pglite'])?.has('pglite_scratch_probe')).toBe(true);
    const fixSet = explicitlyRequestedChecks(['--fix']);
    expect(fixSet?.has('stale_locks')).toBe(true);
    expect(fixSet?.has('belief_ledger_coverage')).toBe(true);
    expect(fixSet?.has('resolver_health')).toBe(true);
    expect(fixSet?.has('skill_brain_first')).toBe(true);
    expect(explicitlyRequestedChecks(['--index-audit'])?.has('index_audit')).toBe(true);
    expect(explicitlyRequestedChecks(['--content-audit'])?.has('oversized_pages')).toBe(true);

    const checks = [
      { name: 'connection', status: 'ok' as const, message: 'Connected, 2 pages' },
      { name: 'embedding_provider', status: 'ok' as const, message: 'Probed openai:text-embedding-3-small (1536 dims, 42ms)' },
      { name: 'pglite_scratch_probe', status: 'ok' as const, message: 'PGLite runtime healthy (scratch open + query succeeded in 180ms)' },
      { name: 'stale_locks', status: 'ok' as const, message: 'Reaped 1 dead-holder lock(s)' },
      {
        name: 'skill_audit',
        status: 'ok' as const,
        message: '1 suggestion',
        issues: [{ type: 'stale' as const, skill: 'example-skill', action: 'review skill' }],
      },
    ];
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(' '));
    try {
      printDoctorCheckLines(checks, false, () => null, explicitlyRequestedChecks(['--probe', '--probe-pglite', '--fix']));
    } finally {
      console.log = orig;
    }
    const out = lines.join('\n');
    expect(out).not.toContain('[OK] connection:');
    expect(out).toContain('[OK] embedding_provider: Probed openai:text-embedding-3-small');
    expect(out).toContain('[OK] pglite_scratch_probe: PGLite runtime healthy');
    expect(out).toContain('[OK] stale_locks: Reaped 1 dead-holder lock(s)');
    expect(out).toContain('[OK] skill_audit: 1 suggestion');
    expect(out).toContain('ACTION: review skill');
    expect(out).toContain('1 passing, info, or skipped check hidden (5 total)');

    // End-to-end CLI check: --probe-pglite and --fix --scope=brain print their requested receipts in summary mode.
    const h = makeDoctorHome('doctor-a8-explicit-flags');
    homes.push(h);
    const init = await runGbrain(h, ['init', '--pglite', '--no-embedding']);
    expect(init.exitCode).toBe(0);
    const probeRun = await runGbrain(h, ['doctor', '--probe-pglite', '--index-audit']);
    expect(probeRun.exitCode).toBe(0);
    expect(probeRun.stdout).toContain('[OK] pglite_scratch_probe:');
    expect(probeRun.stdout).toContain('[OK] index_audit:');
    expect(probeRun.stdout).not.toContain('  [OK] connection:');
    const fixRun = await runGbrain(h, ['doctor', '--fix', '--scope=brain']);
    expect(fixRun.exitCode).toBe(0);
    expect(fixRun.stdout).toContain('[OK] stale_locks:');
    expect(fixRun.stdout).not.toContain('  [OK] connection:');
  }, 180_000);
});
