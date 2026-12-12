import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { LiveConsumerRecord, ManagedServerRecord, PluginStateFile, ProfileKeyRecord } from './types.js';

export function resolveGbrainHome(raw?: string, homeDir = homedir()): string {
  const path = raw?.trim();
  if (!path) return homeDir;
  if (path.includes('\0') || path.split(/[\\/]/).includes('..')) {
    throw new Error('GBRAIN_HOME must not contain NUL or ".." segments.');
  }
  const expanded = path === '~' || path.startsWith('~/') ? join(homeDir, path.slice(1)) : path;
  if (!isAbsolute(expanded)) throw new Error('GBRAIN_HOME must be an absolute path.');
  return expanded;
}

export function resolveBrainDir(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  return join(resolveGbrainHome(env.GBRAIN_HOME, homeDir), '.gbrain');
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function profileKeyForConfigPath(configPath: string): string {
  try {
    return sha256Hex(realpathSync(configPath));
  } catch (error) {
    if (!missing(error)) throw error;
    return sha256Hex(resolve(configPath));
  }
}

export const profileShortHash = (profileKey: string): string => profileKey.slice(0, 8);
export const stateFilePathForBrain = (brainDir: string): string => join(brainDir, 'serve', 'openclaw-plugin-state.json');
export const adminTokenPathForBrain = (brainDir: string): string => join(brainDir, 'serve', 'admin-token');
export const exposeReceiptPathForBrain = (brainDir: string): string => join(brainDir, 'serve', 'expose.json');
export const managedBinaryPathForBrain = (brainDir: string): string => join(brainDir, 'bin', 'gbrain');

export function readSecureFile(filePath: string, opts: { checkMode0600?: boolean; maxBytes?: number } = {}): string {
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Expected a regular file.');
    if (process.getuid && stat.uid !== process.getuid()) throw new Error('Expected a file owned by the current user.');
    if (process.platform !== 'win32' && opts.checkMode0600 && (stat.mode & 0o077) !== 0) {
      throw new Error('Expected a private file (mode 0600).');
    }
    if (stat.size > maxBytes) throw new Error('File exceeds size limit.');
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) throw new Error('File changed while reading.');
    return data.toString('utf8', 0, offset);
  } finally {
    closeSync(fd);
  }
}

function checkedState(data: PluginStateFile): PluginStateFile {
  const invalid = new Error('Invalid GBrain plugin state; refusing to overwrite it.');
  if (data?.schemaVersion !== 1 || !data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)) {
    throw invalid;
  }
  const profiles: PluginStateFile['profiles'] = {};
  for (const [key, record] of Object.entries(data.profiles)) {
    if (!record || !/^[a-f0-9]{64}$/.test(key) || record.profileKey !== key) throw invalid;
    const { profileKey, openclawConfigPath, keyId, keyName, url, tokenSha256, previousTokenSha256, previousUrl, status, updatedAt } = record;
    if (![openclawConfigPath, keyId, keyName, url, tokenSha256, status, updatedAt].every(v => typeof v === 'string') ||
        !/^[a-f0-9]{64}$/.test(tokenSha256) || !['pending', 'active', 'revoked'].includes(status)) throw invalid;
    if (previousTokenSha256 !== undefined && (typeof previousTokenSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(previousTokenSha256))) {
      throw invalid;
    }
    if (previousUrl !== undefined && typeof previousUrl !== 'string') {
      throw invalid;
    }
    profiles[key] = {
      profileKey,
      openclawConfigPath,
      keyId,
      keyName,
      url,
      tokenSha256,
      ...(previousTokenSha256 ? { previousTokenSha256 } : {}),
      ...(previousUrl ? { previousUrl } : {}),
      status,
      updatedAt,
    };
  }
  let consumers: Record<string, LiveConsumerRecord> | undefined;
  if (data.consumers !== undefined) {
    if (!data.consumers || typeof data.consumers !== 'object' || Array.isArray(data.consumers)) throw invalid;
    const nextConsumers: Record<string, LiveConsumerRecord> = {};
    for (const [cid, rec] of Object.entries(data.consumers)) {
      if (!rec || !cid || rec.consumerId !== cid) throw invalid;
      if (typeof rec.profileKey !== 'string' || !/^[a-f0-9]{64}$/.test(rec.profileKey)) throw invalid;
      if (typeof rec.url !== 'string' || typeof rec.updatedAt !== 'string') throw invalid;
      if (typeof rec.pid !== 'number' || !Number.isInteger(rec.pid) || rec.pid <= 0) throw invalid;
      if (rec.procStartTime !== undefined && typeof rec.procStartTime !== 'string') throw invalid;
      nextConsumers[cid] = {
        consumerId: rec.consumerId,
        profileKey: rec.profileKey,
        url: rec.url,
        pid: rec.pid,
        ...(rec.procStartTime ? { procStartTime: rec.procStartTime } : {}),
        updatedAt: rec.updatedAt,
      };
    }
    if (Object.keys(nextConsumers).length > 0) consumers = nextConsumers;
  }
  let managedServer: ManagedServerRecord | undefined;
  if (data.managedServer !== undefined) {
    const s = data.managedServer;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw invalid;
    if (typeof s.pid !== 'number' || !Number.isInteger(s.pid) || s.pid <= 0) throw invalid;
    if (s.pgid !== undefined && (typeof s.pgid !== 'number' || !Number.isInteger(s.pgid) || s.pgid <= 0)) throw invalid;
    if (s.procStartTime !== undefined && typeof s.procStartTime !== 'string') throw invalid;
    if (typeof s.url !== 'string' || typeof s.updatedAt !== 'string') throw invalid;
    if (s.mode !== 'wrapper' && s.mode !== 'direct') throw invalid;
    if (s.wrapperPath !== undefined && typeof s.wrapperPath !== 'string') throw invalid;
    managedServer = {
      pid: s.pid,
      ...(s.pgid ? { pgid: s.pgid } : {}),
      ...(s.procStartTime ? { procStartTime: s.procStartTime } : {}),
      url: s.url,
      mode: s.mode,
      ...(s.wrapperPath ? { wrapperPath: s.wrapperPath } : {}),
      updatedAt: s.updatedAt,
    };
  }
  return {
    schemaVersion: 1,
    profiles,
    ...(consumers ? { consumers } : {}),
    ...(managedServer ? { managedServer } : {}),
  };
}

export function readPluginStateFile(statePath: string): PluginStateFile {
  let raw: string;
  try {
    raw = readSecureFile(statePath, { checkMode0600: false });
  } catch (error) {
    if (!missing(error)) throw error;
    return { schemaVersion: 1, profiles: {} };
  }
  try {
    return checkedState(JSON.parse(raw));
  } catch {
    throw new Error('Invalid GBrain plugin state; refusing to overwrite it.');
  }
}

export function writePluginStateFile(statePath: string, data: PluginStateFile): void {
  const text = JSON.stringify(checkedState(data), null, 2) + '\n';
  mkdirSync(dirname(statePath), { mode: 0o700, recursive: true });
  const temp = `${statePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, 0o600);
    if (lstatSync(statePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing to replace a symlink at the plugin state path.');
    }
    renameSync(temp, statePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

const STATE_LOCK_STALE_MS = 30_000;
const STATE_LOCK_TIMEOUT_MS = 5_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback busy-wait */ }
  }
}

function withStateLock<T>(statePath: string, fn: () => T): T {
  mkdirSync(dirname(statePath), { mode: 0o700, recursive: true });
  const lockPath = `${statePath}.lock`;
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  let lockFd: number | null = null;
  while (lockFd === null) {
    try {
      lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > STATE_LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for GBrain plugin state lock.');
      }
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(lockFd); } catch { /* ignore */ }
    try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
  }
}

export function upsertProfileState(statePath: string, record: ProfileKeyRecord): PluginStateFile {
  return withStateLock(statePath, () => {
    const data = readPluginStateFile(statePath);
    data.profiles[record.profileKey] = record;
    writePluginStateFile(statePath, data);
    return data;
  });
}

export function deleteProfileState(statePath: string, profileKey: string, expectedKeyId?: string): PluginStateFile {
  return withStateLock(statePath, () => {
    const data = readPluginStateFile(statePath);
    const existing = data.profiles[profileKey];
    if (existing && (!expectedKeyId || existing.keyId === expectedKeyId)) {
      delete data.profiles[profileKey];
      writePluginStateFile(statePath, data);
    }
    return data;
  });
}

export function readProcessIdentity(pid: number): { alive: boolean; startTime?: string } {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false };
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen !== -1) {
        const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
        const procState = fields[0];
        if (procState === 'Z' || procState === 'X' || procState === 'x') return { alive: false };
        const startTime = fields[19];
        return { alive: true, ...(startTime ? { startTime } : {}) };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return { alive: false };
    }
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { alive: false };
    if (code !== 'EPERM') return { alive: false };
  }
  if (process.platform === 'darwin') {
    try {
      const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        shell: false,
        timeout: 2_000,
      });
      const startTime = (r.stdout ?? '').trim();
      if (r.status === 0 && startTime) return { alive: true, startTime };
    } catch {
      // Ignore ps errors and treat process as alive without startTime
    }
  }
  return { alive: true };
}

export function isConsumerRecordAlive(record: LiveConsumerRecord): boolean {
  const id = readProcessIdentity(record.pid);
  if (!id.alive) return false;
  if (record.procStartTime && id.startTime && record.procStartTime !== id.startTime) return false;
  return true;
}

export function matchesManagedServerProcess(record: ManagedServerRecord): boolean {
  if (!record.procStartTime) return false;
  const id = readProcessIdentity(record.pid);
  if (!id.alive || !id.startTime) return false;
  return id.startTime === record.procStartTime;
}

export function registerManagedServer(statePath: string, server: ManagedServerRecord): PluginStateFile {
  return withStateLock(statePath, () => {
    const data = readPluginStateFile(statePath);
    data.managedServer = server;
    writePluginStateFile(statePath, data);
    return data;
  });
}

export function clearManagedServerIfPid(statePath: string, pid: number): PluginStateFile {
  return withStateLock(statePath, () => {
    const data = readPluginStateFile(statePath);
    if (data.managedServer?.pid === pid) {
      delete data.managedServer;
      writePluginStateFile(statePath, data);
    }
    return data;
  });
}

export function registerLiveConsumer(statePath: string, consumer: LiveConsumerRecord): PluginStateFile {
  return withStateLock(statePath, () => {
    const data = readPluginStateFile(statePath);
    const live: Record<string, LiveConsumerRecord> = {};
    for (const [cid, rec] of Object.entries(data.consumers ?? {})) {
      if (cid !== consumer.consumerId && isConsumerRecordAlive(rec)) {
        live[cid] = rec;
      }
    }
    live[consumer.consumerId] = consumer;
    data.consumers = live;
    writePluginStateFile(statePath, data);
    return data;
  });
}

export function unregisterLiveConsumerAndDecideShutdown(
  statePath: string,
  opts: { consumerId: string; url: string; ownedChildPid?: number },
): { remainingLiveConsumers: number; serverToStop: ManagedServerRecord | null } {
  return withStateLock(statePath, () => {
    const data = readPluginStateFile(statePath);
    const live: Record<string, LiveConsumerRecord> = {};
    for (const [cid, rec] of Object.entries(data.consumers ?? {})) {
      if (cid !== opts.consumerId && isConsumerRecordAlive(rec)) {
        live[cid] = rec;
      }
    }
    if (Object.keys(live).length > 0) {
      data.consumers = live;
    } else {
      delete data.consumers;
    }
    const remainingForUrl = Object.values(live).filter((c) => c.url === opts.url).length;
    let serverToStop: ManagedServerRecord | null = null;
    if (remainingForUrl === 0 && data.managedServer) {
      const matchesOwned = opts.ownedChildPid !== undefined && data.managedServer.pid === opts.ownedChildPid;
      if (matchesOwned || (data.managedServer.mode === 'wrapper' && data.managedServer.url === opts.url)) {
        serverToStop = data.managedServer;
        delete data.managedServer;
      }
    }
    writePluginStateFile(statePath, data);
    return { remainingLiveConsumers: remainingForUrl, serverToStop };
  });
}
