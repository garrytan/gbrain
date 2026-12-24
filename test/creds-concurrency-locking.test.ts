/**
 * Cross-process & in-process concurrency stress tests for:
 *  - src/core/creds/vault.ts (withVaultLockAsync + atomic 0600 writes)
 *  - src/core/connectors/credentials.ts (cross-process locked atomic 0600 writes
 *    with random staging suffixes and CAS grant generations)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  commitConnectorCredentialAsync,
  connectorsDir,
  credentialPath,
  deleteCredential,
  deleteCredentialAsync,
  loadCredential,
  saveCredential,
  saveCredentialAsync,
} from '../src/core/connectors/credentials.ts';
import { CredentialError } from '../src/core/creds/errors.ts';
import {
  FileVaultBackend,
  withVaultLockAsync,
  type CredentialEntry,
} from '../src/core/creds/vault.ts';

const REPO = join(import.meta.dir, '..');
const joinDash = (...parts: string[]) => parts.join('-');
let dir = '';
const children: Array<{ kill: () => void }> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-creds-lock-'));
});

afterEach(() => {
  for (const c of children.splice(0)) {
    try { c.kill(); } catch { /* already exited */ }
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function makeVaultEntry(provider: string, account: string, token: string): CredentialEntry {
  return {
    id: `${provider}:${account}`,
    provider,
    kind: 'api_key',
    client_ref: 'byo',
    secret: { token },
    meta: {
      account,
      connected_at: '2026-12-19T00:00:00.000Z',
    },
  };
}

describe('FileVaultBackend non-blocking async file lock', () => {
  test('event loop stays responsive while waiting for a held vault lock', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const holder = Bun.spawn(['sleep', '10']);
    children.push(holder);
    writeFileSync(`${vaultPath}.lock`, JSON.stringify({ pid: holder.pid, nonce: 'held-by-peer', at: Date.now() }));

    let ticks = 0;
    const interval = setInterval(() => { ticks++; }, 20);
    setTimeout(() => {
      holder.kill();
      rmSync(`${vaultPath}.lock`, { force: true });
    }, 220);

    try {
      const vault = new FileVaultBackend(vaultPath);
      await vault.put(makeVaultEntry('exa', 'default', 'fixture-async-key-0001'));
      expect(ticks).toBeGreaterThanOrEqual(4);
      expect((await vault.get('exa:default'))?.secret.token).toBe('fixture-async-key-0001');
      expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
    } finally {
      clearInterval(interval);
    }
  });

  test('concurrent in-process FileVaultBackend writes lose zero entries and leave zero stray files', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const vault = new FileVaultBackend(vaultPath);

    const writes = Array.from({ length: 16 }, (_, i) =>
      vault.upsertGrant({
        entry: makeVaultEntry('exa', `acct-${i}`, `fixture-token-value-${String(i).padStart(4, '0')}`),
      }),
    );
    const results = await Promise.all(writes);
    expect(results).toHaveLength(16);

    const listed = await vault.list({ provider: 'exa' });
    expect(listed).toHaveLength(16);
    for (let i = 0; i < 16; i++) {
      const got = await vault.get(`exa:acct-${i}`);
      expect(got?.secret.token).toBe(`fixture-token-value-${String(i).padStart(4, '0')}`);
      expect(got?.meta.grant_generation).toBe(1);
    }

    expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
    const files = readdirSync(dir);
    expect(files).toEqual(['credentials.json']);
  });

  test('cross-process CLI sync writers and parent async writers serialize without lost updates', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const workerScript = join(dir, 'vault-worker.ts');
    writeFileSync(
      workerScript,
      `import { FileVaultBackend } from ${JSON.stringify(join(REPO, 'src/core/creds/vault.ts'))};
const [vaultPath, workerId, countStr] = process.argv.slice(2);
const count = Number(countStr);
const vault = new FileVaultBackend(vaultPath);
for (let i = 0; i < count; i++) {
  await vault.upsertGrant({
    entry: {
      id: \`exa:proc-\${workerId}-\${i}\`,
      provider: 'exa',
      kind: 'api_key',
      client_ref: 'byo',
      secret: { token: \`fixture-proc-\${workerId}-\${i}-secret\` },
      meta: { account: \`proc-\${workerId}-\${i}\`, connected_at: '2026-12-19T00:00:00.000Z' },
    },
  });
}
`,
    );

    const vault = new FileVaultBackend(vaultPath);
    const procs = Array.from({ length: 3 }, (_, w) =>
      Bun.spawn(['bun', workerScript, vaultPath, String(w), '4'], { stderr: 'pipe' }),
    );
    children.push(...procs);

    const parentWrites = Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        vault.upsertGrant({
          entry: makeVaultEntry('exa', `parent-${i}`, `fixture-parent-${i}-secret`),
        }),
      ),
    );

    const [exitCodes] = await Promise.all([
      Promise.all(procs.map((p) => p.exited)),
      parentWrites,
    ]);
    expect(exitCodes).toEqual([0, 0, 0]);

    const listed = await vault.list({ provider: 'exa' });
    expect(listed).toHaveLength(16);
    expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
    expect(existsSync(`${vaultPath}.lock`)).toBe(false);
  }, 30_000);

  test('withVaultLockAsync steals a dead-PID lock and stale lock cleanly', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const gone = Bun.spawnSync(['true']);
    writeFileSync(`${vaultPath}.lock`, JSON.stringify({ pid: gone.pid, nonce: 'dead-holder', at: Date.now() }));
    const res = await withVaultLockAsync(vaultPath, async () => 'acquired', 500);
    expect(res).toBe('acquired');
    expect(existsSync(`${vaultPath}.lock`)).toBe(false);

    // Also test stale mtime lock (> 60s old)
    const alive = Bun.spawn(['sleep', '10']);
    children.push(alive);
    writeFileSync(`${vaultPath}.lock`, JSON.stringify({ pid: alive.pid, nonce: 'stale-holder', at: Date.now() - 120_000 }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(`${vaultPath}.lock`, old, old);
    const res2 = await withVaultLockAsync(vaultPath, async () => 'stolen-stale', 500);
    expect(res2).toBe('stolen-stale');
    expect(existsSync(`${vaultPath}.lock`)).toBe(false);
  });

  test('withVaultLockAsync recovers cleanly from a stale dangling symlink lock without tight-looping', async () => {
    const vaultPath = join(dir, 'dangling-symlink-vault.json');
    const lockPath = `${vaultPath}.lock`;
    symlinkSync(join(dir, 'nonexistent-target'), lockPath);
    const past = new Date(Date.now() - 120_000);
    lutimesSync(lockPath, past, past);

    const result = await withVaultLockAsync(vaultPath, async () => 'recovered-dangling', 500);
    expect(result).toBe('recovered-dangling');
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe('connector credentials cross-process locking and atomic staging', () => {
  test('concurrent in-process saveCredentialAsync writes never collide on temp file and keep 0600/0700', async () => {
    const writes = Array.from({ length: 16 }, (_, i) =>
      commitConnectorCredentialAsync(
        {
          provider: 'slack',
          strategy: 'api-token',
          accessToken: joinDash('xoxb', 'fixture', String(i).padStart(4, '0')),
          savedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        },
        { gbrainHome: dir },
      ),
    );
    const saved = await Promise.all(writes);
    const generations = saved.map((s) => s.grantGeneration).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(generations).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));

    const loaded = loadCredential('slack', dir);
    expect(loaded).not.toBeNull();
    expect(loaded!.grantGeneration).toBe(16);
    expect(statSync(credentialPath('slack', dir)).mode & 0o777).toBe(0o600);
    expect(statSync(connectorsDir(dir)).mode & 0o777).toBe(0o700);
    expect(readdirSync(connectorsDir(dir))).toEqual(['slack.json']);
  });

  test('commitConnectorCredentialAsync enforces CAS expectedGeneration and fails closed on stale writes', async () => {
    const first = await commitConnectorCredentialAsync(
      {
        provider: 'fireflies',
        strategy: 'api-token',
        accessToken: joinDash('fixture', 'ff', '0001'),
        savedAt: '2026-12-19T00:00:00.000Z',
      },
      { gbrainHome: dir, expectedGeneration: null },
    );
    expect(first.grantGeneration).toBe(1);

    let caught: unknown;
    try {
      await commitConnectorCredentialAsync(
        {
          provider: 'fireflies',
          strategy: 'api-token',
          accessToken: joinDash('fixture', 'ff', 'stale'),
          savedAt: '2026-12-19T00:01:00.000Z',
        },
        { gbrainHome: dir, expectedGeneration: null },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(CredentialError);
    expect((caught as CredentialError).code).toBe('vault_generation_changed');
    expect(loadCredential('fireflies', dir)?.accessToken).toBe(joinDash('fixture', 'ff', '0001'));

    expect(await deleteCredentialAsync('fireflies', { gbrainHome: dir, expectedGeneration: 1 })).toBe(true);
    expect(loadCredential('fireflies', dir)).toBeNull();
  });

  test('cross-process sync saveCredential and async saveCredentialAsync serialize cleanly', async () => {
    const workerScript = join(dir, 'conn-worker.ts');
    writeFileSync(
      workerScript,
      `import { saveCredential } from ${JSON.stringify(join(REPO, 'src/core/connectors/credentials.ts'))};
const [home, id] = process.argv.slice(2);
for (let i = 0; i < 6; i++) {
  saveCredential({
    provider: 'fireflies',
    strategy: 'api-token',
    accessToken: ['fixture', 'cli', id, i].join('-'),
    savedAt: new Date().toISOString(),
  }, home);
}
`,
    );

    const procs = [
      Bun.spawn(['bun', workerScript, dir, 'a'], { stderr: 'pipe' }),
      Bun.spawn(['bun', workerScript, dir, 'b'], { stderr: 'pipe' }),
    ];
    children.push(...procs);

    const asyncWrites = Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        saveCredentialAsync(
          {
            provider: 'fireflies',
            strategy: 'api-token',
            accessToken: joinDash('fixture', 'web', String(i)),
            savedAt: new Date().toISOString(),
          },
          { gbrainHome: dir },
        ),
      ),
    );

    const [exitCodes] = await Promise.all([
      Promise.all(procs.map((p) => p.exited)),
      asyncWrites,
    ]);
    expect(exitCodes).toEqual([0, 0]);
    const finalCred = loadCredential('fireflies', dir);
    expect(finalCred).not.toBeNull();
    expect(finalCred!.provider).toBe('fireflies');
    expect(readdirSync(connectorsDir(dir))).toEqual(['fireflies.json']);
  }, 30_000);

  test('connector grantGeneration stays monotonic across delete and recreate so stale CAS fails', async () => {
    const first = await commitConnectorCredentialAsync(
      {
        provider: 'slack',
        strategy: 'api-token',
        accessToken: joinDash('xoxb', 'gen', '0001'),
        savedAt: new Date().toISOString(),
      },
      { gbrainHome: dir, expectedGeneration: null },
    );
    expect(first.grantGeneration).toBe(1);

    expect(await deleteCredentialAsync('slack', { gbrainHome: dir, expectedGeneration: 1 })).toBe(true);
    expect(loadCredential('slack', dir)).toBeNull();

    const recreated = await commitConnectorCredentialAsync(
      {
        provider: 'slack',
        strategy: 'api-token',
        accessToken: joinDash('xoxb', 'gen', '0002'),
        savedAt: new Date().toISOString(),
      },
      { gbrainHome: dir, expectedGeneration: null },
    );
    expect(recreated.grantGeneration).toBe(2);

    // Stale client from generation 1 must be rejected on both write and delete
    let writeErr: unknown = null;
    try {
      await commitConnectorCredentialAsync(
        {
          provider: 'slack',
          strategy: 'api-token',
          accessToken: joinDash('xoxb', 'stale', '0001'),
          savedAt: new Date().toISOString(),
        },
        { gbrainHome: dir, expectedGeneration: 1 },
      );
    } catch (e) {
      writeErr = e;
    }
    expect(writeErr).toBeInstanceOf(CredentialError);
    expect((writeErr as CredentialError).code).toBe('vault_generation_changed');

    let delErr: unknown = null;
    try {
      await deleteCredentialAsync('slack', { gbrainHome: dir, expectedGeneration: 1 });
    } catch (e) {
      delErr = e;
    }
    expect(delErr).toBeInstanceOf(CredentialError);
    expect((delErr as CredentialError).code).toBe('vault_generation_changed');

    // Sync delete + sync save also preserves monotonicity
    expect(deleteCredential('slack', dir)).toBe(true);
    saveCredential(
      {
        provider: 'slack',
        strategy: 'api-token',
        accessToken: joinDash('xoxb', 'gen', '0003'),
        savedAt: new Date().toISOString(),
      },
      dir,
    );
    expect(loadCredential('slack', dir)?.grantGeneration).toBe(3);
  });

  test('deleteCredential and deleteCredentialAsync return false on ENOENT but propagate unlink errors', async () => {
    expect(deleteCredential('fireflies', dir)).toBe(false);
    expect(await deleteCredentialAsync('fireflies', { gbrainHome: dir })).toBe(false);

    // Place a directory at the credential path so rmSync without recursive fails with EISDIR
    const target = credentialPath('fireflies', dir);
    mkdirSync(target, { recursive: true });
    expect(() => deleteCredential('fireflies', dir)).toThrow();
    await expect(deleteCredentialAsync('fireflies', { gbrainHome: dir })).rejects.toThrow();
  });
});

/** Starts a writer in its own process and stops it after it has read the old file, before it writes. */
async function pausedWriter(body: string): Promise<{ resume: () => Promise<{ code: number; stderr: string }> }> {
  const at = join(dir, 'paused');
  const gate = join(dir, 'go');
  const script = join(dir, 'paused-writer.ts');
  writeFileSync(script, `import { existsSync, writeFileSync } from 'node:fs';
import { FileVaultBackend } from ${JSON.stringify(join(REPO, 'src/core/creds/vault.ts'))};
import { deleteCredentialAsync, saveCredential } from ${JSON.stringify(join(REPO, 'src/core/connectors/credentials.ts'))};
const pause = () => {
  writeFileSync(${JSON.stringify(at)}, '');
  const end = Date.now() + 20_000;
  while (!existsSync(${JSON.stringify(gate)}) && Date.now() < end) Bun.sleepSync(5);
};
try {
${body}
} catch (e) { console.error((e as { code?: string }).code ?? String(e)); process.exit(1); }
`);
  const proc = Bun.spawn(['bun', script], { stderr: 'pipe' });
  children.push(proc);
  const end = Date.now() + 20_000;
  while (!existsSync(at)) {
    if (Date.now() > end || proc.exitCode !== null) throw new Error(`the writer never paused: ${await new Response(proc.stderr).text()}`);
    await Bun.sleep(5);
  }
  return {
    resume: async () => {
      writeFileSync(gate, '');
      const stderr = await new Response(proc.stderr).text();
      return { code: await proc.exited, stderr: stderr.trim() };
    },
  };
}

function ageLock(target: string): void {
  const old = new Date(Date.now() - 120_000);
  utimesSync(`${target}.lock`, old, old);
}

describe('a writer that slept past its lock', () => {
  test('does not undo keys saved and removed in the meantime', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const vault = new FileVaultBackend(vaultPath);
    await vault.put(makeVaultEntry('exa', 'default', 'fixture-old-exa'));
    await vault.put(makeVaultEntry('voyage', 'default', 'fixture-removed-voyage'));

    const sleeper = await pausedWriter(`  await new FileVaultBackend(${JSON.stringify(vaultPath)}).put({
    id: 'demo:late', provider: 'demo', kind: 'api_key', client_ref: 'byo', secret: { token: 'fixture-late' },
    meta: { account: 'late', connected_at: { toJSON() { pause(); return '2026-12-19T00:00:00.000Z'; } } as unknown as string },
  });`);
    ageLock(vaultPath);
    await vault.put(makeVaultEntry('exa', 'default', 'fixture-new-exa'));
    expect(await vault.delete('voyage:default')).toBe(true);
    const saved = readFileSync(vaultPath, 'utf8');

    const late = await sleeper.resume();
    expect({ exa: (await vault.get('exa:default'))?.secret.token, voyage: await vault.get('voyage:default') }).toEqual({ exa: 'fixture-new-exa', voyage: null });
    expect(readFileSync(vaultPath, 'utf8')).toBe(saved);
    expect(late).toEqual({ code: 1, stderr: 'vault_lock_busy' });
    expect(readdirSync(dir).sort()).toEqual(['credentials.json', 'go', 'paused', 'paused-writer.ts']);
    await vault.put(makeVaultEntry('demo', 'late', 'fixture-late'));
    expect(await vault.list()).toHaveLength(2);
  }, 60_000);

  test('saves a refreshed token on top of what was saved in the meantime', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const vault = new FileVaultBackend(vaultPath);
    await vault.upsertGrant({ entry: makeVaultEntry('google', 'alice@example.com', 'fixture-google') });

    const sleeper = await pausedWriter(`  let first = true;
  await new FileVaultBackend(${JSON.stringify(vaultPath)}).casUpdateTokens('google:alice@example.com', 1, {
    secret: { refresh_token: 'fixture-rotated' },
    meta: { last_refresh_ok_at: { toJSON() { if (first) pause(); first = false; return '2026-12-19T00:00:00.000Z'; } } as unknown as string },
  });`);
    ageLock(vaultPath);
    await vault.put(makeVaultEntry('exa', 'default', 'fixture-new-exa'));

    expect(await sleeper.resume()).toEqual({ code: 0, stderr: '' });
    expect((await vault.get('google:alice@example.com'))?.secret.refresh_token).toBe('fixture-rotated');
    expect((await vault.get('exa:default'))?.secret.token).toBe('fixture-new-exa');
  }, 60_000);

  test('keeps a newer refresh of the same account', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const vault = new FileVaultBackend(vaultPath);
    await vault.upsertGrant({ entry: makeVaultEntry('google', 'alice@example.com', 'fixture-google') });

    const sleeper = await pausedWriter(`  let first = true;
  await new FileVaultBackend(${JSON.stringify(vaultPath)}).casUpdateTokens('google:alice@example.com', 1, {
    secret: { refresh_token: 'fixture-older-refresh' },
    meta: { last_refresh_ok_at: { toJSON() { if (first) pause(); first = false; return '2026-12-19T00:00:00.000Z'; } } as unknown as string },
  });`);
    ageLock(vaultPath);
    await vault.casUpdateTokens('google:alice@example.com', 1, { secret: { refresh_token: 'fixture-newer-refresh' }, meta: {} });

    expect(await sleeper.resume()).toEqual({ code: 0, stderr: '' });
    expect((await vault.get('google:alice@example.com'))?.secret.refresh_token).toBe('fixture-newer-refresh');
  }, 60_000);

  test('does not bring back a GitHub key its owner switched off', async () => {
    const vaultPath = join(dir, 'credentials.json');
    const vault = new FileVaultBackend(vaultPath);
    await vault.put(makeVaultEntry('github', 'default', 'fixture-github'));
    await vault.setProviderKeyUse('github:default', true);

    const sleeper = await pausedWriter(`  await new FileVaultBackend(${JSON.stringify(vaultPath)}).setGitHubSourceUse('notes', {
    private_repos: [], source_created_at: { toJSON() { pause(); return '2026-12-19T00:00:00.000Z'; } } as unknown as string,
  } as never);`);
    ageLock(vaultPath);
    await vault.setProviderKeyUse('github:default', false);

    const late = await sleeper.resume();
    const meta = (await vault.get('github:default'))?.meta;
    expect({ on: meta?.use_allowed_at, sources: meta?.github_sources }).toEqual({ on: undefined, sources: undefined });
    expect(late).toEqual({ code: 1, stderr: 'vault_lock_busy' });
  }, 60_000);

  test('does not replace a newer connector login', async () => {
    const target = credentialPath('slack', dir);
    const sleeper = await pausedWriter(`  saveCredential({ provider: 'slack', strategy: 'api-token', accessToken: 'fixture-late', savedAt: { toJSON() { pause(); return '2026-12-19T00:00:00.000Z'; } } as unknown as string }, ${JSON.stringify(dir)});`);
    ageLock(target);
    await saveCredentialAsync({ provider: 'slack', strategy: 'api-token', accessToken: 'fixture-new', savedAt: '2026-12-19T00:01:00.000Z' }, { gbrainHome: dir });

    const late = await sleeper.resume();
    expect(loadCredential('slack', dir)?.accessToken).toBe('fixture-new');
    expect(late).toEqual({ code: 1, stderr: 'vault_lock_busy' });
  }, 60_000);

  test('does not delete a newer connector login', async () => {
    const target = credentialPath('slack', dir);
    const old = { provider: 'slack' as const, strategy: 'api-token' as const, accessToken: 'fixture-old', savedAt: '2026-12-19T00:00:00.000Z' };
    await saveCredentialAsync(old, { gbrainHome: dir });
    const sleeper = await pausedWriter(`  await deleteCredentialAsync('slack', { gbrainHome: ${JSON.stringify(dir)}, get expectedGeneration() { pause(); return 1; } });`);
    ageLock(target);
    await saveCredentialAsync({ ...old, accessToken: 'fixture-new' }, { gbrainHome: dir });

    const late = await sleeper.resume();
    expect(loadCredential('slack', dir)?.accessToken).toBe('fixture-new');
    expect(late).toEqual({ code: 1, stderr: 'vault_lock_busy' });
  }, 60_000);

  test('a login saved during a paused delete gets a new generation and stays', async () => {
    const target = credentialPath('slack', dir);
    const login = { provider: 'slack' as const, strategy: 'api-token' as const, accessToken: 'fixture-one', savedAt: '2026-12-19T00:00:00.000Z' };
    await saveCredentialAsync(login, { gbrainHome: dir });
    const sleeper = await pausedWriter(`  let reads = 0;
  await deleteCredentialAsync('slack', { get gbrainHome() { if (++reads === 5) pause(); return ${JSON.stringify(dir)}; } });`);
    ageLock(target);
    await saveCredentialAsync({ ...login, accessToken: 'fixture-two' }, { gbrainHome: dir });

    const late = await sleeper.resume();
    expect(loadCredential('slack', dir)).toMatchObject({ accessToken: 'fixture-two', grantGeneration: 2 });
    expect(late).toEqual({ code: 1, stderr: 'vault_lock_busy' });
    expect(await deleteCredentialAsync('slack', { gbrainHome: dir })).toBe(true);
    await saveCredentialAsync(login, { gbrainHome: dir });
    expect(loadCredential('slack', dir)?.grantGeneration).toBe(3);
  }, 60_000);
});
