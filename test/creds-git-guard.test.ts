/** A saved key is never written where a commit would pick it up (creds/git-guard.ts). Made-up keys, throwaway repositories. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialPath, loadCredential, saveCredentialAsync } from '../src/core/connectors/credentials.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { gitChildEnv } from '../src/core/git-env.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY = 'fake-git-guard-key-0000000000000000';
let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'creds-git-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env: gitChildEnv(), encoding: 'utf8' });
const vault = () => new FileVaultBackend(join(root, '.gbrain', 'credentials.json'));
const entry = (token: string): CredentialEntry => ({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: 'default', connected_at: '2026-12-22T00:00:00.000Z' } });
const save = (token = KEY) => vault().upsertGrant({ entry: entry(token) });

describe('saving a key inside a Git checkout', () => {
  test('a first save in a home with no config writes the ignore file, so `git add -A` leaves the key out', async () => {
    git('init', '-q');
    await save();
    await saveCredentialAsync({ provider: 'slack', strategy: 'api-token', accessToken: KEY, savedAt: '2026-12-22T00:00:00.000Z' }, { gbrainHome: root });
    expect(readFileSync(join(root, '.gbrain', '.gitignore'), 'utf8')).toBe('*\n');
    writeFileSync(join(root, 'note.md'), 'hello');
    git('add', '-A', '--', '.');
    git('commit', '-qm', 'sync');
    expect(git('ls-files').trim()).toBe('note.md');
  });

  test('a key file Git already tracks refuses the save and keeps what was there', async () => {
    git('init', '-q');
    mkdirSync(join(root, '.gbrain'));
    const before = '{"version":1,"clients":[],"credentials":{}}';
    writeFileSync(join(root, '.gbrain', 'credentials.json'), before);
    git('add', '-A');
    git('commit', '-qm', 'oops');
    const error = await save().then(() => null, e => e);
    expect(error?.code).toBe('vault_tracked_by_git');
    expect(String(error.message)).not.toContain(KEY);
    expect(JSON.stringify(error.toJSON())).toContain('git rm --cached');
    expect(readFileSync(join(root, '.gbrain', 'credentials.json'), 'utf8')).toBe(before);

    git('rm', '-q', '--cached', '.gbrain/credentials.json');
    git('commit', '-qm', 'untrack');
    await save();
    expect(git('status', '--porcelain', '-uall')).not.toContain('credentials.json');
  });

  test('an ignore file the owner wrote that leaves the key out refuses the save and is not overwritten', async () => {
    git('init', '-q');
    mkdirSync(join(root, '.gbrain'));
    writeFileSync(join(root, '.gbrain', '.gitignore'), 'brain.db\n');
    await expect(save()).rejects.toMatchObject({ code: 'vault_tracked_by_git' });
    await expect(saveCredentialAsync({ provider: 'slack', strategy: 'api-token', accessToken: KEY, savedAt: 'x' }, { gbrainHome: root })).rejects.toMatchObject({ code: 'vault_tracked_by_git' });
    expect(existsSync(join(root, '.gbrain', 'credentials.json'))).toBe(false);
    expect(loadCredential('slack', root)).toBeNull();
    expect(existsSync(credentialPath('slack', root))).toBe(false);
    expect(readFileSync(join(root, '.gbrain', '.gitignore'), 'utf8')).toBe('brain.db\n');
  });

  test('a home linked into a dotfiles repository is checked where it really lives', async () => {
    const dotfiles = join(root, 'dotfiles');
    mkdirSync(join(dotfiles, 'gbrain'), { recursive: true });
    execFileSync('git', ['-C', dotfiles, 'init', '-q'], { env: gitChildEnv() });
    writeFileSync(join(dotfiles, 'gbrain', '.gitignore'), 'nothing\n');
    symlinkSync(join(dotfiles, 'gbrain'), join(root, '.gbrain'));
    await expect(save()).rejects.toMatchObject({ code: 'vault_tracked_by_git' });
  });

  test('removing a key and refreshing a token still work when Git tracks the file', async () => {
    await save();
    git('init', '-q');
    git('add', '-f', '.gbrain/credentials.json');
    await vault().casUpdateTokens('openai:default', 1, { secret: {}, meta: { last_used_at: '2026-12-22T01:00:00.000Z' } });
    expect(await vault().delete('openai:default')).toBe(true);
  });

  test('outside a checkout the save needs no Git', async () => {
    await save();
    expect((await vault().get('openai:default'))?.secret.token).toBe(KEY);
  });

  test('a checkout Git cannot answer for refuses the save, and a machine with no Git does not', async () => {
    writeFileSync(join(root, '.git'), 'gitdir: /nonexistent/worktree\n');
    await expect(save()).rejects.toMatchObject({ code: 'vault_tracked_by_git' });
    expect(existsSync(join(root, '.gbrain', 'credentials.json'))).toBe(false);
    await withEnv({ PATH: '/nonexistent' }, () => save());
    expect((await vault().get('openai:default'))?.secret.token).toBe(KEY);
  });
});
