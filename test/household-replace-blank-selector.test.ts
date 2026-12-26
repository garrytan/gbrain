/**
 * Regression suite for garrytan/gbrain#11780 (GST-6859):
 * `household replace` (and sibling household selectors) must fail closed with typed
 * `invalid_params` and zero DB mutations when an explicitly supplied selector or
 * scoping flag normalizes empty/blank or malformed (e.g. `--about '   '`, `--about ""`,
 * `--role ""`, `--source ""`, `about: []`, `about: ["   "]`, `about: [".md"]`,
 * `about: ["people/alice-example", "../bad"]`), while omitted `--about` / omitted `about`
 * still performs whole-source replacement and valid non-empty subject selectors replace
 * only matching subjects.
 *
 * Runs end-to-end against both PGLite and PostgreSQL 16 (CLI subprocesses, trusted-local
 * `handleToolCall`, direct `replaceHouseholdRecords`, and remote HTTP `dispatchToolCall`).
 * Mutating tests run in isolated per-test brains so test isolation and `--randomize` hold.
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
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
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
  pages: Array<{ slug: string; type: string; knowledge_revision: string; frontmatter: Record<string, unknown> }>;
  versionCount: number;
  requestCount: number;
  atRiskCandidates: string | null;
}

interface SeededBrain {
  cli: (args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>;
  withEngine: <T>(fn: (engine: BrainEngine) => Promise<T>) => Promise<T>;
  snapshotState: () => Promise<DbSnapshot>;
  remoteCall: (op: string, params: Record<string, unknown>) => Promise<{ isError: boolean; text: string; json: Record<string, unknown> }>;
  cleanup: () => Promise<void>;
}

async function createSeededBrain(backend: TestBackend, pglite?: PGLiteEngine): Promise<SeededBrain> {
  const home = mkdtempSync(join(tmpdir(), `gbrain-household-replace-blank-${backend}-`));
  const priorHome = process.env.GBRAIN_HOME;
  // Hold GBRAIN_HOME at this brain's home until cleanup: a write the CLI child admits is queued in the brain's
  // shared queue, and this process may prepare it (host id comes from the process's current GBRAIN_HOME), so the
  // test process must never prepare it under another home.
  process.env.GBRAIN_HOME = home;
  let close: (() => Promise<void>) | undefined;
  let pg: BrainEngine | undefined;
  let ownerToken = '';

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
      const pages = await engine.executeRaw<{ slug: string; type: string; knowledge_revision: string; frontmatter: Record<string, unknown> }>(
        `SELECT slug, type, knowledge_revision, frontmatter FROM pages WHERE deleted_at IS NULL ORDER BY slug`,
      );
      const [versions] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_versions');
      const [requests] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests');
      const atRiskCandidates = await engine.getConfig(AT_RISK_CANDIDATES_KEY);
      return {
        pages: pages.map((r) => ({
          slug: r.slug,
          type: r.type,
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

  try {
    if (backend === 'postgres') {
      const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      close = isolated.close;
      pg = isolated.engine;
      const init = await cli(['init', '--url', isolated.databaseUrl, '--non-interactive', '--no-embedding']);
      expect(init.code, init.stderr).toBe(0);
    } else {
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
    const household = initial.pages.filter((p) => p.type === 'household');
    expect(household.map((p) => p.slug)).toEqual([ALICE_SLUG, BOB_SLUG, GENERAL_SLUG]);
    for (const page of household) {
      expect(page.frontmatter.readable_by).toBeUndefined();
    }
  } catch (err) {
    await close?.();
    rmSync(home, { recursive: true, force: true });
    if (priorHome === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = priorHome;
    throw err;
  }

  return {
    cli,
    withEngine,
    snapshotState,
    remoteCall,
    cleanup: async () => {
      await close?.();
      rmSync(home, { recursive: true, force: true });
      if (priorHome === undefined) delete process.env.GBRAIN_HOME;
      else process.env.GBRAIN_HOME = priorHome;
    },
  };
}

for (const backend of testBackends()) {
  describe(`household replace blank subject selector (${backend})`, () => {
    let pglite: PGLiteEngine | undefined;
    let readonlyBrain: SeededBrain;

    beforeAll(async () => {
      if (backend === 'pglite') pglite = new PGLiteEngine();
      readonlyBrain = await createSeededBrain(backend, pglite);
    }, 180_000);

    afterAll(async () => {
      await readonlyBrain?.cleanup();
    });

    test('CLI household replace rejects blank/whitespace --about, --role, and --source selectors with invalid_params and zero mutations', async () => {
      const before = await readonlyBrain.snapshotState();
      const blankCases: string[][] = [
        ['household', 'replace', '--about', '   ', '--json'],
        ['household', 'replace', '--about', '', '--json'],
        ['household', 'replace', '--about', ',', '--json'],
        ['household', 'replace', '--about', ' , ', '--json'],
        ['household', 'replace', '--about', '.md', '--json'],
        ['household', 'replace', '--about', '  .MD  ', '--json'],
        ['household', 'replace', '--about', 'people/alice-example,   ', '--json'],
        ['household', 'replace', '--about', '   ', '--role', 'child', '--json'],
        ['household', 'replace', '--role', '', '--json'],
        ['household', 'replace', '--role', '   ', '--json'],
        ['household', 'replace', '--about', 'people/alice-example', '--role', '', '--json'],
        ['household', 'replace', '--about', 'people/alice-example', '--role', '   ', '--json'],
        ['household', 'replace', '--source', '', '--json'],
        ['household', 'replace', '--source', '   ', '--json'],
      ];

      for (const args of blankCases) {
        const res = await readonlyBrain.cli(args);
        expect(res.code, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
        const body = JSON.parse(res.stdout);
        expect(body.code).toBe('invalid_params');
        expect(await readonlyBrain.snapshotState()).toEqual(before);
      }
    }, 120_000);

    test('household_replace op rejects blank, empty, and malformed selectors atomically with zero mutations and preserves remote=true unknown_tool refusal', async () => {
      const before = await readonlyBrain.snapshotState();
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
        { role: 'child' },
        { role: '' },
        { about: ['people/alice-example'], role: '' },
        { source_id: '' },
        { about: ['people/alice-example', '../bad'], role: 'child' },
        { about: ['people/alice-example', '.md.md'], role: 'child' },
        { about: ['people/alice-example', 'people/'], role: 'child' },
      ];

      await readonlyBrain.withEngine(async (engine) => {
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

      // gbrain call CLI surface also rejects blank/empty about, role, and source_id selectors with zero mutations.
      for (const payload of [
        '{"about":[]}',
        '{"about":["   "]}',
        '{"about":[".md"]}',
        '{"role":""}',
        '{"about":["people/alice-example"],"role":""}',
        '{"source_id":""}',
      ]) {
        const callRes = await readonlyBrain.cli(['call', 'household_replace', payload]);
        expect(callRes.code, `payload=${payload} stdout=${callRes.stdout} stderr=${callRes.stderr}`).toBe(2);
        expect(JSON.parse(callRes.stdout).code).toBe('invalid_params');
      }

      // Remote MCP callers stay refused as unknown_tool for both valid {} and blank payloads, mutating nothing.
      for (const params of [{}, { about: ['   '] }, { about: [] }]) {
        const remote = await readonlyBrain.remoteCall('household_replace', params);
        expect(remote.isError).toBe(true);
        expect(remote.json.code).toBe('unknown_tool');
      }

      expect(await readonlyBrain.snapshotState()).toEqual(before);
    }, 120_000);

    test('sibling household handlers reject blank or multi-slug selectors, preserve positive filters, and keep household_add about:[] semantics', async () => {
      const before = await readonlyBrain.snapshotState();

      // CLI household due with blank --about, .md-only --about, multi-slug --about, blank --handled-by, or blank --source
      for (const args of [
        ['household', 'due', '--about', '   ', '--json'],
        ['household', 'due', '--about', '', '--json'],
        ['household', 'due', '--about', '.md', '--json'],
        ['household', 'due', '--about', 'people/alice-example,people/bob-example', '--json'],
        ['household', 'due', '--handled-by', '   ', '--json'],
        ['household', 'due', '--handled-by', '', '--json'],
        ['household', 'due', '--source', '', '--json'],
      ]) {
        const res = await readonlyBrain.cli(args);
        expect(res.code, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
        expect(JSON.parse(res.stdout).code).toBe('invalid_params');
      }

      // Positive CLI household due --about (with and without .md) and --handled-by filters still work cleanly.
      const dueAlice = await readonlyBrain.cli(['household', 'due', '--about', 'people/alice-example', '--include', 'all', '--window', '366', '--json']);
      expect(dueAlice.code, dueAlice.stderr).toBe(0);
      expect((JSON.parse(dueAlice.stdout) as { items: Array<{ slug: string }> }).items.map((i) => i.slug)).toEqual([ALICE_SLUG]);

      const dueAliceMd = await readonlyBrain.cli(['household', 'due', '--about', 'people/alice-example.md', '--include', 'all', '--window', '366', '--json']);
      expect(dueAliceMd.code, dueAliceMd.stderr).toBe(0);
      expect((JSON.parse(dueAliceMd.stdout) as { items: Array<{ slug: string }> }).items.map((i) => i.slug)).toEqual([ALICE_SLUG]);

      const dueHandledBy = await readonlyBrain.cli(['household', 'due', '--handled-by', ADULT, '--include', 'all', '--window', '366', '--json']);
      expect(dueHandledBy.code, dueHandledBy.stderr).toBe(0);
      expect((JSON.parse(dueHandledBy.stdout) as { items: Array<{ slug: string }> }).items.map((i) => i.slug)).toEqual([BOB_SLUG]);

      // Op + remote MCP household_due with whitespace or .md-only about / handled_by
      await readonlyBrain.withEngine(async (engine) => {
        for (const params of [{ about: '   ' }, { about: '.md' }, { handled_by: '   ' }]) {
          const err = await handleToolCall(engine, 'household_due', params).then(
            () => null,
            (e: unknown) => e as { code?: string },
          );
          expect(err, `expected invalid_params for household_due ${JSON.stringify(params)}`).not.toBeNull();
          expect(err!.code).toBe('invalid_params');
        }
        // Omitted still returns all seeded records.
        const all = await handleToolCall(engine, 'household_due', { include: 'all', window_days: 366 }) as { items: unknown[] };
        expect(all.items.length).toBe(3);
      });

      for (const params of [{ about: '   ' }, { about: '.md' }, { handled_by: '   ' }]) {
        const remote = await readonlyBrain.remoteCall('household_due', params);
        expect(remote.isError).toBe(true);
        expect(remote.json.code).toBe('invalid_params');
      }
      const remoteAbsent = await readonlyBrain.remoteCall('household_due', { about: '', handled_by: '', include: 'all', window_days: 366 });
      expect(remoteAbsent.isError).toBe(false);

      // CLI household add / mark with blank --about, --about-role, --handled-by, or --source must fail closed and write nothing
      for (const args of [
        ['household', 'add', 'supply', '--title', 'Blank About CLI', '--cadence', '7d', '--about', '   ', '--json'],
        ['household', 'add', 'supply', '--title', 'Empty About CLI', '--cadence', '7d', '--about', '', '--json'],
        ['household', 'add', 'supply', '--title', 'Mixed Blank CLI', '--cadence', '7d', '--about', 'people/alice-example,   ', '--json'],
        ['household', 'add', 'supply', '--title', 'Blank Role CLI', '--cadence', '7d', '--about', 'people/alice-example', '--about-role', '', '--json'],
        ['household', 'add', 'supply', '--title', 'Blank Handler CLI', '--cadence', '7d', '--handled-by', '', '--json'],
        ['household', 'add', 'supply', '--title', 'Blank Source CLI', '--cadence', '7d', '--source', '', '--json'],
        ['household', 'mark', ALICE_SLUG, 'bought', '--source', '', '--json'],
      ]) {
        const res = await readonlyBrain.cli(args);
        expect(res.code, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
        expect(JSON.parse(res.stdout).code).toBe('invalid_params');
      }

      await readonlyBrain.withEngine(async (engine) => {
        for (const about of [['   '], [''], ['.md'], ['people/alice-example', '   '], ['people/alice-example', '../bad']]) {
          const err = await handleToolCall(engine, 'household_add', {
            kind: 'supply',
            title: 'Blank About Op',
            cadence: '7d',
            about,
          }).then(() => null, (e: unknown) => e as { code?: string });
          expect(err, `expected invalid_params for household_add about=${JSON.stringify(about)}`).not.toBeNull();
          expect(err!.code).toBe('invalid_params');
        }

        // household_add with about: [] fails when about_role is supplied
        const emptyWithRole = await handleToolCall(engine, 'household_add', {
          kind: 'supply',
          title: 'Empty About With Role',
          cadence: '7d',
          about: [],
          about_role: 'child',
        }).then(() => null, (e: unknown) => e as { code?: string });
        expect(emptyWithRole).not.toBeNull();
        expect(emptyWithRole!.code).toBe('invalid_params');
      });

      const remoteAdd = await readonlyBrain.remoteCall('household_add', {
        kind: 'supply',
        title: 'Blank About Remote',
        cadence: '7d',
        about: ['   '],
      });
      expect(remoteAdd.isError).toBe(true);
      expect(remoteAdd.json.code).toBe('invalid_params');

      expect(await readonlyBrain.snapshotState()).toEqual(before);

      // Mutating check runs in its own isolated brain so readonlyBrain remains untouched under --randomize.
      const fresh = await createSeededBrain(backend, pglite);
      try {
        await fresh.withEngine(async (engine) => {
          const added = await handleToolCall(engine, 'household_add', {
            kind: 'supply',
            title: 'Dish soap',
            cadence: '14d',
            about: [],
          }) as { slug: string };
          expect(added.slug).toBe('household/supplies/dish-soap');
        });
      } finally {
        await fresh.cleanup();
      }
    }, 180_000);

    test('valid non-empty --about selector replaces only matching subject records', async () => {
      const fresh = await createSeededBrain(backend, pglite);
      try {
        const before = await fresh.snapshotState();
        const beforeBySlug = new Map(before.pages.map((p) => [p.slug, p]));

        const res = await fresh.cli(['household', 'replace', '--about', 'people/alice-example.md', '--json']);
        expect(res.code, res.stderr).toBe(0);
        const out = JSON.parse(res.stdout) as { checked: number; replaced: string[] };
        expect(out.checked).toBe(1);
        expect(out.replaced).toEqual([ALICE_SLUG]);

        const after = await fresh.snapshotState();
        const afterBySlug = new Map(after.pages.map((p) => [p.slug, p]));
        expect(afterBySlug.get(ALICE_SLUG)!.frontmatter.audience).toBe('adults');
        expect(afterBySlug.get(ALICE_SLUG)!.frontmatter.household_audience).toBe('adults');
        expect(afterBySlug.get(ALICE_SLUG)!.frontmatter.readable_by).toEqual([OWNER, 'group:household-adults']);

        // Unrelated records remain untouched.
        expect(afterBySlug.get(BOB_SLUG)).toEqual(beforeBySlug.get(BOB_SLUG));
        expect(afterBySlug.get(GENERAL_SLUG)).toEqual(beforeBySlug.get(GENERAL_SLUG));
      } finally {
        await fresh.cleanup();
      }
    }, 180_000);

    test('omitted --about / omitted about still performs whole-source replacement as documented', async () => {
      const fresh = await createSeededBrain(backend, pglite);
      try {
        const res = await fresh.cli(['household', 'replace', '--json']);
        expect(res.code, res.stderr).toBe(0);
        const out = JSON.parse(res.stdout) as { checked: number; replaced: string[] };
        expect(out.checked).toBe(3);
        expect(out.replaced).toEqual([ALICE_SLUG, BOB_SLUG, GENERAL_SLUG]);

        const after = await fresh.snapshotState();
        for (const page of after.pages.filter((p) => p.type === 'household')) {
          expect(Array.isArray(page.frontmatter.readable_by)).toBe(true);
        }

        // Idempotent second call via handleToolCall with omitted about
        await fresh.withEngine(async (engine) => {
          const again = await handleToolCall(engine, 'household_replace', {}) as { checked: number; replaced: string[] };
          expect(again.checked).toBe(3);
          expect(again.replaced).toEqual([]);
        });
      } finally {
        await fresh.cleanup();
      }
    }, 180_000);
  });
}
