/**
 * `gbrain bootstrap harness`, `gbrain setup` and `gbrain doctor` beside an install record (harness.json) that exists
 * but cannot be read: each stops, names the file and the way on, and leaves the token list and every file as they were.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessReceiptPath, readHarnessReceiptState } from '../src/core/bootstrap/format.ts';
import * as harnessToken from '../src/core/bootstrap/harness-token.ts';
import { applyHarness, mintHarnessToken, parseHarnessArgs, removeHarness, type HarnessDeps } from '../src/core/bootstrap/harness.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { VERSION } from '../src/version.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SERVE = 'http://127.0.0.1:3131/mcp';
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const canLock = process.getuid?.() !== 0;

/** Every way a record can exist without being readable; the last one needs a user whose access the file mode limits. */
const DAMAGE: Array<{ name: string; needsUser?: boolean; damage: (path: string) => void }> = [
  { name: 'broken JSON', damage: (p) => writeFileSync(p, '{ not json') },
  { name: 'an empty file', damage: (p) => writeFileSync(p, '') },
  { name: 'no token entry', damage: (p) => writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), token: null })) },
  { name: 'a token entry without its state', damage: (p) => { const r = JSON.parse(readFileSync(p, 'utf8')); delete r.token.minted; writeFileSync(p, JSON.stringify(r)); } },
  { name: 'an empty target', damage: (p) => writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), targets: [null] })) },
  { name: 'a folder in its place', damage: (p) => { rmSync(p); mkdirSync(p); } },
  { name: 'a link to nothing', damage: (p) => { rmSync(p); symlinkSync(join(dirname(p), 'gone.json'), p); } },
  { name: 'no permission to read it', needsUser: true, damage: (p) => chmodSync(p, 0o000) },
];

for (const backend of testBackends()) {
  describe(`an install record that cannot be read (${backend})`, () => {
    let shared: string, config: { engine: 'pglite'; database_path: string } | { engine: 'postgres'; database_url: string }, dropBrain = async () => {};
    const roots: string[] = [];
    const withBrain = async <T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> => {
      const engine = await createEngine(config);
      await engine.connect(config);
      try { return await run(engine); } finally { await engine.disconnect(); }
    };
    const tokens = () => withBrain((engine) => engine.executeRaw<{ id: string; sources: string[] | string | null; active: boolean }>(
      `SELECT id::text AS id, permissions->'source_id' AS sources, revoked_at IS NULL AS active FROM access_tokens ORDER BY created_at, id`));
    const active = async () => (await tokens()).filter((t) => t.active).map((t) => t.sources);
    const operations = async (id: string) => (await withBrain((engine) => engine.executeRaw<{ operations: string[] }>(
      `SELECT permissions->'allowed_operations' AS operations FROM access_tokens WHERE id = $1::uuid`, [id])))[0]!.operations;
    /** What `gbrain auth rescope` writes: both the columns and their mirror. */
    const limit = (id: string, sources: string[], ops: string[]) => withBrain((engine) => engine.executeRaw(
      `UPDATE access_tokens SET source_grant = 'federated', source_id = $2, federated_read = $3::text[], allowed_operations = $4::text[],
         permissions = permissions || jsonb_build_object('source_id', to_jsonb($3::text[]), 'allowed_operations', to_jsonb($4::text[])) WHERE id = $1::uuid`,
      [id, sources[0], sources, ops]));

    beforeAll(async () => {
      shared = mkdtempSync(join(tmpdir(), 'gbrain-record-'));
      if (backend === 'postgres') {
        const fresh = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        config = { engine: 'postgres', database_url: fresh.databaseUrl };
        dropBrain = fresh.close;
      } else config = { engine: 'pglite', database_path: join(shared, 'brain.pglite') };
      await withBrain(async (engine) => {
        await engine.initSchema();
        for (const id of ['notes-a', 'notes-b']) {
          await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
        }
      });
    }, 180_000);
    afterEach(async () => { await withBrain(async (engine) => { await engine.executeRaw('DELETE FROM access_tokens'); await engine.executeRaw('DELETE FROM access_members'); }); });
    afterAll(async () => {
      await dropBrain();
      for (const root of roots) {
        const folder = join(root, 'home', '.gbrain', 'bootstrap');
        if (existsSync(folder)) chmodSync(folder, 0o700);
        rmSync(root, { recursive: true, force: true });
      }
      rmSync(shared, { recursive: true, force: true });
    });

    function machine() {
      const root = mkdtempSync(join(tmpdir(), 'gbrain-record-home-')), home = join(root, 'home'), log: string[] = [];
      roots.push(root);
      put(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
      const bin = join(root, 'bin', 'gbrain');
      put(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${join(import.meta.dir, '..', 'src', 'cli.ts')}' "$@"\n`);
      chmodSync(bin, 0o755);
      const env = { HOME: home, GBRAIN_HOME: home, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
      const known = new Set<string>(), claude = new Map<string, string>(), fail = { mint: 0, smoke: false };
      const deps = {
        gbrainHome: join(home, '.gbrain'), isTTY: false, gbrainBin: bin, userSettingsPath: join(home, '.claude', 'settings.json'), codexConfig: join(home, '.codex', 'config.toml'),
        opencodeConfig: join(home, 'opencode.jsonc'), detectClaude: () => false, detectCodex: () => true, detectOpencode: () => false,
        runner: async (argv: string[]) => {
          if (argv[2] === 'add') claude.set(argv[3]!, `Scope: User\nType: http\nURL: ${SERVE}\nHeaders:\n  ${argv.find((a) => a.startsWith('Authorization: '))}`);
          if (argv[2] === 'remove') claude.delete(argv[3]!);
          const entry = claude.get(argv[3]!);
          return argv[2] === 'get' && !entry ? { code: 1, stdout: '', stderr: 'No MCP server found' } : { code: 0, stdout: entry ?? '', stderr: '' };
        },
        fetchFn: (async () => new Response(JSON.stringify({ status: 'ok', version: VERSION, engine: config.engine }))) as unknown as typeof fetch,
        mint: async (o: Parameters<typeof mintHarnessToken>[0]) => { if (fail.mint > 0 && --fail.mint === 0) throw new Error('connection lost'); const minted = await mintHarnessToken(o); known.add(minted.token); return minted; },
        checkCarriedTokens: harnessToken.checkCarriedTokens,
        probeIdentity: async (_url: string, token: string) => (known.has(token) && !fail.smoke ? { ok: true, identity: 'example' } : { ok: false, reason: 'auth', message: 'HTTP 401' }),
        installSharedSkills: async () => ({ status: 'pending', reason: 'shared_skills_unsupported' }),
        log: (line: string) => log.push(line), logError: (line: string) => log.push(line),
      } as unknown as HarnessDeps;
      const harness = (fn: typeof applyHarness, ...args: string[]) => withEnv(env, async () => {
        log.length = 0;
        try { return await fn(parseHarnessArgs(['--yes', '--url', SERVE, ...(args.includes('--harness') ? [] : ['--harness', 'codex']), '--no-hooks', ...(args.includes('--skills') ? [] : ['--skills', 'memory-only']), ...args]), deps); } catch (e) { log.push((e as Error).message); return 1; }
      });
      const record = harnessReceiptPath(join(home, '.gbrain')), folder = dirname(record);
      /** Every file a run could change, except what any gbrain command keeps for itself (notices, usage counts, locks). */
      const files = () => {
        const folderMode = existsSync(folder) ? statSync(folder).mode : 0;
        if (folderMode) chmodSync(folder, 0o700);
        const out: Record<string, string> = {};
        for (const p of readdirSync(home, { recursive: true }) as string[]) {
          if (/^\.gbrain\/(notices|telemetry|update-check|audit|logs?)|\.lock|^\.bun(\/|$)/.test(p)) continue;
          let info; try { info = statSync(join(home, p)); } catch { out[p] = 'link to nothing'; continue; }
          if (!info.isFile()) { out[p] = 'folder'; continue; }
          if (canLock) chmodSync(join(home, p), 0o600);
          out[p] = readFileSync(join(home, p), 'latin1');
          chmodSync(join(home, p), info.mode & 0o777);
        }
        if (folderMode) chmodSync(folder, folderMode & 0o777);
        return out;
      };
      return { harness, deps, fail, known, settings: join(home, '.claude', 'settings.json'), record, files, log, env, bin, setup: (...args: string[]) => runCli(['setup', ...args, '--gbrain-bin', bin], { env }), text: () => log.join('\n') };
    }

    for (const { name, needsUser, damage } of DAMAGE) {
      test.skipIf(needsUser === true && !canLock)(`${name}: install and --remove stop, name the file and change nothing`, async () => {
        const m = machine();
        expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
        damage(m.record);
        const before = { tokens: await tokens(), files: m.files() };
        for (const args of [[], ['--token', `gbrain_${'a'.repeat(64)}`]]) {
          expect(await m.harness(applyHarness, ...args)).toBe(1);
          expect(m.text()).toContain(m.record);
          expect(m.text()).toContain('gbrain bootstrap harness --source <id>');
          expect({ tokens: await tokens(), files: m.files() }).toEqual(before);
        }
        expect(await m.harness(removeHarness)).toBe(1);
        expect(m.text()).toContain('gbrain bootstrap harness --source <id>');
        expect({ tokens: await tokens(), files: m.files() }).toEqual(before);
      }, 120_000);
    }

    test('naming the source writes a new record and a token for that source, and keeps the damaged file', async () => {
      const m = machine();
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      writeFileSync(m.record, '{ not json');
      expect(await m.harness(applyHarness, '--source', 'notes-b'), m.text()).toBe(0);
      expect(readHarnessReceiptState(dirname(dirname(m.record))).state).toBe('ok');
      expect((await tokens()).map((t) => t.sources)).toEqual([['notes-a'], ['notes-b']]);
      const kept = readdirSync(dirname(m.record)).filter((f) => f.startsWith('harness.json.broken-'));
      expect(kept.map((f) => readFileSync(join(dirname(m.record), f), 'utf8'))).toEqual(['{ not json']);
      expect(m.text()).toContain(`gbrain auth revoke --id ${(await tokens())[0]!.id}`);
    }, 120_000);

    test('after a damaged record the new token keeps the allowed operations of the token in the settings of the app, or says they are not carried over', async () => {
      const m = machine();
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      await limit((await tokens())[0]!.id, ['notes-a'], ['get_page']);
      writeFileSync(m.record, '');
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      expect(await operations((await tokens())[1]!.id)).toEqual(['get_page']);
      expect(m.text()).toContain('kept the other limits of the earlier token');
      writeFileSync(m.record, '');
      writeFileSync(m.deps.codexConfig!, '');
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      expect(m.text()).toContain('allowed operations, are not carried over');
      expect(m.text()).toContain(`gbrain auth rescope --id ${(await tokens())[2]!.id} --operations <op1,op2,...>`);
      expect(m.text()).toContain('gbrain auth revoke --id <id>');
    }, 120_000);

    test.skipIf(!canLock)('a folder gbrain cannot open stops the install, also with a source named, and says to restore access', async () => {
      const m = machine();
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      const before = { tokens: await tokens(), files: m.files() };
      chmodSync(dirname(m.record), 0o000);
      for (const args of [[], ['--source', 'notes-a']]) {
        expect(await m.harness(applyHarness, ...args)).toBe(1);
        expect(m.text()).toContain(`Give your user access to ${dirname(m.record)}`);
      }
      chmodSync(dirname(m.record), 0o700);
      expect({ tokens: await tokens(), files: m.files() }).toEqual(before);
    }, 120_000);

    for (const { name, first, sources } of [{ name: 'a named source', first: ['--source', 'notes-a'], sources: ['notes-a'] }, { name: 'no source named', first: [], sources: ['default', 'notes-a', 'notes-b'] }]) {
      for (const step of ['token', 'check'] as const) {
        test(`${name}: a re-run whose ${step} step fails can be repeated`, async () => {
          const m = machine();
          expect(await m.harness(applyHarness, ...first), m.text()).toBe(0);
          const [earlier] = await tokens();
          expect(earlier!.sources).toEqual(sources);
          await limit(earlier!.id, sources, ['get_page']);
          if (step === 'token') m.fail.mint = 1; else m.fail.smoke = true;
          expect(await m.harness(applyHarness)).toBe(1);
          if (step === 'token') expect(JSON.parse(readFileSync(m.record, 'utf8')).token.id).toBe(earlier!.id);
          m.fail.smoke = false;
          expect(await m.harness(applyHarness), m.text()).toBe(0);
          expect(await active()).toEqual([sources]);
          expect(await operations((await tokens()).find((t) => t.active)!.id)).toEqual(['get_page']);
        }, 120_000);
      }
    }

    test('a re-run for two apps whose second token step fails can be repeated', async () => {
      const m = machine();
      m.deps.detectOpencode = () => true;
      expect(await m.harness(applyHarness, '--harness', 'all', '--source', 'notes-a'), m.text()).toBe(0);
      const second = JSON.parse(readFileSync(m.record, 'utf8')).harness_tokens.opencode.id;
      await limit(second, ['notes-b'], ['get_page']);
      m.fail.mint = 2;
      expect(await m.harness(applyHarness, '--harness', 'all')).toBe(1);
      expect(await m.harness(applyHarness, '--harness', 'all'), m.text()).toBe(0);
      expect(await active()).toEqual([['notes-a'], ['notes-b']]);
    }, 120_000);

    test('a first install whose token step fails can run again, and keeps a source it named', async () => {
      for (const { args, sources } of [{ args: [], sources: ['default', 'notes-a', 'notes-b'] }, { args: ['--source', 'notes-a'], sources: ['notes-a'] }]) {
        const m = machine();
        m.fail.mint = 1;
        expect(await m.harness(applyHarness, ...args)).toBe(1);
        expect(await m.harness(applyHarness), m.text()).toBe(0);
        expect((await tokens()).at(-1)!.sources).toEqual(sources);
      }
    }, 120_000);

    const UNKNOWN: Array<{ name: string; lose: (record: string, id: string) => Promise<unknown> | void }> = [
      { name: 'a record without its current token', lose: (p, id) => { const { source_named: _, ...r } = JSON.parse(readFileSync(p, 'utf8')); writeFileSync(p, JSON.stringify({ ...r, harness_tokens: {}, token: { name: r.token.name, minted: true, previous_ids: [id] } })); } },
      { name: 'a record without any token', lose: (p) => { const { source_named: _, ...r } = JSON.parse(readFileSync(p, 'utf8')); writeFileSync(p, JSON.stringify({ ...r, harness_tokens: {}, token: { name: r.token.name, minted: true } })); } },
      { name: 'a record of a token the user passed', lose: (p) => { const r = JSON.parse(readFileSync(p, 'utf8')); writeFileSync(p, JSON.stringify({ ...r, harness_tokens: { codex: { name: r.token.name, minted: false } }, token: { name: r.token.name, minted: false } })); } },
      { name: 'a token the brain no longer has', lose: (_p, id) => withBrain((engine) => engine.executeRaw('DELETE FROM access_tokens WHERE id = $1::uuid', [id])) },
    ];
    for (const { name, lose } of UNKNOWN) {
      test(`${name}: a re-run stops and changes nothing until the source is named`, async () => {
        const m = machine();
        expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
        await lose(m.record, (await tokens())[0]!.id);
        const before = { tokens: await tokens(), files: m.files() };
        expect(await m.harness(applyHarness)).toBe(1);
        expect(m.text()).toContain('gbrain bootstrap harness --source <id>');
        expect(m.text()).toContain('gbrain auth revoke --id <id>');
        expect({ tokens: await tokens(), files: m.files() }).toEqual(before);
        expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
        expect((await tokens()).at(-1)!.sources).toEqual(['notes-a']);
      }, 120_000);
    }

    test('a re-run keeps the named source for the Claude Code hooks too', async () => {
      const m = machine();
      m.deps.detectClaude = () => true;
      const args = ['--harness', 'claude-code'];
      const run = (...more: string[]) => withEnv(m.env, () => applyHarness(parseHarnessArgs(['--yes', '--url', SERVE, '--skills', 'memory-only', ...args, ...more]), m.deps));
      expect(await run('--source', 'notes-a'), m.text()).toBe(0);
      expect(await run(), m.text()).toBe(0);
      expect(await active()).toEqual([['notes-a']]);
      const sources = [...readFileSync(m.settings, 'utf8').matchAll(/GBRAIN_SOURCE=([\w-]+)/g)].map((x) => x[1]);
      expect(new Set(sources)).toEqual(new Set(['notes-a']));
    }, 120_000);

    test('a re-run that names another source and fails leaves the install on the earlier one', async () => {
      const m = machine();
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      m.fail.mint = 1;
      expect(await m.harness(applyHarness, '--source', 'notes-b')).toBe(1);
      expect(await m.harness(applyHarness), m.text()).toBe(0);
      expect(await active()).toEqual([['notes-a']]);
      expect(JSON.parse(readFileSync(m.record, 'utf8')).source_id).toBe('notes-a');
    }, 120_000);

    test('when a running server blocks the token step, the steps keep the sources of the current token', async () => {
      const m = machine();
      expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
      m.deps.pgliteLiveServe = () => true;
      m.deps.resolveHookSource = async () => { throw new Error('already open through `gbrain serve`'); };
      expect(await m.harness(applyHarness)).toBe(1);
      expect(m.text()).toContain(`gbrain auth rescope --id ${(await tokens())[0]!.id} (shows what the current token may do)`);
      expect(m.text()).toContain('--sources <the sources the current token reads>');
      expect(m.text()).toContain('gbrain auth rescope --id <the id gbrain auth list shows for the new token> --operations');
    }, 120_000);

    test('a re-run leaves a token without a source list without one', async () => {
      const m = machine();
      expect(await m.harness(applyHarness), m.text()).toBe(0);
      const [earlier] = await tokens();
      expect((await runCli(['auth', 'rescope', '--id', earlier!.id, '--reset-default', 'sources'], { env: m.env })).exitCode).toBe(0);
      expect(await active()).toEqual([null]);
      expect(await m.harness(applyHarness), m.text()).toBe(0);
      expect(await active()).toEqual([null]);
    }, 120_000);

    describe('a re-run and the settings of the token it replaces', () => {
      const rows = () => withBrain((engine) => engine.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens ORDER BY created_at, id'));
      const cli = async (m: ReturnType<typeof machine>, ...args: string[]) => {
        const run = await runCli(args, { env: m.env });
        expect(run.exitCode, `${args.join(' ')}\n${run.stdout}\n${run.stderr}`).toBe(0);
      };
      /** What the token may do: every column that is not about the one row or a right that starts empty. */
      const settings = async (row: Record<string, unknown>) => {
        const { TOKEN_COLUMN_ROLES } = await import('../src/core/token-mint.ts');
        const kept = Object.keys(TOKEN_COLUMN_ROLES).filter((column) => TOKEN_COLUMN_ROLES[column] === 'limit' && column !== 'read_shared_revision');
        return { ...Object.fromEntries(kept.map((column) => [column, row[column]])), readShared: row.read_shared_revision != null && row.read_shared_revision === row.grant_revision };
      };
      const SETTINGS: Array<{ name: string; set: (id: string) => string[]; says: string }> = [
        { name: 'scopes', set: (id) => ['auth', 'rescope', '--id', id, '--scopes', 'read'], says: 'read-only' },
        { name: 'trust floor', set: (id) => ['auth', 'set-min-trust', id, 'unknown'], says: 'trust floor: unknown' },
        { name: 'member', set: (id) => ['auth', 'rescope', '--id', id, '--member', 'alice-example'], says: 'member: alice-example' },
        { name: 'may act for', set: (id) => ['auth', 'rescope', '--id', id, '--may-act-for', 'member:alice-example'], says: 'may act for: member:alice-example' },
        { name: 'sources', set: (id) => ['auth', 'rescope', '--id', id, '--sources', 'notes-b'], says: 'sources: notes-b' },
        { name: 'operations', set: (id) => ['auth', 'rescope', '--id', id, '--operations', 'get_page,search'], says: 'operations: 2' },
        { name: 'takes holders', set: (id) => ['auth', 'rescope', '--id', id, '--takes-holders', 'none'], says: 'takes marked: none' },
        { name: 'shared sources', set: (id) => ['auth', 'rescope', '--id', id, '--read-shared', 'on'], says: 'plus every shared source' },
      ];
      /** Only a token without a member can have these. */
      const nameCallers = (id: string) => withBrain((engine) => engine.executeRaw(
        `UPDATE access_tokens SET attest_actor = 'qm', attest_ops = ARRAY['memory_recall'], attest_sources = ARRAY['notes-b'], attest_read = 'scope' WHERE id = $1::uuid`, [id]));
      const install = async (chosen: typeof SETTINGS) => {
        const m = machine();
        await withBrain((engine) => engine.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice Example') ON CONFLICT (id) DO UPDATE SET disabled_at = NULL, tombstoned_at = NULL`));
        expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
        const id = String((await rows())[0]!.id);
        for (const { set } of chosen) await cli(m, ...set(id));
        return { m, id };
      };

      for (const chosen of [...SETTINGS.map((one) => [one]), SETTINGS]) {
        test(`${chosen.length === 1 ? chosen[0]!.name : 'all together'}: kept, and named in the result`, async () => {
          const { m } = await install(chosen);
          expect(await m.harness(applyHarness), m.text()).toBe(0);
          const [earlier, fresh] = await rows();
          expect(await settings(fresh!)).toEqual(await settings(earlier!));
          const line = m.log.find((entry) => entry.startsWith('token bootstrap-harness: can') || entry.startsWith('token bootstrap-harness: read-only'));
          for (const { says } of chosen) expect(line).toContain(says);
        }, 180_000);
      }

      test('named callers: kept, and named in the result', async () => {
        const { m, id } = await install([]);
        await nameCallers(id);
        expect(await m.harness(applyHarness), m.text()).toBe(0);
        const [earlier, fresh] = await rows();
        expect(await settings(fresh!)).toEqual(await settings(earlier!));
        expect(m.text()).toContain('names callers for: qm');
      }, 180_000);

      test('a source named in the run replaces the sources and nothing else', async () => {
        const { m } = await install(SETTINGS);
        expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
        const [earlier, fresh] = await rows();
        const { source_id, federated_read, source_grant, permissions, readShared, ...others } = await settings(fresh!) as Record<string, unknown>;
        expect({ source_id, federated_read, source_grant, readShared }).toEqual({ source_id: 'notes-a', federated_read: ['notes-a'], source_grant: 'federated', readShared: false });
        expect(await settings(earlier!)).toMatchObject(others);
        expect(permissions).toEqual({ ...(earlier!.permissions as object), source_id: ['notes-a'] });
      }, 180_000);

      test('a token without limits is replaced by one without limits', async () => {
        const m = machine();
        expect(await m.harness(applyHarness), m.text()).toBe(0);
        expect(await m.harness(applyHarness), m.text()).toBe(0);
        const [earlier, fresh] = await rows();
        expect(await settings(fresh!)).toEqual(await settings(earlier!));
        expect(fresh).toMatchObject({ scopes: ['read', 'write'], min_trust: null, member_id: null, may_act_for: null });
        expect(m.text()).toContain('trust floor: none; member: none');
      }, 180_000);

      test('a revoked token is replaced with the same settings', async () => {
        const { m, id } = await install(SETTINGS);
        await cli(m, 'auth', 'revoke', '--id', id);
        expect(await m.harness(applyHarness), m.text()).toBe(0);
        const [earlier, fresh] = await rows();
        expect(await settings(fresh!)).toEqual(await settings(earlier!));
      }, 180_000);

      for (const { name, damage } of [
        { name: 'a damaged record', damage: (p: string) => writeFileSync(p, '') },
        { name: 'a record without any token', damage: (p: string) => { const r = JSON.parse(readFileSync(p, 'utf8')); delete r.token.id; writeFileSync(p, JSON.stringify({ ...r, harness_tokens: {} })); } },
      ]) {
        test(`${name}: a run with a source named that stops at the token step can be repeated, with the same settings`, async () => {
          const { m } = await install(SETTINGS);
          damage(m.record);
          m.fail.mint = 1;
          expect(await m.harness(applyHarness, '--source', 'notes-a')).toBe(1);
          expect(await rows()).toHaveLength(1);
          if (name === 'a damaged record') {
            const before = m.files();
            expect(await m.harness(applyHarness)).toBe(1);
            expect(m.text()).toContain('gbrain bootstrap harness --source <id>');
            expect(m.files()).toEqual(before);
          }
          expect(await m.harness(applyHarness, '--source', 'notes-a'), m.text()).toBe(0);
          const [earlier, fresh] = await rows();
          const { scopes, allowed_operations, takes_holders, min_trust, member_id, may_act_for } = await settings(fresh!) as Record<string, unknown>;
          expect(await settings(earlier!)).toMatchObject({ scopes, allowed_operations, takes_holders, min_trust, member_id, may_act_for });
        }, 180_000);
      }

      test('a switch to followed skills that stops at the token step can be repeated, and the token can then follow them', async () => {
        const { m } = await install([]);
        m.fail.mint = 1;
        expect(await m.harness(applyHarness, '--skills', 'follow')).toBe(1);
        expect(JSON.parse(readFileSync(m.record, 'utf8')).skills_policy).toBe('memory-only');
        await m.harness(applyHarness, '--skills', 'follow');
        const fresh = (await rows())[1]!;
        expect(fresh.scopes).toContain('skills_member_self');
        expect(fresh.allowed_operations).toContain('join_brain');
        expect(JSON.parse(readFileSync(m.record, 'utf8')).skills_policy).toBe('follow');
      }, 180_000);

      const BOTH = ['--harness', 'all'];
      const twoApps = async () => {
        const m = machine();
        m.deps.detectOpencode = () => true;
        expect(await m.harness(applyHarness, '--source', 'notes-a', ...BOTH), m.text()).toBe(0);
        const second = JSON.parse(readFileSync(m.record, 'utf8')).harness_tokens.opencode.id as string;
        await cli(m, 'auth', 'rescope', '--id', second, '--scopes', 'read', '--operations', 'get_page,search');
        return { m, second };
      };
      const secondApp = async (m: ReturnType<typeof machine>) => {
        const id = JSON.parse(readFileSync(m.record, 'utf8')).harness_tokens.opencode.id;
        return (await rows()).find((row) => row.id === id)!;
      };

      test('two apps, a damaged record and a failed second token step: each app keeps its own settings', async () => {
        const { m, second } = await twoApps();
        writeFileSync(m.record, '');
        m.fail.mint = 2;
        expect(await m.harness(applyHarness, '--source', 'notes-a', ...BOTH)).toBe(1);
        expect(await m.harness(applyHarness, ...BOTH)).toBe(1);
        expect(m.text()).toContain('gbrain bootstrap harness --source <id>');
        expect(await m.harness(applyHarness, '--source', 'notes-a', ...BOTH), m.text()).toBe(0);
        const fresh = await secondApp(m);
        expect(fresh.id).not.toBe(second);
        expect(await settings(fresh)).toEqual(await settings((await rows()).find((row) => row.id === second)!));
      }, 180_000);

      test('an app the record has no entry for keeps the settings of the token it holds', async () => {
        const { m, second } = await twoApps();
        const record = JSON.parse(readFileSync(m.record, 'utf8'));
        delete record.harness_tokens.opencode;
        writeFileSync(m.record, JSON.stringify(record));
        expect(await m.harness(applyHarness, ...BOTH), m.text()).toBe(0);
        expect(await settings(await secondApp(m))).toEqual(await settings((await rows()).find((row) => row.id === second)!));
      }, 180_000);

      for (const damaged of [false, true]) {
        test(`a running server and a source named, ${damaged ? 'damaged' : 'readable'} record: the run stops and changes nothing`, async () => {
          const { m, id } = await install([]);
          if (damaged) writeFileSync(m.record, '');
          const before = { tokens: await rows(), files: m.files() };
          m.deps.pgliteLiveServe = () => true;
          m.deps.resolveHookSource = async () => { throw new Error('already open through `gbrain serve`'); };
          expect(await m.harness(applyHarness, '--source', 'notes-b')).toBe(1);
          expect({ tokens: await rows(), files: m.files() }).toEqual(before);
          expect(m.text()).toContain(damaged ? 'gbrain auth rescope --id <its id> (shows what it may do)' : `gbrain auth rescope --id ${id} (shows what the current token may do)`);
          expect(m.text()).toContain('--sources notes-b');
          expect(m.text()).toContain('give the new token every other limit');
        }, 120_000);
      }

      test('gbrain auth rescope without a change shows every limit of a token', async () => {
        const { m, id } = await install(SETTINGS);
        const shown = await runCli(['auth', 'rescope', '--id', id], { env: m.env });
        for (const { says } of SETTINGS) expect(shown.stdout).toContain(says);
      }, 120_000);

      test('a server with a smaller tool list: the result still names the settings', async () => {
        const { m } = await install([]);
        m.deps.probeIdentity = async (_url, token) => (m.known.has(token) ? { ok: false, reason: 'tool_error', message: 'unknown tool' } : { ok: false, reason: 'auth', message: 'HTTP 401' });
        expect(await m.harness(applyHarness), m.text()).toBe(0);
        expect(m.text()).toContain('trust floor: none; member: none');
      }, 120_000);

      test('a revoked token with a removed member: the run stops, and a token the user makes and passes works', async () => {
        const { m, id } = await install(SETTINGS.filter(({ name: one }) => one === 'member'));
        await cli(m, 'auth', 'revoke', '--id', id);
        await member(`UPDATE access_members SET disabled_at = now(), tombstoned_at = now() WHERE id = 'alice-example'`);
        expect(await m.harness(applyHarness)).toBe(1);
        expect(m.text()).toContain('make a token with gbrain auth create <name>');
        expect(await rows()).toHaveLength(1);
        const made = await runCli(['auth', 'create', 'example', '--scopes', 'read'], { env: m.env });
        const token = made.stdout.match(/gbrain_[\w-]+/)![0];
        m.known.add(token);
        expect(await m.harness(applyHarness, '--token', token), m.text()).toBe(0);
      }, 180_000);

      const member = (sql: string) => withBrain((engine) => engine.executeRaw(sql));
      const UNREADABLE: Array<{ name: string; damage: (id: string) => Promise<unknown>; repair: (id: string) => string[] }> = [
        { name: 'a disabled member', damage: () => member(`UPDATE access_members SET disabled_at = now() WHERE id = 'alice-example'`), repair: () => ['access', 'member', 'enable', 'alice-example'] },
        { name: 'a removed member', damage: () => member(`UPDATE access_members SET disabled_at = now(), tombstoned_at = now() WHERE id = 'alice-example'`), repair: (id) => ['auth', 'rescope', '--id', id, '--member', 'bob-example'] },
        { name: 'a missing member', damage: (id) => member(`UPDATE access_tokens SET member_id = 'carol-example' WHERE id = '${id}'`), repair: (id) => ['auth', 'rescope', '--id', id, '--member', 'bob-example'] },
        { name: 'damaged settings', damage: (id) => member(`UPDATE access_tokens SET permissions = '[1]'::jsonb WHERE id = '${id}'`), repair: (id) => ['auth', 'rescope', '--id', id, '--adopt-columns'] },
        { name: 'damaged settings of an older gbrain', damage: (id) => member(`UPDATE access_tokens SET permissions = '[1]'::jsonb, source_grant = NULL, source_id = NULL, federated_read = NULL, allowed_operations = NULL, takes_holders = NULL WHERE id = '${id}'`), repair: (id) => ['auth', 'rescope', '--id', id, '--sources', 'notes-a', '--takes-holders', 'world', '--operations', 'get_page,search'] },
        { name: 'a token that can neither read nor write', damage: (id) => member(`UPDATE access_tokens SET scopes = '{}' WHERE id = '${id}'`), repair: (id) => ['auth', 'rescope', '--id', id, '--scopes', 'read'] },
        { name: 'settings that disagree', damage: (id) => member(`UPDATE access_tokens SET permissions = permissions - 'allowed_operations' WHERE id = '${id}'`), repair: (id) => ['auth', 'rescope', '--id', id, '--adopt-columns'] },
      ];
      for (const { name, damage, repair } of UNREADABLE) {
        test(`${name}: the run stops and changes nothing; the command it names settles it`, async () => {
          const { m, id } = await install(SETTINGS.filter(({ name: one }) => one === 'member' || one === 'scopes'));
          await member(`INSERT INTO access_members (id, display_name) VALUES ('bob-example', 'Bob Example') ON CONFLICT (id) DO NOTHING`);
          await damage(id);
          const before = { tokens: await rows(), files: m.files() };
          for (const args of [[], ['--source', 'notes-a'], ['--skills', 'follow']]) {
            expect(await m.harness(applyHarness, ...args)).toBe(1);
            expect(m.text()).toContain('The install and its credentials were not changed.');
            expect(m.text()).toContain(repair(id).slice(0, repair(id)[0] === 'auth' ? 4 : 3).join(' '));
            expect({ tokens: await rows(), files: m.files() }).toEqual(before);
          }
          await cli(m, ...repair(id));
          expect(await m.harness(applyHarness), m.text()).toBe(0);
          const [earlier, fresh] = await rows();
          expect(await settings(fresh!)).toEqual(await settings(earlier!));
        }, 180_000);
      }

      test('every column of the token table says what a replacement token does with it', async () => {
        const { TOKEN_COLUMN_ROLES } = await import('../src/core/token-mint.ts');
        const columns = await withBrain((engine) => engine.executeRaw<{ name: string }>(
          `SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'access_tokens' AND table_schema = current_schema() ORDER BY 1`));
        expect(columns.map(({ name }) => name)).toEqual(Object.keys(TOKEN_COLUMN_ROLES).sort());
        // A limit this file never sets would pass the comparisons above empty on both sides.
        const { id } = await install(SETTINGS);
        await nameCallers(id);
        const [row] = await rows();
        expect(Object.keys(TOKEN_COLUMN_ROLES).filter((column) => TOKEN_COLUMN_ROLES[column] === 'limit' && row![column] == null)).toEqual([]);
      }, 180_000);
    });

    test('a missing record is still a first install, and a readable one still allows a re-run', async () => {
      const m = machine();
      expect(await m.harness(applyHarness), m.text()).toBe(0);
      expect(await m.harness(applyHarness), m.text()).toBe(0);
      expect((await tokens()).map((t) => t.active)).toEqual([false, true]);
    }, 120_000);

    test('a record from a newer gbrain stops the install before anything changes, also with a source named', async () => {
      const m = machine();
      put(m.record, JSON.stringify({ harness_receipt_version: 2 }));
      const before = { tokens: await tokens(), files: m.files() };
      for (const args of [[], ['--source', 'notes-a']]) {
        expect(await m.harness(applyHarness, ...args)).toBe(1);
        expect(m.text()).toContain('Upgrade gbrain');
        expect({ tokens: await tokens(), files: m.files() }).toEqual(before);
      }
    }, 60_000);

    for (const harness of ['codex', 'claude-code']) {
      test(`gbrain setup ${harness} stops beside a damaged record and changes nothing; it works once the record is gone`, async () => {
        const m = machine();
        put(m.record, '{ not json');
        const before = { tokens: await tokens(), files: m.files() };
        for (const args of [['--dry-run'], [], ['--source', 'notes-a']]) {
          const r = await m.setup(harness, ...args);
          expect(r.exitCode, r.stdout).toBe(1);
          expect(r.stdout + r.stderr).toContain(m.record);
          expect(r.stdout + r.stderr).toContain('gbrain bootstrap harness --source <id>');
          expect({ tokens: await tokens(), files: m.files() }).toEqual(before);
        }
        renameSync(m.record, `${m.record}.aside`);
        const works = await m.setup(harness, '--dry-run');
        expect(works.exitCode, works.stderr).toBe(0);
      }, 180_000);
    }

    test('gbrain doctor names the damaged record and the way on', async () => {
      const m = machine();
      put(m.record, '{ not json');
      const r = await runCli(['doctor', '--json', '--fast'], { env: m.env });
      const check = JSON.parse(r.stdout).checks.find((c: { name: string }) => c.name === 'bootstrap_harness_health');
      expect(check.status).toBe('warn');
      expect(check.message).toContain(m.record);
      expect(check.message).toContain('gbrain bootstrap harness --source <id>');
    }, 120_000);
  });
}
