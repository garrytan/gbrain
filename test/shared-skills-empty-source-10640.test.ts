/**
 * #10640: v0.53.0 asked a source with no content root and no pages (a conversation archive's source, registered again
 * before its first archived day) for a database-only export, which has nothing to write, so doctor's
 * `minions_migration` warned `migration_host_work_pending` after every re-registration. And `doctor --only
 * minions_migration` ran without the brain, so it reported "not applicable" while the full doctor warned.
 *
 * Protects: such a source owes no host work (the migration records no export stage for it, and a stored report from
 * before the fix no longer warns); once it holds a page or gains a root, the recorded `no_pages` row warns again and a rerun asks for the
 * export; and `--only
 * minions_migration` connects the brain like the full run. Seams: none; the real migration and doctor check on PGLite
 * always and Postgres with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runSharedSkillsMigration } from '../src/core/shared-skills/migration.ts';
import { sharedSkillsHostWork } from '../src/core/shared-skills/migration-host-work.ts';
import { minionsMigrationEntry } from '../src/commands/doctor/checks/local-runtime.ts';
import { onlyNeedsEngine } from '../src/commands/doctor/registry.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'archive-example';
const REPORT_KEY = 'shared_skills.migration.v1';
const work = mkdtempSync(join(tmpdir(), 'gbrain-10640-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const ctxOf = (engine: BrainEngine): OperationContext => ({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default',
  remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } });

/** A report as an earlier build stored it: the rootless source's inventory stage still asks for the export. */
const staleReport = JSON.stringify({ version: 1, status: 'action_required', pending_actions: [], permission_changes: [], sources: [{ source_id: SOURCE,
  source_incarnation: '00000000-0000-4000-8000-000000000000', root: null, publication: 'prose_only', status: 'action_required',
  stages: [{ stage: 'inventory', status: 'action_required', reason: `db_only_export_required: preview gbrain apply-migrations --migration 0.53.0 --export-db-only --content-root <new-root> --export-source ${SOURCE} --dry-run --json` }] }] });

async function hostWorkChecks(engine: BrainEngine): Promise<Check[]> {
  const home = mkdtempSync(join(work, 'doctor-'));
  mkdirSync(join(home, '.gbrain', 'migrations'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'migrations', 'completed.jsonl'), JSON.stringify({ version: '0.53.0', status: 'complete', apply_migrations_pending: true }) + '\n');
  const ctx = { engine, progress: { heartbeat() {}, finish() {} }, args: [] } as unknown as DoctorContext;
  return withEnv({ GBRAIN_HOME: home }, async () => (await minionsMigrationEntry.run(ctx) as Check[])
    .filter(c => (c.details as { code?: string } | undefined)?.code === 'migration_host_work_pending'));
}

test('#10640: doctor --only minions_migration connects the brain, as the full run does', () => {
  expect(onlyNeedsEngine(new Set(['minions_migration']))).toBe(true);
});

const arms = [{ backend: 'pglite', databaseUrl: undefined as string | undefined },
  ...(process.env.DATABASE_URL ? [{ backend: 'postgres', databaseUrl: process.env.DATABASE_URL }] : [])];

for (const { backend, databaseUrl } of arms) {
  describe(`#10640 a rootless source with no pages (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const home = join(work, `home-${backend}`);
    beforeAll(async () => {
      ({ engine, close } = await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => isolatedSharedSkillsEngine(databaseUrl)));
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::jsonb)', [SOURCE, '{}']);
    }, 120_000);
    afterAll(async () => { await close(); });

    const stored = (row: object) => engine.setConfig(REPORT_KEY, JSON.stringify({ version: 1, status: 'complete', pending_actions: [], permission_changes: [], sources: [row] }));
    let recorded: object;
    const migrate = async () => (await withEnv({ GBRAIN_HOME: home }, () => runSharedSkillsMigration(ctxOf(engine)))).sources.find(s => s.source_id === SOURCE)!;

    test('owes no export, and a stored report from before the fix no longer warns', async () => {
      const row = await migrate();
      expect(row.stages.map(s => [s.stage, s.status, s.reason?.split(':')[0]])).toEqual([['inventory', 'complete', 'no_pages']]);
      expect(row.status).toBe('complete');
      recorded = row;
      await stored(recorded);
      expect((await sharedSkillsHostWork(engine)).sources).toEqual([]);
      expect(await hostWorkChecks(engine)).toEqual([]);
      await engine.setConfig(REPORT_KEY, staleReport);
      expect((await sharedSkillsHostWork(engine)).sources).toEqual([]);
      expect(await hostWorkChecks(engine)).toEqual([]);
      await stored(recorded);
      await engine.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1', [SOURCE, join(work, 'archive-root')]);
      expect((await sharedSkillsHostWork(engine)).sources).toEqual([SOURCE]);
      await engine.executeRaw('UPDATE sources SET local_path=NULL WHERE id=$1', [SOURCE]);
    }, 120_000);

    test('a source recorded as no_pages that gains a root migrates at that root, with no root-changed conflict', async () => {
      const root = join(work, `root-${backend}`);
      mkdirSync(root, { recursive: true });
      expect((await migrate()).stages.map(s => s.reason?.split(':')[0])).toEqual(['no_pages']);
      await engine.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1', [SOURCE, root]);
      try {
        const row = await migrate();
        expect(row.stages.filter(s => s.code === 'local_conflict').map(s => s.reason)).toEqual([]);
        expect(row.root).toBe(root);
      } finally {
        await engine.executeRaw('UPDATE sources SET local_path=NULL WHERE id=$1', [SOURCE]);
      }
    }, 120_000);

    test('once it holds a page it owes the export again, and doctor warns', async () => {
      await engine.putPage('notes/first-day', { type: 'note', title: 'First day', compiled_truth: 'Archived notes.', timeline: '', frontmatter: {} }, { sourceId: SOURCE });
      await stored(recorded);
      expect((await sharedSkillsHostWork(engine)).sources).toEqual([SOURCE]);
      expect(await hostWorkChecks(engine)).toHaveLength(1);
      const row = await migrate();
      expect(row.stages.map(s => [s.stage, s.status, s.reason?.split(':')[0]])).toEqual([['inventory', 'action_required', 'db_only_export_required']]);
      expect((await sharedSkillsHostWork(engine)).sources).toContain(SOURCE);
      await engine.setConfig(REPORT_KEY, staleReport);
      expect(await hostWorkChecks(engine)).toHaveLength(1);
    }, 120_000);
  });
}
