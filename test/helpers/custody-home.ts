/** One throwaway "machine" per test: its own home, gbrain home and machine-key folder, and commands run through the real CLI entry. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCustody, type CustodyDeps } from '../../src/commands/custody.ts';
import { aroundValue, finishDocument, newDocumentText } from '../../src/core/custody/document.ts';
import { authKeyOf, newIdentity, recipientOf, recoveryIdOf, sealEnvelope } from '../../src/core/custody/envelope.ts';
import type { StoreTarget } from '../../src/core/custody/bundle.ts';
import { _resetCliExitVerdictForTests } from '../../src/core/cli-force-exit.ts';
import type { StorageBackend } from '../../src/core/storage.ts';
import { withEnv } from './with-env.ts';

export interface Answer { exit: number; json: any; out: string; err: string }
export interface Machine {
  root: string; home: string; gbrain: string; custody: string; creds: string; keys: string; env: Record<string, string | undefined>;
  run: (args: string[], deps?: CustodyDeps) => Promise<Answer>;
  text: (args: string[], deps?: CustodyDeps) => Promise<Answer>;
  init: () => Promise<{ key: string; keyFile: string; recoveryId: string }>;
  state: () => any;
  saved: string[];
}

const roots: string[] = [];
export const cleanMachines = (): void => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); secrets.clear(); };
/** Every value and key that a test handed over, in every shape a leak could take. No command may ever print one. */
const secrets = new Map<string, string[]>();
function neverPrinted(value: Uint8Array): void {
  const text = Buffer.from(value).toString('latin1').trim();
  if (value.length <= 64 * 1024 && !secrets.has(text)) secrets.set(text, shapesOf(Buffer.from(text, 'latin1')).map(shape => shape.toString('latin1')));
}
/** Everything any machine printed since the last reset, for the leak checks. */
export const printed: string[] = [];

export function machine(): Machine {
  const root = mkdtempSync(join(tmpdir(), 'custody-machine-')); roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  const env = {
    HOME: home, GBRAIN_HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GBRAIN_AUDIT_DIR: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CI: undefined,
    CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, CODEX_SANDBOX: undefined, CODEX_CI: undefined, OPENCODE: undefined, OPENCODE_PID: undefined,
  };
  const call = async (args: string[], deps: CustodyDeps = {}): Promise<Answer> => {
    let out = '', err = '';
    const exit = await withEnv(env, () => runCustody(args, { person: false, target: null, openEngine: null, ...deps, stdout: text => { out += text; }, stderr: text => { err += text; } }));
    // The command's own exit code would otherwise become the one of the test run.
    _resetCliExitVerdictForTests(); process.exitCode = 0;
    printed.push(out, err);
    const all = Buffer.from(out + err).toString('latin1');
    for (const shapes of secrets.values()) if (shapes.some(shape => all.includes(shape))) throw new Error(`gbrain custody ${args[0]} printed a value or a key`);
    return { exit, out, err, json: args.includes('--json') ? JSON.parse(out) : null };
  };
  const self: Machine = {
    root, home, gbrain: join(home, '.gbrain'), custody: join(home, '.gbrain', 'custody'), creds: join(home, '.gbrain', 'creds'), keys: join(home, '.config', 'gbrain-machine-key'), env, saved: [],
    run: (args, deps) => call([...args, '--json'], deps), text: call,
    init: async () => {
      const keyFile = join(root, 'recovery.key');
      const done = await self.run(['init', '--recovery-out', keyFile]);
      if (done.exit !== 0) throw new Error(`init failed: ${done.out}`);
      for (const file of [keyFile, ...readdirSync(self.keys).map(name => join(self.keys, name))]) neverPrinted(readFileSync(file));
      return { key: readFileSync(keyFile, 'utf8').trim(), keyFile, recoveryId: done.json.recovery_id };
    },
    state: () => JSON.parse(readFileSync(join(home, '.gbrain', 'custody', 'state.json'), 'utf8')),
  };
  return self;
}

/** The owner at a terminal, who answers every question with yes. */
export const owner: CustodyDeps = { person: true, ask: async () => 'yes' };
export const piped = (value: string | Uint8Array): CustodyDeps => { neverPrinted(Buffer.from(value as Uint8Array)); return { stdin: async () => Buffer.from(value as Uint8Array) }; };

/** Every path under a folder with its kind, mode and content digest. */
export function tree(root: string): string {
  const rows: string[] = [];
  const walk = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) { rows.push(`d ${(stat.mode & 0o777).toString(8)} ${path}`); for (const name of readdirSync(path).sort()) walk(join(path, name)); }
    else rows.push(`f ${(stat.mode & 0o777).toString(8)} ${createHash('sha256').update(stat.isFile() ? readFileSync(path) : path).digest('hex')} ${path}`);
  };
  if (existsSync(root)) walk(root);
  return rows.filter(row => !row.endsWith('custody.lock')).join('\n');
}

/** Storage in memory, with the faults that the contract asks about. */
export function memoryStorage(options: { remote?: boolean } = {}): { target: StoreTarget; objects: Map<string, Buffer>; fault: { upload?: boolean; download?: boolean; change?: boolean; hide?: boolean; list?: boolean }; calls: string[]; before?: () => Promise<void> } {
  const objects = new Map<string, Buffer>();
  const made = { objects, fault: {} as any, calls: [] as string[], target: null as unknown as StoreTarget, before: undefined as undefined | (() => Promise<void>) };
  const storage: Partial<StorageBackend> = {
    upload: async (path, data) => { made.calls.push(`upload ${path}`); const hook = made.before; made.before = undefined; await hook?.(); if (made.fault.upload) throw new Error('stub'); objects.set(path, Buffer.from(data)); },
    download: async path => { made.calls.push(`download ${path}`); const found = objects.get(path); if (!found || made.fault.download) throw new Error('stub'); return made.fault.change ? Buffer.concat([found, Buffer.from('x')]) : Buffer.from(found); },
    list: async () => { made.calls.push('list'); if (made.fault.list) throw new Error('stub'); return made.fault.hide ? [] : [...objects.keys()]; },
  };
  made.target = { storage: storage as StorageBackend, destination: 's3:stub.example/bucket', remote: options.remote ?? true };
  return made;
}

/** Storage that counts as remote and that a child process can open too. */
export function folderStorage(folder: string): StoreTarget {
  const at = (path: string): string => join(folder, encodeURIComponent(path));
  mkdirSync(folder, { recursive: true });
  return {
    destination: 's3:stub.example/folder', remote: true,
    storage: { upload: async (path: string, data: Buffer) => writeFileSync(at(path), data), download: async (path: string) => readFileSync(at(path)), list: async () => readdirSync(folder).map(decodeURIComponent) } as unknown as StorageBackend,
  };
}

export const hasSshKeygen = spawnSync('ssh-keygen', ['-?']).error === undefined;
export function sshKey(folder: string, args: string[], passphrase = ''): Buffer {
  const path = join(folder, `k${readdirSync(folder).length}`);
  const made = spawnSync('ssh-keygen', ['-q', '-N', passphrase, '-C', '', '-f', path, ...args]);
  if (made.status !== 0) throw new Error(String(made.stderr));
  return readFileSync(path);
}

/** Every shape a value could take in a leak: raw, base64 at each alignment, base64url, hex, JSON and URL text, and each line on its own. */
export function shapesOf(value: Uint8Array): Buffer[] {
  const bytes = Buffer.from(value);
  const aligned = [0, 1, 2].map(skip => bytes.subarray(skip, skip + Math.floor((bytes.length - skip) / 3) * 3).toString('base64'));
  const text = bytes.toString('latin1');
  const lines = text.split(/\r?\n/).filter(line => line.length >= 24 && !line.startsWith('-----'));
  return [bytes, ...[...aligned, ...aligned.map(item => item.replace(/\+/g, '-').replace(/\//g, '_')), bytes.toString('hex'), bytes.toString('hex').toUpperCase(), JSON.stringify(text).slice(1, -1), encodeURIComponent(text), ...lines].map(item => Buffer.from(item, 'latin1'))].filter(item => item.length >= 16);
}
export function findLeaks(root: string, values: Uint8Array[], allowed: string[] = []): string[] {
  const shapes = values.flatMap(shapesOf);
  const found: string[] = [];
  const walk = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) { for (const name of readdirSync(path)) walk(join(path, name)); return; }
    if (!stat.isFile() || allowed.includes(path)) return;
    const bytes = readFileSync(path);
    if (shapes.some(shape => bytes.includes(shape))) found.push(path);
  };
  walk(root);
  return found;
}

/** A genuine bundle with chosen contents, made with the keys that a machine would use. */
export async function bundleOf(key: string, items: Array<{ id: string; value: string | Uint8Array; version: string; role?: string; type?: string; path?: string; backup?: false; text?: string }>, more: Record<string, unknown> = {}, change: (entries: any[]) => any[] = same => same): Promise<{ bytes: Buffer; sealed: Buffer[] }> {
  const authKey = authKeyOf(key), recipient = await recipientOf(key), second = await recipientOf(await newIdentity());
  const at = '2026-12-01T00:00:00.000Z';
  const sealed: Buffer[] = [], entries: any[] = [];
  const origin = { status: 'local', bundle_id: null, bundle_sha256: null, source_origin_id: null, bundle_created_at: null, at };
  for (const item of items) {
    const value = Buffer.from(item.value as Uint8Array), points = { vault_ref: 'source:\n  vault: synthetic\n', harness_grant: 'source:\n  harness: openclaw\n  grant: synthetic\n' }[item.type ?? ''], reference = points !== undefined;
    const document = finishDocument(`${newDocumentText({ id: item.id, type: (item.type ?? 'secret_file') as 'secret_file', remote: item.type === 'rclone_config' ? 'synthetic' : null, path: item.path ?? null })}${points ?? ''}${item.backup === false ? 'backup: false\n' : ''}`, reference ? {} : { value }, { version_id: item.version, filename: null, size: value.length, created_at: at, updated_at: at });
    const text = item.text ? document.text.replace(/^type: /m, `${item.text}\ntype: `) : document.text;
    sealed.push(await sealEnvelope('credential', Buffer.from(text), authKey, [second, recipient]));
    entries.push({ id: item.id, version_id: item.version, role: item.role ?? 'current', from: origin, type: document.descriptor.type, path: document.descriptor.path, value_b64: reference ? null : value.toString('base64'), ...aroundValue(text) });
  }
  const body = {
    version: 1, bundle_id: 'cb_00000000000000bb', recovery_id: recoveryIdOf(recipient), created_at: at, origin_id: 'om_00000000000000cc', partial: false, omitted: [], excluded: [], reconnect: { creds_sign_ins: 0 },
    entries: change(entries), ...more,
  };
  return { bytes: await sealEnvelope('bundle', Buffer.from(JSON.stringify(body)), authKey, [recipient]), sealed };
}
