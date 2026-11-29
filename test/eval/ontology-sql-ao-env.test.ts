/**
 * The Auto-Ontology child environment and its preflight (eval/runner/ontology-sql/ao-env.ts), keyless.
 *
 * The preflight must refuse, with AO_ENDPOINT_UNSET and no side effects, any environment in which an endpoint NVIDIA's
 * stack reads is unset or points anywhere but the proxy's /ao/v1 route, because Auto-Ontology then falls back to
 * NVIDIA's own gateway. Fake key-like values here are made up and never real.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AO_ENDPOINT_VARS, AO_KEY_VARS, AO_MODEL_VARS, AoEnvRefusal, aoPreflight, assertAoPreflight, buildAoEnv, formatEnvFile, parseEnvFile } from '../../eval/runner/ontology-sql/ao-env.ts';
import { AO_ALIASES } from '../../eval/runner/ontology-sql/ao-route-profile.ts';

const REPO = resolve(import.meta.dir, '../..');
const PROXY = 'http://127.0.0.1:41234';
const BASE = PROXY + '/ao/v1';
const TOKEN = 'mpwp-ao-' + 'ab'.repeat(24);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const matched = (model: 'claude-opus-5-5' | 'gpt-6.2-sol' | 'particle:particle-1' = 'gpt-6.2-sol', arm: 'C1' | 'AO' = 'AO') => buildAoEnv({ aoBaseUrl: BASE, token: TOKEN, model, mode: 'matched', arm });

describe('buildAoEnv', () => {
  test('matched mode puts every role, the defaults and both Gym servers on the model under test, at the proxy', () => {
    const env = matched('particle:particle-1');
    for (const name of AO_ENDPOINT_VARS) expect(env[name]).toStartWith(BASE);
    expect(env.RERANK_ENDPOINT).toBe(BASE + '/rerank');
    for (const name of AO_KEY_VARS) expect(env[name]).toBe(TOKEN);
    expect([env.REASONING_MODEL, env.NON_REASONING_MODEL, env.DEFAULT_MODELS_MODEL, env.GYM_MODEL, env.AUTO_ONTOLOGY_GYM_REASONING_MODEL, env.AUTO_ONTOLOGY_GYM_NON_REASONING_MODEL]).toEqual(Array(6).fill('openai/particle-1'));
    expect(env.EMBED_MODEL).toBe('voyage/voyage-4-large');
    expect(env.RERANK_MODEL).toBe('voyage/rerank-2.5');
    expect(env.RAY_USAGE_STATS_ENABLED).toBe('0');
    expect(env.BIRD_INTERACT).toBe('false');
    for (const name of AO_MODEL_VARS) expect(Object.hasOwn(AO_ALIASES, env[name])).toBe(true);
    expect(aoPreflight(env, PROXY)).toEqual([]);
  });

  test('as-shipped mode is Opus reasoning with the Sonnet helper, and the AO arm\'s discarded policy call goes on the helper', () => {
    const env = buildAoEnv({ aoBaseUrl: BASE, token: TOKEN, model: 'claude-opus-5-5', mode: 'as-shipped', arm: 'AO' });
    expect(env.REASONING_MODEL).toBe('azure/anthropic/claude-opus-5-5');
    expect(env.NON_REASONING_MODEL).toBe('azure/anthropic/claude-sonnet-5-5');
    expect(env.AUTO_ONTOLOGY_GYM_NON_REASONING_MODEL).toBe('azure/anthropic/claude-sonnet-5-5');
    expect(env.GYM_MODEL).toBe('azure/anthropic/claude-sonnet-5-5');
    expect(buildAoEnv({ aoBaseUrl: BASE, token: TOKEN, model: 'claude-opus-5-5', mode: 'as-shipped', arm: 'C1' }).GYM_MODEL).toBe('azure/anthropic/claude-opus-5-5');
    expect(aoPreflight(env, PROXY)).toEqual([]);
  });

  test('refuses an as-shipped row off Opus, a model outside the plan and a token that is not the proxy\'s', () => {
    expect(() => buildAoEnv({ aoBaseUrl: BASE, token: TOKEN, model: 'gpt-6.2-sol', mode: 'as-shipped', arm: 'AO' })).toThrow('as-shipped row runs on claude-opus-5-5 only');
    expect(() => buildAoEnv({ aoBaseUrl: BASE, token: TOKEN, model: 'gpt-unlisted-1' as any, mode: 'matched', arm: 'AO' })).toThrow('not a model under test');
    expect(() => buildAoEnv({ aoBaseUrl: BASE, token: 'not-a-proxy-token', model: 'gpt-6.2-sol', mode: 'matched', arm: 'AO' })).toThrow(AoEnvRefusal);
  });
});

describe('aoPreflight', () => {
  test.each([...AO_ENDPOINT_VARS])('refuses when %s is unset', name => {
    const env: Record<string, string | undefined> = { ...matched() };
    delete env[name];
    const found = aoPreflight(env, PROXY);
    expect(found).toEqual([{ code: 'AO_ENDPOINT_UNSET', problem: expect.stringContaining(name + ' is unset') }]);
    expect(() => assertAoPreflight(env, PROXY)).toThrow(/^AO_ENDPOINT_UNSET: /);
  });

  test.each([...AO_ENDPOINT_VARS])('refuses when %s points anywhere but the proxy', name => {
    for (const elsewhere of ['https://inference-api.nvidia.com/v1', 'http://127.0.0.1:9/ao/v1', PROXY + '/openai/v1', ['http://user', 'pw@127.0.0.1:41234/ao/v1'].join(':')]) {
      const env = { ...matched(), [name]: elsewhere };
      const found = aoPreflight(env, PROXY);
      expect(found.length).toBeGreaterThan(0);
      expect(found[0].code).toBe('AO_ENDPOINT_UNSET');
      expect(found.map(f => f.problem).join('\n')).toContain(name);
    }
  });

  test('refuses an unknown endpoint variable not at the proxy, a legacy BASE_URL and a rerank endpoint without /rerank', () => {
    expect(aoPreflight({ ...matched(), SOMETHING_ENDPOINT: 'https://integrate.api.nvidia.com/v1' }, PROXY)[0].problem).toContain('SOMETHING_ENDPOINT');
    expect(aoPreflight({ ...matched(), BASE_URL: 'https://inference-api.nvidia.com/v1' }, PROXY)[0].problem).toContain('BASE_URL');
    expect(aoPreflight({ ...matched(), RERANK_ENDPOINT: BASE }, PROXY)[0].problem).toContain('/rerank');
  });

  test('refuses NVIDIA_API_KEY and any nvapi- or sk- looking value, naming the variable and never the value', () => {
    const fake = 'sk-' + 'test-not-a-key-' + 'x'.repeat(8);
    for (const env of [{ ...matched(), NVIDIA_API_KEY: '' }, { ...matched(), EXTRA: fake }, { ...matched(), EMBED_API_KEY: 'nvapi-' + 'fake' }]) {
      const err = (() => { try { assertAoPreflight(env, PROXY); } catch (e) { return e as AoEnvRefusal; } })();
      expect(err).toBeInstanceOf(AoEnvRefusal);
      expect(err!.problems.some(p => /NVIDIA_API_KEY|EXTRA|EMBED_API_KEY/.test(p))).toBe(true);
      expect(err!.message).not.toContain(fake);
      expect(err!.message).not.toContain('nvapi-fake');
    }
  });

  test('refuses a model that is not an AO alias with AO_UNKNOWN_ALIAS', () => {
    const found = aoPreflight({ ...matched(), NON_REASONING_MODEL: 'azure/anthropic/claude-opus-4-8' }, PROXY);
    expect(found).toEqual([{ code: 'AO_UNKNOWN_ALIAS', problem: 'NON_REASONING_MODEL is not an alias the AO route serves' }]);
  });

  test('the env file round-trips through bash-safe quoting', () => {
    const env = { ...matched(), CONNECTION_STRINGS: "postgresql://r:p'q" + '@localhost:5432/wwi', NOTE: 'a "b" $c' };
    expect(parseEnvFile(formatEnvFile(env))).toEqual(env);
  });
});

describe('preflight CLI', () => {
  const cli = (args: string[]) => Bun.spawnSync(['bun', join(REPO, 'eval/runner/ontology-sql/ao-env.ts'), ...args], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir() }, cwd: REPO });

  test('passes a complete env and refuses an incomplete one with the code and fix on the first stderr line and no side effects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osql-ao-env-'));
    dirs.push(dir);
    const good = join(dir, 'good.env');
    writeFileSync(good, formatEnvFile(matched()));
    const ok = cli(['preflight', '--proxy-url', PROXY, '--env-file', good]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain('ao-env preflight ok');

    const env: Record<string, string> = { ...matched() };
    delete env.GYM_MODEL_URL;
    const bad = join(dir, 'bad.env');
    writeFileSync(bad, formatEnvFile(env));
    const before = readdirSync(dir).map(f => [f, statSync(join(dir, f)).mtimeMs]);
    const refused = cli(['preflight', '--proxy-url', PROXY, '--env-file', bad]);
    expect(refused.exitCode).toBe(2);
    const first = refused.stderr.toString().split('\n')[0];
    expect(first).toStartWith('AO_ENDPOINT_UNSET: ');
    expect(first).toContain('Fix: bun eval/runner/ontology-sql/ao-env.ts write');
    expect(refused.stderr.toString()).toContain('GYM_MODEL_URL is unset');
    expect(refused.stdout.toString()).toBe('');
    expect(readdirSync(dir).map(f => [f, statSync(join(dir, f)).mtimeMs])).toEqual(before);
    expect(readFileSync(bad, 'utf8')).toBe(formatEnvFile(env));
  });

  test('write reads the proxy ready file, writes a 0600 env that passes the preflight', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osql-ao-env-'));
    dirs.push(dir);
    const ready = join(dir, 'ready.json');
    writeFileSync(ready, JSON.stringify({ url: PROXY, ao: { base_url: BASE, tokens: { ao: TOKEN } } }));
    const out = join(dir, '.env');
    const r = cli(['write', '--ready-file', ready, '--label', 'ao', '--model', 'claude-opus-5-5', '--mode', 'matched', '--arm', 'C1', '--out', out, '--set', 'CONNECTION_STRINGS=sqlite:////tmp/x.sqlite', '--set', 'REASONING_ENDPOINT=https://inference-api.nvidia.com/v1']);
    expect(r.exitCode).toBe(0);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const env = parseEnvFile(readFileSync(out, 'utf8'));
    expect(env.REASONING_ENDPOINT).toBe(BASE);
    expect(env.CONNECTION_STRINGS).toBe('sqlite:////tmp/x.sqlite');
    expect(aoPreflight(env, PROXY)).toEqual([]);
    expect(cli(['write', '--ready-file', ready, '--label', 'nope', '--model', 'claude-opus-5-5', '--mode', 'matched', '--arm', 'C1', '--out', out]).exitCode).toBe(2);
  });
});
