/**
 * `gbrain bootstrap harness --harness <app>` connects that app and leaves the apps connected before it as they were:
 * their MCP entry, hooks, token and entries on the install record. `--harness all` and `--remove` still cover every app.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessReceiptPath, type HarnessReceipt } from '../src/core/bootstrap/format.ts';
import { applyHarness, mintHarnessToken, parseHarnessArgs, removeHarness, statusHarness, type HarnessDeps } from '../src/core/bootstrap/harness.ts';
import { ambientBlockPresent } from '../src/core/bootstrap/instructions-block.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { VERSION } from '../src/version.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type App = 'claude-code' | 'codex' | 'opencode';
const APPS: App[] = ['claude-code', 'codex', 'opencode'];
const SERVE = 'http://127.0.0.1:3131/mcp', OTHER_SERVE = 'http://127.0.0.1:4000/mcp';
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

for (const backend of testBackends()) {
  describe(`a harness run for one app (${backend})`, () => {
    let shared: string, config: { engine: 'pglite'; database_path: string } | { engine: 'postgres'; database_url: string }, dropBrain = async () => {};
    const roots: string[] = [];
    const withBrain = async <T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> => {
      const engine = await createEngine(config);
      await engine.connect(config);
      try { return await run(engine); } finally { await engine.disconnect(); }
    };
    const activeTokens = async () => (await withBrain((engine) => engine.executeRaw<{ id: string }>(
      'SELECT id::text AS id FROM access_tokens WHERE revoked_at IS NULL ORDER BY created_at, id'))).map((row) => row.id);

    beforeAll(async () => {
      shared = mkdtempSync(join(tmpdir(), 'gbrain-other-app-'));
      if (backend === 'postgres') {
        const fresh = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        config = { engine: 'postgres', database_url: fresh.databaseUrl };
        dropBrain = fresh.close;
      } else config = { engine: 'pglite', database_path: join(shared, 'brain.pglite') };
      await withBrain(async (engine) => {
        await engine.initSchema();
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('notes', 'notes', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      });
    }, 180_000);
    afterEach(async () => { await withBrain((engine) => engine.executeRaw('DELETE FROM access_tokens')); });
    afterAll(async () => { await dropBrain(); for (const root of [...roots, shared]) rmSync(root, { recursive: true, force: true }); });

    function machine() {
      const root = mkdtempSync(join(tmpdir(), 'gbrain-other-app-home-')), home = join(root, 'home'), log: string[] = [];
      roots.push(root);
      put(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
      const env = { HOME: home, GBRAIN_HOME: home, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
      const claude = new Map<string, string>(), known = new Set<string>(), fail = { smoke: false }, here = new Set<App>(APPS);
      const paths = { settings: join(home, '.claude', 'settings.json'), codex: join(home, '.codex', 'config.toml'), codexHooks: join(home, '.codex', 'hooks.json'), opencode: join(home, 'opencode.jsonc') };
      const deps = {
        gbrainHome: join(home, '.gbrain'), isTTY: false, gbrainBin: '/opt/example/gbrain', userSettingsPath: paths.settings, codexConfig: paths.codex, opencodeConfig: paths.opencode,
        detectClaude: () => here.has('claude-code'), detectCodex: () => here.has('codex'), detectOpencode: () => here.has('opencode'),
        runner: async (argv: string[]) => {
          if (argv[2] === 'add') claude.set(argv[3]!, `Scope: User\nType: http\nURL: ${argv.find((a) => /^https?:/.test(a))}\nHeaders:\n  ${argv.find((a) => a.startsWith('Authorization: '))}`);
          const entry = claude.get(argv[3]!);
          if (argv[2] === 'remove') claude.delete(argv[3]!);
          return argv[2] === 'get' && !entry ? { code: 1, stdout: '', stderr: 'No MCP server found' } : { code: 0, stdout: entry ?? '', stderr: '' };
        },
        fetchFn: (async () => new Response(JSON.stringify({ status: 'ok', version: VERSION, engine: config.engine }))) as unknown as typeof fetch,
        mint: async (o: Parameters<typeof mintHarnessToken>[0]) => { const minted = await mintHarnessToken(o); known.add(minted.token); return minted; },
        probeIdentity: async (_url: string, token: string) => (known.has(token) && !fail.smoke ? { ok: true, identity: 'example' } : { ok: false, reason: 'auth', message: 'HTTP 401' }),
        installSharedSkills: async (_credentials: unknown, o: { remove?: boolean }) => ({ status: o.remove ? 'left' : 'restart_required' }),
        log: (line: string) => log.push(line), logError: (line: string) => log.push(line),
      } as unknown as HarnessDeps;
      const call = (fn: typeof applyHarness, args: string[]) => withEnv(env, async () => {
        log.length = 0;
        try { return await fn(parseHarnessArgs(args), deps); } catch (e) { log.push((e as Error).message); return 1; }
      });
      const run = (app: App | 'all', ...args: string[]) => call(applyHarness, ['--yes', '--harness', app, ...(args.includes('--url') ? [] : ['--url', SERVE]), ...args]);
      const record = (): HarnessReceipt => JSON.parse(readFileSync(harnessReceiptPath(join(home, '.gbrain')), 'utf8'));
      const tokenOf = (app: App) => record().harness_tokens?.[app]?.id;
      /** Everything a run could change for one app: its settings, its token and its entries on the record. */
      const app = (host: App) => {
        const r = record();
        return {
          settings: host === 'claude-code' ? [Object.fromEntries(claude), read(paths.settings)] : host === 'codex' ? [read(paths.codex), read(paths.codexHooks)] : [read(paths.opencode)],
          targets: r.targets.filter((t) => t.host === host), token: r.harness_tokens?.[host], skills: r.shared_skills?.filter((s) => s.host === host),
        };
      };
      return { run, remove: () => call(removeHarness, ['--remove', '--yes']), status: () => call(statusHarness, ['--status']), record, tokenOf, app, claude, paths, fail, here, home, deps, text: () => log.join('\n') };
    }

    for (const first of APPS) {
      for (const second of APPS.filter((app) => app !== first)) {
        test(`${first}, then ${second}: both stay connected`, async () => {
          const m = machine();
          expect(await m.run(first), m.text()).toBe(0);
          const before = m.app(first);
          expect(before.targets.map((t) => t.state)).not.toContain('failed');
          expect(await m.run(second), m.text()).toBe(0);
          expect(m.app(first)).toEqual(before);
          expect(m.app(second).targets.every((t) => t.state === 'confirmed')).toBe(true);
          expect(await activeTokens()).toEqual([m.tokenOf(first)!, m.tokenOf(second)!]);
          expect(await m.status(), m.text()).toBe(0);
        }, 120_000);
      }
    }

    test('every app connected, then a run for one: only the token of that app is replaced', async () => {
      const m = machine();
      expect(await m.run('all'), m.text()).toBe(0);
      const before = { claude: m.app('claude-code'), opencode: m.app('opencode') }, earlier = m.tokenOf('codex');
      expect(await m.run('codex'), m.text()).toBe(0);
      expect({ claude: m.app('claude-code'), opencode: m.app('opencode') }).toEqual(before);
      expect(m.tokenOf('codex')).not.toBe(earlier);
      expect((await activeTokens()).sort()).toEqual(APPS.map((app) => m.tokenOf(app)!).sort());
    }, 120_000);

    test('another server, name, source and skills choice for the second app leave the first one alone, and --remove takes both away', async () => {
      const m = machine();
      expect(await m.run('claude-code'), m.text()).toBe(0);
      const before = m.app('claude-code');
      expect(await m.run('codex', '--url', OTHER_SERVE, '--name', 'second', '--source', 'notes', '--skills', 'memory-only'), m.text()).toBe(0);
      expect(m.app('claude-code')).toEqual(before);
      expect(await m.status(), m.text()).toBe(0);
      const settings = JSON.parse(readFileSync(m.paths.settings, 'utf8'));
      for (const entries of Object.values(settings.hooks) as Array<Array<{ hooks: Array<Record<string, unknown>> }>>) for (const { hooks } of entries) for (const hook of hooks) delete hook._gbrain;
      writeFileSync(m.paths.settings, JSON.stringify(settings));
      expect(await m.remove(), m.text()).toBe(0);
      expect([m.claude.size, read(m.paths.settings)?.includes('gbrain'), read(m.paths.codex)?.includes('mcp_servers')]).toEqual([0, false, false]);
      expect(await activeTokens()).toEqual([]);
    }, 120_000);

    test('a second app on another server can be run again, and so can the first', async () => {
      const m = machine();
      expect(await m.run('opencode'), m.text()).toBe(0);
      expect(await m.run('codex', '--url', OTHER_SERVE), m.text()).toBe(0);
      const codex = m.app('codex');
      expect(await m.run('opencode', '--url', OTHER_SERVE), m.text()).toBe(0);
      expect(m.app('codex')).toEqual(codex);
      expect(read(m.paths.opencode)).toContain(OTHER_SERVE);
      expect(await activeTokens()).toEqual([m.tokenOf('codex')!, m.tokenOf('opencode')!]);
    }, 120_000);

    test('the check of the second app fails: only its own new token is revoked', async () => {
      const m = machine();
      expect(await m.run('claude-code'), m.text()).toBe(0);
      const before = m.app('claude-code');
      m.fail.smoke = true;
      expect(await m.run('codex')).toBe(1);
      expect(m.app('claude-code')).toEqual(before);
      expect(await activeTokens()).toEqual([m.tokenOf('claude-code')!]);
    }, 120_000);

    test('a token both apps share (an older record) stays active until neither uses it', async () => {
      const m = machine();
      expect(await m.run('claude-code'), m.text()).toBe(0);
      const old = m.record(), sharedToken = old.token.id!;
      delete old.harness_tokens;
      old.targets.push({ host: 'codex', kind: 'mcp', state: 'confirmed', scope: 'user', path: m.paths.codex, name: 'gbrain', mechanism: 'toml-block' });
      writeFileSync(harnessReceiptPath(join(m.home, '.gbrain')), JSON.stringify(old));
      expect(await m.run('codex'), m.text()).toBe(0);
      expect(m.claude.size).toBe(1);
      expect(await activeTokens()).toEqual([sharedToken, m.tokenOf('codex')!]);
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect(await activeTokens()).toEqual([m.tokenOf('codex')!, m.tokenOf('claude-code')!]);
    }, 120_000);

    test('an app that went back to its earlier token keeps it until it is connected again', async () => {
      const m = machine();
      expect(await m.run('claude-code'), m.text()).toBe(0);
      const earlier = m.tokenOf('claude-code')!;
      m.fail.smoke = true;
      expect(await m.run('claude-code')).toBe(1);
      m.fail.smoke = false;
      expect(await m.run('codex'), m.text()).toBe(0);
      expect(await activeTokens()).toEqual([earlier, m.tokenOf('codex')!]);
      expect(m.record().token.previous_ids).toEqual([earlier]);
      expect(m.text()).toContain('Claude Code');
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect(await activeTokens()).toEqual([m.tokenOf('codex')!, m.tokenOf('claude-code')!]);
    }, 120_000);

    test('Claude Code hooks for one project do not stop a run for Codex', async () => {
      const m = machine(), project = join(m.home, 'project');
      mkdirSync(project, { recursive: true });
      expect(await m.run('claude-code', '--project', project), m.text()).toBe(0);
      const before = [m.app('claude-code'), read(join(project, '.claude', 'settings.json'))];
      expect(await m.run('codex'), m.text()).toBe(0);
      expect([m.app('claude-code'), read(join(project, '.claude', 'settings.json'))]).toEqual(before);
    }, 120_000);

    test('the saved-facts instructions of the first app stay, and go for every app once they are switched off', async () => {
      const m = machine(), configFile = join(m.home, '.gbrain', 'config.json'), memory = join(m.home, '.claude', 'CLAUDE.md');
      const { memory: _, ...rest } = JSON.parse(readFileSync(configFile, 'utf8'));
      writeFileSync(configFile, JSON.stringify({ ...rest, memory: { auto_writeback: 'salient' } }));
      expect(await m.run('claude-code'), m.text()).toBe(0);
      const before = [m.app('claude-code'), read(memory)];
      expect(m.app('claude-code').targets.map((t) => t.kind)).toContain('instructions');
      expect(await m.run('codex'), m.text()).toBe(0);
      expect([m.app('claude-code'), read(memory)]).toEqual(before);
      writeFileSync(configFile, JSON.stringify(rest));
      expect(await m.run('codex'), m.text()).toBe(0);
      expect(m.app('claude-code').targets.map((t) => t.kind)).toEqual(['mcp', 'permission', 'hooks']);
      expect(read(memory)).not.toBe(before[1]);
      expect(await m.status(), m.text()).toBe(0);
    }, 120_000);

    test('switching the saved-facts instructions off reaches the file an app was connected with, also when a run for another app does it', async () => {
      const m = machine(), configFile = join(m.home, '.gbrain', 'config.json'), custom = join(m.home, 'custom', 'config.toml'), agents = join(m.home, 'custom', 'AGENTS.md');
      const config = JSON.parse(readFileSync(configFile, 'utf8'));
      writeFileSync(configFile, JSON.stringify({ ...config, memory: { auto_writeback: 'salient' } }));
      Object.assign(m.deps, { codexConfig: custom });
      put(agents, '# Mine\n');
      expect(await m.run('codex'), m.text()).toBe(0);
      const kinds = () => m.app('codex').targets.map((t) => `${t.kind}:${t.state}`);
      expect([ambientBlockPresent(read(agents)!), kinds().includes('instructions:confirmed')]).toEqual([true, true]);
      Object.assign(m.deps, { codexConfig: m.paths.codex });
      writeFileSync(configFile, JSON.stringify(config));
      const block = read(agents)!;
      writeFileSync(agents, block + block);
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect([kinds().filter((k) => k.startsWith('instructions')), m.app('claude-code').targets.map((t) => t.kind).includes('instructions')]).toEqual([['instructions:failed'], false]);
      writeFileSync(agents, block);
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect([read(agents)!.startsWith('# Mine\n'), ambientBlockPresent(read(agents)!)]).toEqual([true, false]);
      expect(kinds().filter((k) => k.startsWith('instructions'))).toEqual([]);
    }, 120_000);

    test('a run for every app gives an app shared skills only when it is asked to, whatever another app chose', async () => {
      const m = machine();
      m.here.delete('opencode');
      const scopes = async (app: App) => (await withBrain((engine) => engine.executeRaw<{ scopes: string[] }>('SELECT scopes FROM access_tokens WHERE id::text=$1', [m.tokenOf(app)!])))[0]!.scopes;
      expect(await m.run('claude-code', '--skills', 'memory-only'), m.text()).toBe(0);
      expect(await m.run('codex', '--skills', 'follow'), m.text()).toBe(0);
      expect([(await scopes('claude-code')).includes('skills_member_self'), (await scopes('codex')).includes('skills_member_self')]).toEqual([false, true]);
      expect(await m.run('all'), m.text()).toBe(0);
      expect([(await scopes('claude-code')).includes('skills_member_self'), (await scopes('codex')).includes('skills_member_self')]).toEqual([false, true]);
      expect([m.record().shared_skills!.map((entry) => entry.host), m.text().includes('shared skills (claude-code)')]).toEqual([['codex'], false]);
      expect(await m.run('all', '--skills', 'follow'), m.text()).toBe(0);
      expect([(await scopes('claude-code')).includes('skills_member_self'), (await scopes('codex')).includes('skills_member_self')]).toEqual([true, true]);
    }, 120_000);

    test('an app the record has no entry for: the run names the command that narrows its token', async () => {
      const m = machine(), narrow = (app: App) => `The install record had no entry for ${app === 'codex' ? 'Codex' : 'Claude Code'}. If it should do less: gbrain auth rescope --id ${m.tokenOf(app)} --sources `;
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect(m.text()).toContain('sources: ');
      expect(m.text()).not.toContain('auth rescope');
      expect(await m.run('codex'), m.text()).toBe(0);
      expect(m.text()).toContain(narrow('codex'));
      expect(m.text()).toContain(`gbrain auth set-min-trust ${m.tokenOf('codex')} <tier>`);
      for (const app of ['codex', 'claude-code', 'all'] as const) {
        m.here.delete('opencode');
        expect(await m.run(app), m.text()).toBe(0);
        expect(m.text()).not.toContain('auth rescope');
      }
      const { apps: _, ...record } = m.record();
      delete record.harness_tokens!['claude-code'];
      writeFileSync(harnessReceiptPath(join(m.home, '.gbrain')), JSON.stringify({ ...record, targets: record.targets.filter((t) => t.host !== 'claude-code'), shared_skills: [] }));
      m.claude.clear();
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect(m.text()).toContain(narrow('claude-code'));
    }, 120_000);

    test('--harness all still takes an app that is gone off the record', async () => {
      const m = machine();
      expect(await m.run('claude-code'), m.text()).toBe(0);
      expect(await m.run('codex', '--url', OTHER_SERVE), m.text()).toBe(0);
      m.here.delete('claude-code');
      expect(await m.run('all'), m.text()).toBe(0);
      expect(m.claude.size).toBe(0);
      expect(m.record().targets.map((t) => t.host)).not.toContain('claude-code');
      expect((await activeTokens()).sort()).toEqual([m.tokenOf('codex')!, m.tokenOf('opencode')!].sort());
    }, 120_000);
  });
}
