/**
 * Unit tests for opt-in dynamic per-connection Postgres password provider (#12932):
 * - Static URL / PGPASSWORD preservation when unconfigured
 * - Precedence (programmatic > env > config) & mutual exclusion
 * - Fail-closed remote=true trust boundary
 * - Shell-injection refusal (shell: false argv execution only)
 * - Zero credential leakage on refresh failure (file, command stdout/stderr, provider error)
 * - Embedded openEngine settings validation & structuredClone-safe embeddedSettings view
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_PG_PASSWORD_BYTES,
  PG_PASSWORD_COMMAND_ENV,
  PG_PASSWORD_COMMAND_TIMEOUT_ENV,
  PG_PASSWORD_FILE_ENV,
  PgPasswordRefreshError,
  isPgPasswordRefreshError,
  parsePasswordCommandArgv,
  pgPasswordConfigFromEngineConfig,
  resolvePgPasswordProvider,
  withPgPassword,
  wrapPgPasswordProvider,
} from '../src/core/pg-password.ts';
import { classifyPgAccessError } from '../src/core/pg-access-classify.ts';
import { settingsConnectionOptions } from '../src/core/embedded-engine.ts';
import { openEngine, type EngineSettings } from '../src/core/engine-open.ts';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-pg-pw-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('pg-password static back-compat & precedence', () => {
  test('returns opts untouched when no dynamic source is configured', () => {
    const base = { max: 4, prepare: true };
    const out = withPgPassword(base, undefined, { env: {} });
    expect(out).toBe(base);
    expect('password' in out).toBe(false);
  });

  test('explicit programmatic provider wins over env and file config, and strips stale pass', async () => {
    let calls = 0;
    const out = withPgPassword(
      { max: 2, pass: 'stale-static' } as Record<string, unknown>,
      { password: () => `synth_fn_${++calls}`, passwordFile: '/nonexistent/ignored' },
      { env: { [PG_PASSWORD_FILE_ENV]: '/nonexistent/env-ignored' } },
    );
    expect('pass' in out).toBe(false);
    expect(typeof out.password).toBe('function');
    const fn = out.password as () => Promise<string>;
    expect(await fn()).toBe('synth_fn_1');
    expect(await fn()).toBe('synth_fn_2');
  });

  test('env overrides file config cleanly even when switching file vs command', async () => withTempDir(async (dir) => {
    const file = join(dir, 'pw.txt');
    writeFileSync(file, 'synth_from_env_file\n', { mode: 0o600 });
    const provider = resolvePgPasswordProvider(
      { passwordCommand: '["echo","ignored"]' },
      { env: { [PG_PASSWORD_FILE_ENV]: file } },
    );
    expect(provider).not.toBeNull();
    expect(await provider!()).toBe('synth_from_env_file');
  }));

  test('allowEnv=false (embedded mode) ignores process env completely', () => {
    const provider = resolvePgPasswordProvider(undefined, {
      allowEnv: false,
      env: { [PG_PASSWORD_FILE_ENV]: '/tmp/should-not-be-read' },
    });
    expect(provider).toBeNull();
  });

  test('fails closed on conflicting file + command at the same precedence level', () => {
    expect(() => resolvePgPasswordProvider(undefined, {
      env: { [PG_PASSWORD_FILE_ENV]: '/tmp/a', [PG_PASSWORD_COMMAND_ENV]: '["echo","b"]' },
    })).toThrow(PgPasswordRefreshError);

    expect(() => resolvePgPasswordProvider({
      passwordFile: '/tmp/a',
      passwordCommand: '["echo","b"]',
    }, { env: {} })).toThrow(PgPasswordRefreshError);
  });

  test('remote=true fails closed and refuses local file or command password sources', () => {
    let err: unknown;
    try {
      resolvePgPasswordProvider({ passwordFile: '/etc/secret' }, { env: {}, remote: true });
    } catch (e) { err = e; }
    expect(isPgPasswordRefreshError(err)).toBe(true);
    expect((err as PgPasswordRefreshError).reason).toBe('remote_forbidden');

    let errCmd: unknown;
    try {
      resolvePgPasswordProvider(undefined, { env: { [PG_PASSWORD_COMMAND_ENV]: '["echo","x"]' }, remote: true });
    } catch (e) { errCmd = e; }
    expect(isPgPasswordRefreshError(errCmd)).toBe(true);
    expect((errCmd as PgPasswordRefreshError).reason).toBe('remote_forbidden');
  });

  test('pgPasswordConfigFromEngineConfig extracts only configured fields', () => {
    expect(pgPasswordConfigFromEngineConfig({ engine: 'postgres', database_url: 'postgres://u:p@127.0.0.1/d' })).toBeUndefined();
    const fn = () => 'synth_pw';
    expect(pgPasswordConfigFromEngineConfig({ database_password: fn })).toEqual({ password: fn });
    expect(pgPasswordConfigFromEngineConfig({ database_password_file: '/run/secrets/db' })).toEqual({ passwordFile: '/run/secrets/db' });
  });
});

describe('parsePasswordCommandArgv (shell: false safety)', () => {
  test('parses JSON argv array and plain quoted args', () => {
    expect(parsePasswordCommandArgv('["aws","rds","generate-db-auth-token","--hostname","db.example.com"]'))
      .toEqual(['aws', 'rds', 'generate-db-auth-token', '--hostname', 'db.example.com']);
    expect(parsePasswordCommandArgv(`bun -e "console.log('ok')"`))
      .toEqual(['bun', '-e', "console.log('ok')"]);
  });

  test('rejects shell metacharacters in non-JSON commands', () => {
    for (const bad of [
      'cat /tmp/pw; id',
      'echo a | cat',
      'echo a && echo b',
      'echo $(whoami)',
      'echo `id`',
      'echo a > /tmp/x',
    ]) {
      expect(() => parsePasswordCommandArgv(bad)).toThrow(PgPasswordRefreshError);
    }
  });
});

describe('pg-password refresh & zero-credential-leakage proofs', () => {
  test('reads rotated password fresh from file on every call and fails closed without leaking content', async () => withTempDir(async (dir) => {
    const pwFile = join(dir, 'db-pass');
    writeFileSync(pwFile, 'synth_v1_secret\n', { mode: 0o600 });
    let failCount = 0;
    const provider = resolvePgPasswordProvider({ passwordFile: pwFile }, { env: {}, onFailure: () => { failCount++; } })!;
    expect(await provider()).toBe('synth_v1_secret');

    writeFileSync(pwFile, 'synth_v2_secret\r\n', { mode: 0o600 });
    expect(await provider()).toBe('synth_v2_secret');

    // Empty file fails closed
    writeFileSync(pwFile, '   \n', { mode: 0o600 });
    let emptyErr: unknown;
    try { await provider(); } catch (e) { emptyErr = e; }
    expect(isPgPasswordRefreshError(emptyErr)).toBe(true);
    expect((emptyErr as PgPasswordRefreshError).reason).toBe('empty_password');
    expect(failCount).toBe(1);

    // Oversized file fails closed without reading/leaking secret
    const bigSecret = 'SYNTH_OVERSIZED_SECRET_TOKEN_999';
    writeFileSync(pwFile, bigSecret.repeat(Math.ceil((MAX_PG_PASSWORD_BYTES + 100) / bigSecret.length)), { mode: 0o600 });
    let bigErr: unknown;
    try { await provider(); } catch (e) { bigErr = e; }
    expect((bigErr as PgPasswordRefreshError).reason).toBe('file_too_large');
    expect(String((bigErr as Error).message)).not.toContain(bigSecret);

    // Missing file fails closed
    rmSync(pwFile);
    let missingErr: unknown;
    try { await provider(); } catch (e) { missingErr = e; }
    expect((missingErr as PgPasswordRefreshError).reason).toBe('file_unreadable');
    expect(failCount).toBe(3);
  }));

  test('executes command with shell: false, rotates output per call, and never leaks stdout/stderr secrets on failure', async () => withTempDir(async (dir) => {
    const tokenFile = join(dir, 'token.txt');
    const script = join(dir, 'fetch-token.mjs');
    writeFileSync(tokenFile, 'synth_cmd_token_v1');
    writeFileSync(script, `
      import { readFileSync } from 'node:fs';
      const val = readFileSync(process.argv[2], 'utf8').trim();
      if (val.startsWith('FAIL:')) {
        process.stdout.write(val + '\\n');
        process.stderr.write('stderr-leak:' + val + '\\n');
        process.exit(2);
      }
      if (val === 'HANG') {
        setTimeout(() => {}, 10000);
      } else {
        process.stdout.write(val + '\\n');
      }
    `, { mode: 0o700 });
    chmodSync(script, 0o700);

    const cmd = JSON.stringify([process.execPath, script, tokenFile]);
    const provider = resolvePgPasswordProvider(
      { passwordCommand: cmd },
      { env: { [PG_PASSWORD_COMMAND_TIMEOUT_ENV]: '250' } },
    )!;

    expect(await provider()).toBe('synth_cmd_token_v1');

    // Rotate
    writeFileSync(tokenFile, 'synth_cmd_token_v2');
    expect(await provider()).toBe('synth_cmd_token_v2');

    // Non-zero exit with synthetic secret on BOTH stdout and stderr must NEVER leak the secret
    const secretMarker = 'SYNTH_LEAK_GUARD_SECRET_XYZ123';
    writeFileSync(tokenFile, `FAIL:${secretMarker}`);
    let failErr: unknown;
    try { await provider(); } catch (e) { failErr = e; }
    expect(isPgPasswordRefreshError(failErr)).toBe(true);
    expect((failErr as PgPasswordRefreshError).reason).toBe('command_failed');
    expect(`${(failErr as Error).message} ${(failErr as Error).stack ?? ''}`).not.toContain(secretMarker);

    // Timeout fails closed cleanly
    writeFileSync(tokenFile, 'HANG');
    let timeoutErr: unknown;
    try { await provider(); } catch (e) { timeoutErr = e; }
    expect(isPgPasswordRefreshError(timeoutErr)).toBe(true);
    expect((timeoutErr as PgPasswordRefreshError).reason).toBe('command_timeout');

    // Recovery after failure
    writeFileSync(tokenFile, 'synth_cmd_token_v3');
    expect(await provider()).toBe('synth_cmd_token_v3');
  }));

  test('wrapPgPasswordProvider never echoes raw provider exception text containing a secret', async () => {
    const secretMarker = 'SYNTH_PROVIDER_SECRET_ABC987';
    const wrapped = wrapPgPasswordProvider(() => {
      throw new Error(`vault error for token ${secretMarker}`);
    });
    let err: unknown;
    try { await wrapped(); } catch (e) { err = e; }
    expect(isPgPasswordRefreshError(err)).toBe(true);
    expect((err as PgPasswordRefreshError).reason).toBe('provider_failed');
    expect((err as Error).message).not.toContain(secretMarker);
    expect(classifyPgAccessError(err).reason).toBe('auth_failed');
  });
});

describe('embedded engine settingsConnectionOptions & openEngine validation', () => {
  test('settingsConnectionOptions evaluates dynamic password provider per call and preserves static fallback', async () => {
    const staticOpts = settingsConnectionOptions('postgres://u:static_pw@127.0.0.1:5432/db');
    expect(staticOpts.password()).toBe('static_pw');

    let seq = 0;
    const dynOpts = settingsConnectionOptions('postgres://u:ignored@127.0.0.1:5432/db', () => `dyn_pw_${++seq}`);
    expect(await dynOpts.password()).toBe('dyn_pw_1');
    expect(await dynOpts.password()).toBe('dyn_pw_2');
  });

  test('openEngine rejects non-function database.password and database.password on pglite', async () => {
    const tryOpen = async (settings: Record<string, unknown>) => {
      try { await (await openEngine(settings as unknown as EngineSettings)).disconnect(); return null; }
      catch (e) { return e as Error & { code?: string }; }
    };

    const nonFn = await tryOpen({
      embedded_core: true,
      engine: 'postgres',
      database: { url: 'postgres://u:p@127.0.0.1:5432/db', password: 'not-a-fn' },
      host: { id: randomUUID() },
    });
    expect(nonFn?.code).toBe('engine_settings_invalid');
    expect(nonFn?.message).toContain('database.password');

    const pglitePw = await tryOpen({
      embedded_core: true,
      engine: 'pglite',
      database: { password: () => 'x' },
      host: { id: randomUUID() },
    });
    expect(pglitePw?.code).toBe('engine_settings_invalid');
  });
});

describe('every postgres() pool in src/ goes through withPgPassword or settingsConnectionOptions', () => {
  test('no call site builds a Postgres pool without dynamic password support', () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? walk(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : []);
    const unguarded: string[] = [];
    for (const file of walk('src')) {
      const content = readFileSync(file, 'utf8');
      if (!/^import\s+postgres\s+from\s+['"]#postgres['"]/m.test(content)) continue;
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!/(?<![/^])\bpostgres\((?!\?:|ql)/.test(line) || line.trim().startsWith('*') || line.trim().startsWith('//')) continue;
        const window = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 2)).join('\n');
        if (!/withPgPassword\(|settingsConnectionOptions\(/.test(window)) {
          unguarded.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(unguarded).toEqual([]);
  });
});
