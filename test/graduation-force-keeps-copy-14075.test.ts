/**
 * #14075: `gbrain migrate --to postgres --force` names what the target holds before the yes, and copies it into a schema of
 * its own before it replaces any of it, also when the run stops in between and is resumed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { runMigrateGraduation } from '../src/commands/migrate-graduation.ts';
import { graduationStatus, planGraduation, resumeGraduation, rollbackGraduation, runGraduation, type GraduationOptions } from '../src/core/persistence/engine-graduation.ts';
import { targetNotEmptyError } from '../src/core/persistence/graduation-errors.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { crashAt, makeHarness, probeRows, TARGET_URL, type Harness } from './helpers/graduation-harness.ts';

const POSTGRES_URL = process.env.DATABASE_URL;
const targets: Array<[string, string | undefined]> = [['pglite target', undefined]];
if (POSTGRES_URL) { assertSafeE2eDatabaseUrl(POSTGRES_URL); targets.push(['postgres target', POSTGRES_URL]); }

for (const [label, postgresUrl] of targets) {
  describe(`migrate --force keeps a copy of the target (${label})`, () => {
    let h: Harness;
    afterEach(async () => { await h.close(); });

    /** A target whose brain has two rows that the brain being moved doesn't have. */
    async function occupied(): Promise<void> {
      h = await makeHarness({ postgresUrl });
      await h.target.initSchema();
      await h.target.executeRaw('CREATE TABLE grad_probe (id integer PRIMARY KEY, v text NOT NULL)');
      await h.target.executeRaw(`INSERT INTO grad_probe VALUES (1, 'only here'), (90, 'only here too')`);
      const probe = h.deps.probeTarget!;
      h.deps.probeTarget = async (...args) => {
        const found = await probe(...args);
        return { ...found, nonEmptyTables: found.empty ? [] : ['grad_probe'] };
      };
    }
    const opts = (extra: Partial<GraduationOptions> = {}): GraduationOptions => ({ config: { engine: 'pglite', database_path: h.dataDir } as GraduationOptions['config'], to: 'postgres',
      url: TARGET_URL, env: {}, drainTimeoutMs: 60_000, force: true, yes: true, deps: h.deps, handoffTimeoutMs: 1_000, ...extra });
    const kept = async (schema: string) => (await h.target.executeRaw<{ id: number; v: string }>(`SELECT id, v FROM ${schema}.grad_probe ORDER BY id`)).map(r => `${r.id} ${r.v}`);
    const OLD = ['1 only here', '90 only here too'];

    test('the plan and the question name each table with its rows; the finished move names the copy', async () => {
      await occupied();
      await h.inHome(async () => {
        const plan = await planGraduation(opts({ yes: false }));
        expect(plan.wipes).toEqual([{ relation: 'grad_probe', rows: 2 }]);
        const out: string[] = [];
        const errors: string[] = [];
        const code = await runMigrateGraduation(['--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL', '--force'], {
          env: { GBRAIN_TARGET_URL: TARGET_URL }, out: t => { out.push(t); }, err: t => { errors.push(t); },
          api: { planGraduation: async () => plan } as never,
        });
        expect(code).toBe(3);
        expect(errors.join('')).toContain('Replaces: what that database holds now; rows per table: grad_probe (2).');
        const receipt = await runGraduation(opts({ expectPlanHash: plan.planHash }));
        expect(receipt.keptCopy?.tables).toContainEqual({ relation: 'grad_probe', rows: 2 });
        expect(await kept(receipt.keptCopy!.schema)).toEqual(OLD);
        expect((await probeRows(h.target)).map(r => r.v)).toEqual(['alpha', 'beta', 'gamma']);
        expect((await graduationStatus({ deps: h.deps })).keptCopy).toEqual(receipt.keptCopy);
      });
    }, 90_000);

    test('a run that stopped before the copy leaves the target complete, and resuming makes the copy first', async () => {
      await occupied();
      await h.inHome(async () => {
        const { planHash } = await planGraduation(opts({ yes: false }));
        let fenced = false;
        const live: typeof h.deps = {
          ...h.deps,
          initTargetSchema: async (...args) => { await h.deps.initTargetSchema!(...args); fenced = true; },
          probeTarget: async (...args) => { if (fenced) throw new Error('stopped before the copy'); return h.deps.probeTarget!(...args); },
        };
        await expect(runGraduation(opts({ expectPlanHash: planHash, deps: live }))).rejects.toThrow('stopped before the copy');
        expect((await probeRows(h.target)).map(r => `${r.id} ${r.v}`)).toEqual(OLD);
        const receipt = await resumeGraduation({ env: {}, deps: h.deps, handoffTimeoutMs: 1_000 });
        expect(await kept(receipt.keptCopy!.schema)).toEqual(OLD);
        expect((await probeRows(h.target)).map(r => r.v)).toEqual(['alpha', 'beta', 'gamma']);
      });
    }, 90_000);

    test('a run that stopped after the copy keeps that one, and a rollback still names it', async () => {
      await occupied();
      await h.inHome(async () => {
        const { planHash } = await planGraduation(opts({ yes: false }));
        await expect(runGraduation(opts({ expectPlanHash: planHash, pauseAt: 'verified', pauseHook: crashAt('verified') }))).rejects.toThrow();
        const schema = (await graduationStatus({ deps: h.deps })).keptCopy!.schema;
        const result = await rollbackGraduation({ env: {}, deps: h.deps, handoffTimeoutMs: 1_000 });
        expect(result).toMatchObject({ state: 'abandoned', keptCopy: { schema } });
        expect(await kept(schema)).toEqual(OLD);
      });
    }, 90_000);

    test('nothing is deleted when the copy cannot be made', async () => {
      await occupied();
      await h.inHome(async () => {
        const { planHash } = await planGraduation(opts({ yes: false }));
        const transaction = h.target.transaction.bind(h.target);
        h.target.transaction = (fn => transaction(tx => {
          const executeRaw = tx.executeRaw.bind(tx);
          tx.executeRaw = ((sql: string, ...rest: never[]) => /^CREATE TABLE gbrain_kept_/.test(sql) ? Promise.reject(new Error('no space left on device')) : executeRaw(sql, ...rest)) as typeof tx.executeRaw;
          return fn(tx);
        })) as typeof h.target.transaction;
        await expect(runGraduation(opts({ expectPlanHash: planHash }))).rejects.toThrow('no space left on device');
        expect((await probeRows(h.target)).map(r => `${r.id} ${r.v}`)).toEqual(OLD);
      });
    }, 90_000);
  });
}

test('the refusal without --force lists the tables, not a made-up number of rows', () => {
  const error = targetNotEmptyError({ host: 'db.acme-example.test', tables: [{ relation: 'pages' }, { relation: 'facts', rows: 3 }] });
  expect(error.message + error.why).toContain('(pages, facts (3))');
});
