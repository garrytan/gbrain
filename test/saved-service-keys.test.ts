/**
 * Saved Exa and GitHub keys. A GitHub source reads with the saved key only after its owner said yes for that source,
 * having seen the repositories, and never a private one they weren't shown. Made-up keys; GitHub and Exa are stand-ins
 * inside this process.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCreds } from '../src/commands/creds.ts';
import { savedServiceKey } from '../src/core/ai/saved-provider-keys.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { resolveExa, type ExaSettings } from '../src/core/entities/evidence/exa.ts';
import { gitHubSourceKey, previewGitHubSource } from '../src/core/github-saved-key.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY_A = 'fake-github-key-A-aaaaaaaaaaaaaaaa';
const KEY_B = 'fake-github-key-B-bbbbbbbbbbbbbbbb';
const OWN = 'fake-github-key-own-cccccccccccccc';

let engine: PGLiteEngine;
let home: string;
let count = 0;
let source: string;
/** What each key can see: repository name to private or not. */
let access: Record<string, Record<string, boolean>>;
let calls: Array<{ path: string; key: string }>;
let onCall: (path: string) => Promise<void>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const gitHub = async (url: string, init?: RequestInit): Promise<Response> => {
  const path = new URL(url).pathname;
  const key = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
  calls.push({ path, key });
  await onCall(path);
  const repos = access[key];
  if (!repos) return json({ message: 'Bad credentials' }, 401);
  if (path === '/user') return json({ login: 'example-user' });
  if (path === '/user/repos') return json(Object.entries(repos).map(([full_name, isPrivate]) => ({ full_name, private: isPrivate, archived: false, default_branch: 'main', description: null })));
  const name = path.split('/').slice(2, 4).join('/');
  if (!(name in repos)) return json({ message: 'Not Found' }, 404);
  if (path === `/repos/${name}`) return json({ full_name: name, private: repos[name], archived: false, default_branch: 'main', description: null });
  const issue = { number: 1, title: `Issue in ${name}`, state: 'open', body: 'A note.', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', labels: [], assignees: [], user: { login: 'example-user' }, html_url: `https://github.com/${name}/issues/1` };
  if (path === `/repos/${name}/issues`) return json([issue]);
  if (path === `/repos/${name}/issues/1`) return json(issue);
  return json([]);
};

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(() => {
  __resetMountedBrainForTests();
  home = mkdtempSync(join(tmpdir(), 'saved-service-keys-'));
  mkdirSync(join(home, '.gbrain'));
  source = `gh${++count}`;
  calls = [];
  onCall = async () => {};
  access = { [KEY_A]: { 'acme-example/open': false, 'acme-example/secret': true }, [KEY_B]: { 'acme-example/open': false, 'acme-example/secret': true, 'acme-example/other-secret': true }, [OWN]: { 'acme-example/open': false, 'acme-example/secret': true } };
});
afterEach(() => {
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  rmSync(home, { recursive: true, force: true });
});

const env = (extra: Record<string, string | undefined> = {}) => ({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, EXA_API_KEY: undefined, ...extra });
const vault = () => new FileVaultBackend();
/** As a release before this one saved it: no word about use. */
const savedByOlderRelease = (provider: string, token: string) => vault().put({ id: `${provider}:default`, provider, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: 'default', connected_at: '2026-01-01T00:00:00.000Z' } } as CredentialEntry);
const creds = async (args: string[], stdin = '') => {
  let out = '';
  const code = await executeCreds(args, { vault: vault(), stdinIsTTY: false, readStdin: async () => ({ ok: true, raw: Buffer.from(stdin) }) as never, stdout: chunk => { out += chunk; }, stderr: chunk => { out += chunk; } });
  for (const key of [KEY_A, KEY_B, OWN]) expect(out).not.toContain(key);
  return { code, out };
};
const save = (provider: string, key: string, ...more: string[]) => creds(['set', provider, ...more, '--stdin'], key);

const addGitHub = async (opts: { scope?: 'auto' | 'repos'; repos?: string[]; tokenEnv?: string; app?: boolean } = {}) => {
  await addSource(engine, { id: source, name: source, github: { tokenEnv: opts.tokenEnv ?? 'GH_TOKEN', handle: '', scope: opts.scope ?? 'auto', repos: opts.repos ?? [], dir: join(home, 'pages', source), involvement: true, ...(opts.app ? { appId: 7, appPemPath: join(home, 'app.pem') } : {}) } } as Parameters<typeof addSource>[1]);
};
const config = async () => {
  const [row] = await engine.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id = $1', [source]);
  return parseGitHubSourceConfig((typeof row!.config === 'string' ? JSON.parse(row!.config) : row!.config) as Record<string, unknown>, join(home, 'pages', source));
};
const sync = async (extra: Record<string, unknown> = {}) => runGitHubSync(engine, source, await config(), { sourceId: source, noEmbed: true, noExtract: true, noSchemaPack: true, ...extra } as never, gitHub as never);
const pages = async () => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE '%/1' ORDER BY slug", [source])).map(r => r.slug);
const readRepos = () => [...new Set(calls.filter(c => /\/(issues|pulls)/.test(c.path)).map(c => c.path.split('/').slice(2, 4).join('/')))].sort();
/** The owner's yes, as the command and the page give it: the list first, then the answer for exactly that list. */
const allow = async (token = KEY_A) => {
  const shown = await previewGitHubSource(engine, source, token, gitHub as never);
  await vault().setGitHubSourceUse(source, shown.privateRepos);
  calls = [];
  return shown;
};

describe('a GitHub source does not start reading more by itself', () => {
  test('an upgrade, a saved key and a switched-on key each leave the source as it was, until its owner sees the repositories and says yes', async () => {
    await withEnv(env(), async () => {
      await savedByOlderRelease('github', KEY_A);
      await addGitHub();
      const refused = `gbrain creds use github on --source ${source}`;

      await expect(sync()).rejects.toThrow(refused);
      expect((await creds(['use', 'github', 'on', '--yes'])).code).toBe(0);
      expect(savedServiceKey('github')).toBe(KEY_A);
      await expect(sync()).rejects.toThrow(refused);
      expect((await save('github', KEY_A, '--replace')).out).toContain('once you allow that source');
      await expect(sync()).rejects.toThrow(refused);
      expect(calls).toEqual([]);
      expect(await pages()).toEqual([]);

      const shown = await allow();
      expect(shown.repositories).toEqual([{ name: 'acme-example/open', visibility: 'public' }, { name: 'acme-example/secret', visibility: 'private' }]);
      await sync();
      expect(await pages()).toEqual(['gh/acme-example/open/1', 'gh/acme-example/secret/1']);
      expect(new Set(calls.map(c => c.key))).toEqual(new Set([KEY_A]));
    });
  });

  test('a private repository that appears later is not read, and nothing already read is deleted', async () => {
    await withEnv(env(), async () => {
      await save('github', KEY_A);
      await addGitHub();
      await allow();
      await sync();
      access[KEY_A]!['acme-example/new-secret'] = true;
      access[KEY_A]!['acme-example/new-open'] = false;
      calls = [];
      await sync({ full: true });
      expect(readRepos()).toEqual(['acme-example/new-open', 'acme-example/open', 'acme-example/secret']);
      expect(await pages()).toEqual(['gh/acme-example/new-open/1', 'gh/acme-example/open/1', 'gh/acme-example/secret/1']);
      expect((await allow()).privateRepos).toEqual(['acme-example/new-secret', 'acme-example/secret']);
      await sync();
      expect(await pages()).toContain('gh/acme-example/new-secret/1');
    });
  });

  test('a replaced key keeps what was allowed and adds nothing', async () => {
    await withEnv(env(), async () => {
      await save('github', KEY_A);
      await addGitHub();
      await allow();
      await save('github', KEY_B, '--replace');
      await sync();
      expect(readRepos()).toEqual(['acme-example/open', 'acme-example/secret']);
      expect(new Set(calls.map(c => c.key))).toEqual(new Set([KEY_B]));
    });
  });

  test('a repository named in the settings, an event for one, and a public one that turned private need the yes too', async () => {
    await withEnv(env(), async () => {
      await save('github', KEY_B);
      await addGitHub({ scope: 'repos', repos: ['acme-example/open', 'acme-example/secret', 'acme-example/gone'] });
      const shown = await allow(KEY_B);
      expect(shown.repositories.map(r => r.visibility)).toEqual(['public', 'private', 'not_found']);
      await engine.executeRaw(`UPDATE sources SET config = jsonb_set(config, '{gh_repos}', '"acme-example/open,acme-example/other-secret"') WHERE id = $1`, [source]);
      await sync({ githubItem: { repo: 'acme-example/other-secret', number: 1, kind: 'issue' } });
      expect(readRepos()).toEqual([]);
      access[KEY_B]!['acme-example/open'] = true;
      await sync();
      expect(readRepos()).toEqual([]);
      expect(await pages()).toEqual([]);
    });
  });
});

describe('stopping', () => {
  for (const how of ['the source', 'the key', 'removal'] as const) {
    test(`${how}: the next sync sends nothing and keeps the pages`, async () => {
      await withEnv(env(), async () => {
        await save('github', KEY_A);
        await addGitHub();
        await allow();
        await sync();
        if (how === 'the source') expect((await creds(['use', 'github', 'off', '--source', source])).code).toBe(0);
        else if (how === 'the key') expect((await creds(['use', 'github', 'off'])).code).toBe(0);
        else await vault().delete('github:default');
        calls = [];
        await expect(sync()).rejects.toThrow('has no token');
        expect(calls).toEqual([]);
        expect(await pages()).toHaveLength(2);
        if (how === 'removal') {
          await save('github', KEY_A);
          await expect(sync()).rejects.toThrow('until you allow it');
        }
      });
    });
  }

  test('a key switched off during a sync is not sent again', async () => {
    await withEnv(env(), async () => {
      await save('github', KEY_A);
      await addGitHub();
      await allow();
      onCall = async path => { if (path === '/user/repos') await vault().setProviderKeyUse('github:default', false); };
      await sync().catch(() => {});
      expect(calls.at(-1)!.path).toBe('/user/repos');
    });
  });
});

describe('a source with its own token keeps it', () => {
  test('GH_TOKEN, another variable and a GitHub App', async () => {
    await withEnv(env({ GH_TOKEN: OWN, TEAM_TOKEN: undefined }), async () => {
      await save('github', KEY_A);
      await addGitHub();
      await vault().setGitHubSourceUse(source, ['acme-example/secret']);
      expect(gitHubSourceKey(source, await config())).toBe('environment');
      await sync();
      expect(new Set(calls.map(c => c.key))).toEqual(new Set([OWN]));
    });
    source = `gh${++count}`;
    await withEnv(env({ TEAM_TOKEN: undefined }), async () => {
      await addGitHub({ tokenEnv: 'TEAM_TOKEN' });
      await vault().setGitHubSourceUse(source, ['acme-example/secret']);
      calls = [];
      await expect(sync()).rejects.toThrow('Set TEAM_TOKEN');
      await expect(previewGitHubSource(engine, source, KEY_A, gitHub as never)).rejects.toThrow('names its own token variable, TEAM_TOKEN');
      expect(calls).toEqual([]);
    });
    source = `gh${++count}`;
    await withEnv(env(), async () => {
      await addGitHub({ app: true });
      expect(gitHubSourceKey(source, await config())).toBe('github_app');
      await expect(previewGitHubSource(engine, source, KEY_A, gitHub as never)).rejects.toThrow('uses a GitHub App');
    });
  });
});

describe('the command asks for exactly the list it shows', () => {
  test('without a yes it names the repositories and changes nothing; a yes for an older list is asked again', async () => {
    await withEnv(env(), async () => {
      const original = globalThis.fetch;
      const db = join(home, 'db');
      const own = new PGLiteEngine();
      await own.connect({ database_path: db } as never);
      await own.initSchema();
      await addSource(own, { id: source, name: source, github: { tokenEnv: 'GH_TOKEN', handle: '', scope: 'auto', repos: [], dir: join(home, 'pages', source), involvement: true } } as Parameters<typeof addSource>[1]);
      await own.disconnect();
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
      globalThis.fetch = gitHub as unknown as typeof fetch;
      const printed: string[] = [];
      const [log, err, write] = [console.log, console.error, process.stdout.write];
      process.stdout.write = ((chunk: string) => { printed.push(String(chunk)); return true; }) as typeof process.stdout.write;
      console.log = console.error = (...line: unknown[]) => { printed.push(line.join(' ')); };
      const use = async (...more: string[]) => { printed.length = 0; const r = await creds(['use', 'github', 'on', '--source', source, '--json', ...more]); return { ...r, text: printed.join('\n') + r.out }; };
      try {
        await savedByOlderRelease('github', KEY_A);
        const asked = await use('--yes');
        expect(asked.code).toBe(3);
        expect(asked.text).toContain('Private: acme-example/secret. Public: acme-example/open.');
        expect(savedServiceKey('github')).toBeNull();
        const expectCode = /"--expect",\s*"([0-9a-f]{16})"/.exec(asked.text)![1]!;
        access[KEY_A]!['acme-example/new-secret'] = true;
        const again = await use('--yes', '--expect', expectCode);
        expect(again.code).toBe(3);
        expect(again.text).toContain('acme-example/new-secret');
        expect((await vault().get('github:default'))!.meta.github_sources).toBeUndefined();
        const yes = await use('--yes', '--expect', /"--expect",\s*"([0-9a-f]{16})"/.exec(again.text)![1]!);
        expect(yes.code).toBe(0);
        expect((await vault().get('github:default'))!.meta.github_sources![source]!.private_repos).toEqual(['acme-example/new-secret', 'acme-example/secret']);
        expect(savedServiceKey('github')).toBe(KEY_A);
      } finally { globalThis.fetch = original; [console.log, console.error] = [log, err]; process.stdout.write = write; }
    });
  }, 60_000);

  test('--source belongs to github only', async () => {
    await withEnv(env(), async () => {
      await save('exa', KEY_A);
      expect((await creds(['use', 'exa', 'on', '--source', 'x'])).code).toBe(2);
    });
  });
});

describe('Exa', () => {
  const settings = (extra: Partial<ExaSettings> = {}): ExaSettings => ({ enabled: true, hasKey: true, runCap: 10, totalCapUsd: 5, spentUsd: 0, ...extra });
  const people = [1, 2, 3].map(n => ({ query: `Alice Example acme ${source}-${n}`, name: 'Alice Example', clue: 'acme' }));

  test('a saved key waits after an upgrade, works once allowed, and stops in the middle of a run', async () => {
    await withEnv(env(), async () => {
      await savedByOlderRelease('exa', KEY_A);
      expect(savedServiceKey('exa')).toBeNull();
      expect((await creds(['use', 'exa', 'on', '--yes'])).code).toBe(0);
      const keys: string[] = [];
      const exa = (async (_url: string, init: RequestInit) => {
        keys.push(new Headers(init.headers).get('x-api-key')!);
        if (keys.length === 2) await vault().setProviderKeyUse('exa:default', false);
        return json({ results: [], costDollars: { total: 0.004 } });
      }) as unknown as typeof fetch;
      const { report } = await resolveExa(engine, people, {}, { mode: 'live', settings: settings(), apiKey: () => savedServiceKey('exa'), fetch: exa });
      expect(keys).toEqual([KEY_A, KEY_A]);
      expect(report).toMatchObject({ sent: 2, unsent: 1, stopped: 'no_key' });
    });
  });

  test('a mounted or unclear brain gets neither key', async () => {
    await withEnv(env({ GBRAIN_BRAIN_ID: 'team' }), async () => {
      await save('exa', KEY_A);
      await save('github', KEY_A);
      expect(savedServiceKey('exa')).toBeNull();
      expect(savedServiceKey('github')).toBeNull();
    });
  });
});

test('an export does not carry which sources were allowed', async () => {
  await withEnv(env({ PASS: 'a-long-made-up-passphrase' }), async () => {
    await save('github', KEY_A);
    await vault().setGitHubSourceUse('gh', ['acme-example/secret']);
    await creds(['export', '--out', join(home, 'bundle.json'), '--passphrase-env', 'PASS']);
    expect(existsSync(join(home, 'bundle.json'))).toBe(true);
    await vault().delete('github:default');
    await creds(['import', join(home, 'bundle.json'), '--passphrase-env', 'PASS']);
    const { meta } = (await vault().get('github:default'))!;
    expect(meta.github_sources).toBeUndefined();
    expect(meta.use_allowed_at).toBeUndefined();
    expect(readFileSync(join(home, '.gbrain', 'credentials.json'), 'utf8')).not.toContain('acme-example');
  });
});
