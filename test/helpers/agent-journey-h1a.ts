/**
 * The H1a keyless agent journey's shared pieces (GST-3002): the brain helpers and the CLI journey, defined once and
 * run per stdin mode by test/agent-journey.serial.test.ts (stdin </dev/null) and
 * test/agent-journey-silent-stdin.serial.test.ts (an open pipe that never writes). The MCP journey and the missing-brain
 * journey are test/agent-journey-mcp.serial.test.ts and test/agent-journey-missing-brain.serial.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { LATEST_VERSION, hasPendingMigrations } from '../../src/core/migrate.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './write-attribution.ts';
import { snapshotBrain, type BrainSnapshot } from './fresh-brain-snapshot.ts';
import { gb, journeyGolden, oneDocument, type StdinMode } from './agent-journey.ts';

export const MARKER = 'quokka-journey-marker';
export const PAGES = 3;
/** The background onboarding refresh races these calls; test/mcp-onboarding.test.ts owns those notices, this journey pins the degraded one. */
export const MISSING_KEY_INIT = ['init', '--pglite', '--embedding-model', 'openai:text-embedding-3-small', '--skip-embed-check', '--json'];
export const QUIET_ONBOARDING = { GBRAIN_NO_ONBOARD_NUDGE: '1' };

export function brainPath(home: string): string { return join(home, '.gbrain', 'brain.pglite'); }

async function withBrain<T>(home: string, fn: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: brainPath(home) });
  try { return await fn(engine); } finally { await engine.disconnect(); }
}

/** Brain state an unauthorized run must leave alone. The agent-contract event log (E11) and audit trail record the refusal by design. */
async function brainState(home: string): Promise<BrainSnapshot> {
  const snap = await snapshotBrain(home, brainPath(home));
  for (const key of Object.keys(snap.files)) {
    if (/(^|\/)\.gbrain\/(agent-contract|audit)(\/|$)/.test(key)) delete snap.files[key];
  }
  return snap;
}

export function writeNotes(home: string): string {
  const dir = join(home, 'notes');
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= PAGES; i++) {
    writeFileSync(join(dir, `journey-note-${i}.md`), `---\ntitle: Journey note ${i}\n---\n\n# Journey note ${i}\n\nThe ${MARKER} ${i} lives in note ${i}.\n`);
  }
  return dir;
}

/** A repairable finding a real legacy brain carries: a timeline row that exists only in the database. */
async function seedRepairableFinding(home: string): Promise<void> {
  await withBrain(home, engine => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
    `INSERT INTO timeline_entries(page_id,date,source,summary,detail)
       SELECT id,'2026-07-01','legacy','A database-only event','' FROM pages WHERE source_id='default' AND slug='journey-note-1'`),
  TEST_WRITE_ATTRIBUTION)));
}

export interface DoctorReport { status: string; health_score: number; capped_by?: string[]; checks: Array<{ name: string; status: string; message: string; fix?: { argv?: string[]; next?: string }; fix_unavailable_reason?: string }> }

export function expectHealthy(report: DoctorReport, label: string): void {
  expect(report.health_score, `${label}: health_score`).toBeGreaterThanOrEqual(90);
  expect(report.capped_by, `${label}: capped_by names the keyless choice`).toEqual(['embeddings_disabled']);
  const fails = report.checks.filter(c => c.status === 'fail').map(c => `${c.name}: ${c.message}`);
  expect(fails, `${label}: no FAIL`).toEqual([]);
  const unfixable = report.checks.filter(c => c.status === 'warn' && !c.fix?.argv).map(c => `${c.name}: ${c.message} (${c.fix_unavailable_reason})`);
  expect(unfixable, `${label}: every WARN carries an executable fix`).toEqual([]);
}

/** The H1a keyless CLI journey for one stdin mode: each mode is its own serial file, so neither carries the other's runtime. */
export function defineCliJourney(stdin: StdinMode): void {
  describe(`H1a keyless CLI journey, stdin ${stdin === 'devnull' ? '</dev/null' : 'an open silent pipe'}`, () => {
    let home = '';
    const cli = (args: string[], timeoutMs = 120_000) => gb(home, args, { stdin, timeoutMs });

    beforeAll(() => { home = mkdtempSync(join(tmpdir(), `gbrain-journey-${stdin}-`)); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); });

    test('init --pglite --no-embedding --json: one document with the first-run decision bundle', async () => {
      const r = await cli(['init', '--pglite', '--no-embedding', '--json']);
      expect(r.exitCode, r.stderr).toBe(0);
      const doc = oneDocument(r, 'init --json');
      expect(doc).toMatchObject({ status: 'success', engine: 'pglite', contract_version: 1 });
      const bundles = (doc.notices as Array<Record<string, any>>).filter(n => n.code === 'first_run_decisions');
      expect(bundles).toHaveLength(1);
      const bundle = bundles[0]!;
      expect(bundle).toMatchObject({ kind: 'ask', contract_version: 1 });
      expect(bundle.user_message).toContain('Nothing needs an answer now');
      expect(bundle.decisions.map((d: { id: string }) => d.id)).toContain('search_mode');
      expect(bundle.decisions.map((d: { id: string }) => d.id)).not.toContain('harness_wiring');
      expect((doc.notices as Array<Record<string, any>>).find(n => n.code === 'harness_wiring')).toMatchObject({ kind: 'info', fix: { actor: 'user', next: 'report' } });
      for (const d of bundle.decisions) {
        expect(d.options.map((o: { id: string }) => o.id), `${d.id}: default is an option`).toContain(d.default);
        expect(d.default_reason, `${d.id}: default_reason`).toBeTruthy();
      }
      // No fabricated user fact: the brain holds no pages and no facts after init.
      await withBrain(home, async engine => {
        expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages'))[0]!.n).toBe(0);
        expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM facts'))[0]!.n).toBe(0);
      });
      if (stdin === 'devnull') journeyGolden('init-first-run.json', doc, { home });
    }, 150_000);

    test('day-zero doctor --json: 0 WARN, 0 FAIL, health >= 90, capped_by', async () => {
      const r = await cli(['doctor', '--json']);
      expect(r.exitCode, r.stderr).toBe(0);
      const report = oneDocument(r, 'doctor --json') as DoctorReport;
      expect(report.checks.filter(c => c.status !== 'ok').map(c => `${c.status} ${c.name}: ${c.message}`)).toEqual([]);
      expectHealthy(report, 'day zero');
    }, 150_000);

    test('day-zero doctor --remediate: nothing to do, nothing changed', async () => {
      const before = await brainState(home);
      const r = await cli(['doctor', '--remediate', '--json']);
      expect(r.exitCode, r.stderr).toBe(0);
      expect(oneDocument(r, 'doctor --remediate --json')).toMatchObject({ healthy: true, submitted: [], repairs_completed: 0 });
      expect(await brainState(home)).toEqual(before);
    }, 150_000);

    test(`import ${PAGES} pages --no-embed --json: one document`, async () => {
      const r = await cli(['import', writeNotes(home), '--no-embed', '--json']);
      expect(r.exitCode, r.stderr).toBe(0);
      expect(oneDocument(r, 'import --json')).toMatchObject({ status: 'success', imported: PAGES, errors: 0 });
    }, 150_000);

    test('doctor --remediate without authorization: exit 3, the consent payload, nothing mutated', async () => {
      await seedRepairableFinding(home);
      const before = await brainState(home);
      const r = await cli(['doctor', '--remediate', '--include-repairs', '--json']);
      expect(r.exitCode, r.stderr).toBe(3);
      const payload = oneDocument(r, 'doctor --remediate --json (refused)');
      expect(payload).toMatchObject({
        status: 'confirmation_required', error: 'confirmation_required', code: 'confirmation_required',
        effects: ['paid', 'destructive'], actor: 'agent', contract_version: 1,
      });
      expect(payload.fix.next).toBe('ask_user');
      expect(payload.fix.argv.slice(0, 3)).toEqual(['gbrain', 'doctor', '--remediate']);
      expect(payload.fix.argv).toEqual(expect.arrayContaining(['--yes', '--expect', payload.plan_hash]));
      expect(payload.user_message).toBeTruthy();
      expect(await brainState(home)).toEqual(before);

      // Human output on a non-TTY: the [AGENT] block with a fenced [SHOW USER] relay, still nothing changed.
      const human = await cli(['doctor', '--remediate', '--include-repairs']);
      expect(human.exitCode).toBe(3);
      expect(human.stdout).toContain('[AGENT]');
      expect(human.stdout).toContain('[SHOW USER]');
      expect(await brainState(home)).toEqual(before);
    }, 200_000);

    test('pending-migration brain: the refusal leaves the schema version unchanged; the approved fix migrates after consent', async () => {
      const pending = String(LATEST_VERSION - 1);
      await withBrain(home, engine => engine.setConfig('version', pending));
      const r = await cli(['doctor', '--remediate', '--include-repairs', '--json']);
      expect(r.exitCode, r.stderr).toBe(3);
      const payload = oneDocument(r, 'doctor --remediate --json (pending migration)');
      expect(payload.code).toBe('confirmation_required');
      await withBrain(home, async engine => {
        expect(await engine.getConfig('version')).toBe(pending);
        expect(await hasPendingMigrations(engine)).toBe(true);
      });

      // The user agreed: the agent runs fix.argv exactly as given.
      const fixArgv = payload.fix.argv as string[];
      expect(fixArgv[0]).toBe('gbrain');
      const approved = await cli(fixArgv.slice(1), 240_000);
      expect(approved.exitCode, approved.stderr.slice(-3000)).toBe(0);
      const result = oneDocument(approved, 'approved doctor --remediate');
      expect(result.repairs_completed).toBe(1);
      await withBrain(home, async engine => {
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      });
      const verify = await cli(['doctor', '--only', 'timeline_history', '--json']);
      expect(verify.exitCode, verify.stderr).toBe(0);
      const check = (oneDocument(verify, 'doctor --only timeline_history').checks as DoctorReport['checks']).find(c => c.name === 'timeline_history');
      expect(check?.status).toBe('ok');
    }, 300_000);

    test('after import and remediation: doctor --json health >= 90 with capped_by; every WARN has a fix', async () => {
      const r = await cli(['doctor', '--json']);
      expect(r.exitCode, r.stderr).toBe(0);
      expectHealthy(oneDocument(r, 'doctor --json (after import)') as DoctorReport, 'after import');
    }, 150_000);
  });
}
