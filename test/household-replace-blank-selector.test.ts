/**
 * Regression suite for garrytan/gbrain#11780 (GST-6859):
 * `household replace` (and sibling household selectors) must fail closed with typed
 * `invalid_params` and zero DB mutations when an explicitly supplied subject selector
 * normalizes empty/blank (e.g. `--about '   '`, `--about ""`, `about: []`, `about: ["   "]`,
 * `about: [".md"]`), while omitted `--about` / omitted `about` still performs whole-source
 * replacement and valid non-empty subject selectors replace only matching subjects.
 *
 * Runs end-to-end against both PGLite and PostgreSQL 16 (CLI subprocesses, trusted-local
 * `handleToolCall`, direct `replaceHouseholdRecords`, and remote HTTP `dispatchToolCall`).
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { AT_RISK_CANDIDATES_KEY } from '../src/core/household/at-risk.ts';
import { replaceHouseholdRecords } from '../src/core/ops/household.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '../src/cli.ts');
const OWNER = 'alice-example';
const ADULT = 'bob-example';
const HELPER = 'casey-example';
const ALICE_SLUG = 'household/supplies/alice-vitamins';
const BOB_SLUG = 'household/supplies/bob-coffee';
const GENERAL_SLUG = 'household/supplies/paper-towels';

interface DbSnapshot {
  pages: Array<{ slug: string; knowledge_revision: string; frontmatter: Record<string, unknown> }>;
  versionCount: number;
  requestCount: number;
  atRiskCandidates: string | null;
}

for (const backend of testBackends()) {
  describe(`household replace blank subject selector (${backend})`, () => {
    let home: string;
    let close: (() => Promise<void>) | undefined;
    let pg: BrainEngine | undefined;
    let pglite: PGLiteEngine | undefined;
    let ownerToken: string;

    async function cli(args: string[]) {
      const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], {
        cwd: home,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
        env: {
          PATH: process.env.PATH,
          HOME: home,
          GBRAIN_HOME: home,
          GBRAIN_DISABLE_UPDATE_CHECK: '1',
          GBRAIN_NO_BANNER: '1',
          GBRAIN_BACKUP_CHECK: '0',
        },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, code };
    }

    async function withEngine<T>(fn: (engine: BrainEngine) => Promise<T>): Promise<T> {
      return withEnv({ GBRAIN_HOME: home }, async () => {
        if (pg) return fn(pg);
        const { database_path } = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8'));
        await pglite!.connect({ database_path });
        try {
          return await fn(pglite!);
        } finally {
          await pglite!.disconnect();
        }
      });
    }

    async function snapshotState(): Promise<DbSnapshot> {
      return withEngine(async (engine) => {
        const pages = await engine.executeRaw<{ slug: string; knowledge_revision: string; frontmatter: Record<string, unknown> }>(
          `SELECT slug, knowledge_revision, frontmatter FROM pages WHERE type = 'household' AND deleted_at IS NULL ORDER BY slug`,
        );
        const [versions] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_versions');
        const [requests] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests');
        const atRiskCandidates = await engine.getConfig(AT_RISK_CANDIDATES_KEY);
        return {
          pages: pages.map((r) => ({
            slug: r.slug,
            knowledge_revision: r.knowledge_revision,
            frontmatter: typeof r.frontmatter === 'string' ? JSON.parse(r.frontmatter) : r.frontmatter,
          })),
          versionCount: Number(versions?.n ?? 0),
          requestCount: Number(requests?.n ?? 0),
          atRiskCandidates,
        };
      });
    }

    async function remoteCall(op: string, params: Record<string, unknown>) {
      return withEngine(async (engine) => {
        const provider = new GBrainOAuthProvider({
          sql: sqlQueryForEngine(engine),
          transaction: (fn) => engine.transaction((tx) => fn(sqlQueryForEngine(tx))),
        });
        const auth = await provider.verifyAccessToken(ownerToken) as unknown as AuthInfo;
        const out = await dispatchToolCall(engine, op, params, {
          remote: true,
          transport: 'http',
          auth,
          sourceId: 'default',
          takesHoldersAllowList: ['world'],
          inboundFrameBytes: 4 * 1024 * 1024,
        } as never);
        const text = out.content.map((c: { text: string }) => c.text).join('\n');
        let json: Record<string, unknown> = {};
        try { json = JSON.parse(text); } catch { /* prose */ }
        return { isError: out.isError === true, text, json };
      });
    }

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-household-replace-blank-${backend}-`));
      if (backend === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        close = isolated.close;
        pg = isolated.engine;
        const init = await cli(['init', '--url', isolated.databaseUrl, '--non-interactive', '--no-embedding']);
        expect(init.code, init.stderr).toBe(0);
      } else {
        pglite = new PGLiteEngine();
        const init = await cli(['init', '--pglite', '--no-embedding']);
        expect(init.code, init.stderr).toBe(0);
      }

      // Seed household records while the brain serves one person (no readable_by yet),
      // then enable multi-member serving so any whole-source replace WOULD rewrite all 3 rows.
      await withEngine(async (engine) => {
        await engine.setConfig('brain.timezone', 'America/Los_Angeles');
        await handleToolCall(engine, 'household_add', {
          kind: 'supply',
          title: 'Alice vitamins',
          cadence: '30d',
          last_done: '2026-11-20',
          about: ['people/alice-example'],
          about_role: 'adult',
          handled_by: OWNER,
        });
        await handleToolCall(engine, 'household_add', {
          kind: 'supply',
          title: 'Bob coffee',
          cadence: '14d',
          last_done: '2026-11-20',
          about: ['people/bob-example'],
          about_role: 'adult',
          handled_by: ADULT,
        });
        await handleToolCall(engine, 'household_add', {
          kind: 'supply',
          title: 'Paper towels',
          cadence: '30d',
          last_done: '2026-11-20',
        });

        for (const member of [OWNER, ADULT, HELPER]) {
          await addMember(engine, member, { remote: false });
        }
        await addGroup(engine, 'household-adults', [OWNER, ADULT]);
        await addGroup(engine, 'household-helpers', [HELPER]);
        await addGroup(engine, 'household-chats', []);
        await setOwner(engine, OWNER);

        const minted = await mintLegacyToken(engine, {
          name: 'hh-blank-owner',
          scopes: ['read', 'write'],
          takesHolders: ['world'],
        });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: OWNER });
        ownerToken = minted.token;
        __resetPrivateVisibilityCacheForTests();
      });

      const initial = await snapshotState();
      expect(initial.pages.map((p) => p.slug)).toEqual([ALICE_SLUG, BOB_SLUG, GENERAL_SLUG]);
      for (const page of initial.pages) {
        expect(page.frontmatter.readable_by).toBeUndefined();
      }
    }, 180_000);

    afterAll(async () => {
      await close?.();
      rmSync(home, { recursive: true, force: true });
    });

    test('CLI household replace rejects blank/whitespace --about selectors with invalid_params and zero mutations', async () => {
      const before = await snapshotState();
      const blankCases: string[][] = [
        ['household', 'replace', '--about', '   ', '--json'],
        ['household', 'replace', '--about', '', '--json'],
        ['household', 'replace', '--about', ',', '--json'],
        ['household', 'replace', '--about', ' , ', '--json'],
        ['household', 'replace', '--about', '.md', '--json'],
        ['household', 'replace', '--about', '  .MD  ', '--json'],
        ['household', 'replace', '--about', 'people/alice-example,   ', '--json'],
        ['household', 'replace', '--about', '   ', '--role', 'child', '--json'],
      ];

      for (const args of blankCases) {
        const res = await cli(args);
        expect(res.code, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
        const body = JSON.parse(res.stdout);
        expect(body.code).toBe('invalid_params');
        expect(await snapshotState()).toEqual(before);
      }
    }, 120_000);

    test('household_replace op rejects blank/empty about selectors with invalid_params, preserves remote=true refusal, and replaceHouseholdRecords never falls through on []', async () => {
      const before = await snapshotState();
      const badParams: Array<Record<string, unknown>> = [
        { about: [] },
        { about: ['   '] },
        { about: [''] },
        { about: ['   ', ''] },
        { about: ['.md'] },
        { about: ['  .MD  '] },
        { about: ['people/alice-example', '   '] },
        { about: ['people/alice-example', '.md'] },
        { about: [123] },
        { about: [], role: 'child' },
        { about: ['   '], role: 'child' },
      ];

      await withEngine(async (engine) => {
        for (const params of badParams) {
          const err = await handleToolCall(engine, 'household_replace', params).then(
            () => null,
            (e: unknown) => e as { code?: string; message?: string },
          );
          expect(err, `expected invalid_params for ${JSON.stringify(params)}`).not.toBeNull();
          expect(err!.code).toBe('invalid_params');
        }

        // Defense in depth: direct helper call with an explicit empty/blank list never enters whole-source replacement.
        const ctx: OperationContext = {
          engine,
          config: { engine: backend },
          remote: false,
          dryRun: false,
          sourceId: 'default',
          logger: { info() {}, warn() {}, error() {} },
        };
        expect(await replaceHouseholdRecords(ctx, 'default', [])).toEqual({ checked: 0, replaced: [] });
        expect(await replaceHouseholdRecords(ctx, 'default', ['   '])).toEqual({ checked: 0, replaced: [] });
      });

      // gbrain call CLI surface also rejects blank/empty about selectors with zero mutations.
      for (const payload of ['{"about":[]}', '{"about":["   "]}', '{"about":[".md"]}']) {
        const callRes = await cli(['call', 'household_replace', payload]);
        expect(callRes.code, `payload=${payload} stdout=${callRes.stdout} stderr=${callRes.stderr}`).toBe(2);
        expect(JSON.parse(callRes.stdout).code).toBe('invalid_params');
      }

      // Remote MCP callers stay refused and mutate nothing.
      for (const params of [{ about: ['   '] }, { about: [] }]) {
        const remote = await remoteCall('household_replace', params);
        expect(remote.isError).toBe(true);
      }

      expect(await snapshotState()).toEqual(before);
    }, 120_000);

    test('sibling household handlers reject blank selectors instead of falling through to unscoped reads or writes', async () => {
      const before = await snapshotState();

      // CLI household due with blank --about or --handled-by
      for (const args of [
        ['household', 'due', '--about', '   ', '--json'],
        ['household', 'due', '--about', '', '--json'],
        ['household', 'due', '--handled-by', '   ', '--json'],
        ['household', 'due', '--handled-by', '', '--json'],
      ]) {
        const res = await cli(args);
        expect(res.code, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
        expect(JSON.parse(res.stdout).code).toBe('invalid_params');
      }

      // Op + remote MCP household_due with whitespace about / handled_by
      await withEngine(async (engine) => {
        for (const params of [{ about: '   ' }, { handled_by: '   ' }]) {
          const err = await handleToolCall(engine, 'household_due', params).then(
            () => null,
            (e: unknown) => e as { code?: string },
          );
          expect(err, `expected invalid_params for household_due ${JSON.stringify(params)}`).not.toBeNull();
          expect(err!.code).toBe('invalid_params');
        }
        // Omitted and MCP empty-string absent-idiom still return all seeded records.
        const all = await handleToolCall(engine, 'household_due', { include: 'all', window_days: 366 }) as { items: unknown[] };
        expect(all.items.length).toBe(3);
      });

      for (const params of [{ about: '   ' }, { handled_by: '   ' }]) {
        const remote = await remoteCall('household_due', params);
        expect(remote.isError).toBe(true);
        expect(remote.json.code).toBe('invalid_params');
      }
      const remoteAbsent = await remoteCall('household_due', { about: '', handled_by: '', include: 'all', window_days: 366 });
      expect(remoteAbsent.isError).toBe(false);

      // CLI + op + remote MCP household_add with blank about entries must fail closed and write nothing
      for (const args of [
        ['household', 'add', 'supply', '--title', 'Blank About CLI', '--cadence', '7d', '--about', '   ', '--json'],
        ['household', 'add', 'supply', '--title', 'Empty About CLI', '--cadence', '7d', '--about', '', '--json'],
        ['household', 'add', 'supply', '--title', 'Mixed Blank CLI', '--cadence', '7d', '--about', 'people/alice-example,   ', '--json'],
      ]) {
        const res = await cli(args);
        expect(res.code, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
        expect(JSON.parse(res.stdout).code).toBe('invalid_params');
      }

      await withEngine(async (engine) => {
        for (const about of [['   '], [''], ['.md'], ['people/alice-example', '   ']]) {
          const err = await handleToolCall(engine, 'household_add', {
            kind: 'supply',
            title: 'Blank About Op',
            cadence: '7d',
            about,
          }).then(() => null, (e: unknown) => e as { code?: string });
          expect(err, `expected invalid_params for household_add about=${JSON.stringify(about)}`).not.toBeNull();
          expect(err!.code).toBe('invalid_params');
        }
      });

      const remoteAdd = await remoteCall('household_add', {
        kind: 'supply',
        title: 'Blank About Remote',
        cadence: '7d',
        about: ['   '],
      });
      expect(remoteAdd.isError).toBe(true);
      expect(remoteAdd.json.code).toBe('invalid_params');

      expect(await snapshotState()).toEqual(before);
    }, 120_000);

    test('valid non-empty --about selector replaces only matching subject records', async () => {
      const before = await snapshotState();
      const beforeBySlug = new Map(before.pages.map((p) => [p.slug, p]));

      const res = await cli(['household', 'replace', '--about', 'people/alice-example.md', '--json']);
      expect(res.code, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout) as { checked: number; replaced: string[] };
      expect(out.checked).toBe(1);
      expect(out.replaced).toEqual([ALICE_SLUG]);

      const after = await snapshotState();
      const afterBySlug = new Map(after.pages.map((p) => [p.slug, p]));
      expect(afterBySlug.get(ALICE_SLUG)!.frontmatter.audience).toBe('adults');
      expect(afterBySlug.get(ALICE_SLUG)!.frontmatter.household_audience).toBe('adults');
      expect(afterBySlug.get(ALICE_SLUG)!.frontmatter.readable_by).toEqual([OWNER, 'group:household-adults']);

      // Unrelated records remain untouched.
      expect(afterBySlug.get(BOB_SLUG)).toEqual(beforeBySlug.get(BOB_SLUG));
      expect(afterBySlug.get(GENERAL_SLUG)).toEqual(beforeBySlug.get(GENERAL_SLUG));
    }, 120_000);

    test('omitted --about / omitted about still performs whole-source replacement as documented', async () => {
      const res = await cli(['household', 'replace', '--json']);
      expect(res.code, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout) as { checked: number; replaced: string[] };
      expect(out.checked).toBe(3);
      expect(out.replaced).toEqual([BOB_SLUG, GENERAL_SLUG]);

      const after = await snapshotState();
      for (const page of after.pages) {
        expect(Array.isArray(page.frontmatter.readable_by)).toBe(true);
      }

      // Idempotent second call via handleToolCall with omitted about
      await withEngine(async (engine) => {
        const again = await handleToolCall(engine, 'household_replace', {}) as { checked: number; replaced: string[] };
        expect(again.checked).toBe(3);
        expect(again.replaced).toEqual([]);
      });
    }, 120_000);
  });
}
