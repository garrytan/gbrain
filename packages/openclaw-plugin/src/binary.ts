import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, chmodSync, constants, mkdirSync, mkdtempSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { managedBinaryPathForBrain } from './state.js';
import type { PluginLogger, ResolvedBinary } from './types.js';

export const RELEASE_BUILDER_ID = 'https://github.com/garrytan/gbrain/.github/workflows/release.yml@refs/heads/master';
export const DEFAULT_RELEASES_URL = 'https://github.com/garrytan/gbrain/releases';
export const DEFAULT_STABLE_URL = 'https://raw.githubusercontent.com/garrytan/gbrain/stable';
export const DEFAULT_STABLE_RECORD_URL = 'https://raw.githubusercontent.com/garrytan/gbrain/stable-record/stable.json';
export const DEFAULT_ATTESTATION_API = 'https://api.github.com/repos/garrytan/gbrain/attestations';
export const DEFAULT_DOWNLOAD_ALLOWED_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
export const MAX_BINARY_BYTES = 512 * 1024 * 1024;
export const VERSION_RE = /^\d+\.\d+\.\d+\.\d+$/;

interface PlatformOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  isRosetta?: () => boolean;
  isMusl?: () => boolean;
}

export interface ResolveBinaryOptions extends PlatformOptions {
  configBinaryPath?: string | null;
  brainDir: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  logger?: PluginLogger;
  fetchImpl?: typeof fetch;
  probeVersion?: (binPath: string, env: NodeJS.ProcessEnv) => string | null;
  allowDownload?: boolean;
}

function translated(): boolean {
  const result = spawnSync('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated'], {
    shell: false, encoding: 'utf8', timeout: 3000,
  });
  return result.status === 0 && result.stdout.trim() === '1';
}

function musl(): boolean {
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

export function detectReleaseAsset(opts: PlatformOptions = {}):
  | { ok: true; asset: 'gbrain-darwin-arm64' | 'gbrain-linux-x64' }
  | { ok: false; code: 'unsupported_platform' | 'musl_unsupported'; reason: string } {
  const { platform = process.platform, arch = process.arch } = opts;
  if (platform === 'darwin' && (arch === 'arm64' || (arch === 'x64' && (opts.isRosetta ?? translated)()))) {
    return { ok: true, asset: 'gbrain-darwin-arm64' };
  }
  const reason = `No release binary for ${platform}-${arch}. Install a compatible GBrain manually and set binaryPath.`;
  if (platform === 'linux' && arch === 'x64') {
    if ((opts.isMusl ?? musl)()) return { ok: false, code: 'musl_unsupported', reason: `Linux requires glibc. ${reason}` };
    return { ok: true, asset: 'gbrain-linux-x64' };
  }
  return { ok: false, code: 'unsupported_platform', reason };
}

interface Attestation {
  subjects: Array<{ name: string; sha256: string }>;
  builderId: string;
}

export function parseAttestationBundle(bundle: unknown): Attestation | null {
  const payload = (bundle as { dsseEnvelope?: { payload?: unknown } })?.dsseEnvelope?.payload;
  if (typeof payload !== 'string' || !payload) return null;
  try {
    const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    if (typeof statement?.predicateType !== 'string' || !statement.predicateType.includes('slsa.dev/provenance')) return null;
    const builderId = statement.predicate?.runDetails?.builder?.id;
    if (typeof builderId !== 'string' || !builderId || !Array.isArray(statement.subject)) return null;
    const subjects: Attestation['subjects'] = [];
    for (const subject of statement.subject) {
      const sha256 = subject?.digest?.sha256;
      if (typeof subject?.name === 'string' && typeof sha256 === 'string' && sha256) {
        subjects.push({ name: subject.name, sha256 });
      }
    }
    return subjects.length ? { subjects, builderId } : null;
  } catch {
    return null;
  }
}

export function verifyAttestationsForAsset(
  attestations: Attestation[], asset: string, actualSha256: string, expectedBuilderId = RELEASE_BUILDER_ID,
): boolean {
  return attestations.some(({ builderId, subjects }) => builderId === expectedBuilderId &&
    subjects.some(({ name, sha256 }) => name === asset && sha256.toLowerCase() === actualSha256.toLowerCase()));
}

export function parseKnownBadRecord(rawJson: string): Set<string> {
  try {
    const record = JSON.parse(rawJson);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error();
    const values: unknown = record.known_bad === undefined ? [] : record.known_bad;
    if (!Array.isArray(values) || !values.every(v => typeof v === 'string')) throw new Error();
    return new Set(values.map(v => v.trim().replace(/^v/, '')));
  } catch {
    throw new Error('Invalid stable release record; refusing to install.');
  }
}

export function isKnownBadVersion(version: string, stableRecordJson: string): boolean {
  return parseKnownBadRecord(stableRecordJson).has(version.replace(/^v/, ''));
}

export function buildChildEnvWithBinaryPath(resolvedBinaryPath: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = dirname(resolvedBinaryPath);
  const path = baseEnv.PATH;
  return { ...baseEnv, PATH: !path ? dir : path.split(delimiter)[0] === dir ? path : `${dir}${delimiter}${path}` };
}

export function assertAllowedRedirectUrl(
  rawUrl: string, allowedHosts: ReadonlySet<string>, opts: { allowHttp?: boolean } = {},
): URL {
  const url = new URL(rawUrl);
  if (url.username || url.password) throw new Error('Credentials in download URLs are not allowed.');
  const localHttp = opts.allowHttp && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (!localHttp && url.protocol !== 'https:') throw new Error('Downloads require HTTPS.');
  if (!allowedHosts.has(url.hostname)) throw new Error('Download host is not allowed.');
  return url;
}

interface DownloadOptions {
  allowedHosts: ReadonlySet<string>;
  maxBytes?: number;
  stallTimeoutMs?: number;
  maxWallMs?: number;
  allowHttp?: boolean;
  fetchImpl?: typeof fetch;
  destPath: string;
}

export async function downloadWithRedirectAllowlist(
  url: string, opts: DownloadOptions,
): Promise<{ sha256: string; bytes: number }> {
  const { maxBytes = MAX_BINARY_BYTES, stallTimeoutMs = 60_000, maxWallMs = 1_800_000, fetchImpl = fetch } = opts;
  const controller = new AbortController();
  const wall = setTimeout(() => controller.abort(new Error('Download exceeded time limit.')), maxWallMs);
  const stall = setTimeout(() => controller.abort(new Error('Download stalled.')), stallTimeoutMs);
  let created = false;
  try {
    let current = assertAllowedRedirectUrl(url, opts.allowedHosts, opts);
    for (let hops = 0; ; hops++) {
      const response = await fetchImpl(current.href, { redirect: 'manual', signal: controller.signal });
      stall.refresh();
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || hops >= 5) throw new Error('Invalid or excessive download redirects.');
        current = assertAllowedRedirectUrl(new URL(location, current).href, opts.allowedHosts, opts);
        continue;
      }
      if (response.status !== 200 || !response.body) throw new Error(`Download failed (HTTP ${response.status}).`);
      if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Download exceeds size limit.');
      const hash = createHash('sha256');
      const file = await open(opts.destPath, 'wx', 0o600);
      created = true;
      let bytes = 0;
      try {
        const reader = response.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          controller.signal.throwIfAborted();
          if (done) break;
          stall.refresh();
          bytes += value.byteLength;
          if (bytes > maxBytes) throw new Error('Download exceeds size limit.');
          hash.update(value);
          await file.writeFile(value);
        }
      } finally {
        await file.close();
      }
      if (!bytes) throw new Error('Empty binary download.');
      return { sha256: hash.digest('hex'), bytes };
    }
  } catch (error) {
    if (created) rmSync(opts.destPath, { force: true });
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(stall);
    clearTimeout(wall);
    controller.abort();
  }
}

function endpoint(override: string | undefined, fallback: string): URL {
  const url = new URL(override || fallback);
  if (url.search || url.hash) throw new Error('Invalid release mirror URL.');
  return assertAllowedRedirectUrl(url.href, new Set([url.hostname]), { allowHttp: !!override });
}

async function verifyProvenance(api: URL, asset: string, digest: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  const token = api.origin === 'https://api.github.com' ? env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() : undefined;
  let rateLimited = false;
  for (const credential of token ? [token, null] : [null]) {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'gbrain-openclaw-plugin' };
    if (credential) headers.Authorization = `Bearer ${credential}`;
    const proofs: Attestation[] = [];
    try {
      const response = await fetchImpl(`${api.href.replace(/\/$/, '')}/sha256:${digest}`, {
        headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        rateLimited ||= response.status === 403 || response.status === 429;
        await response.body?.cancel();
        continue;
      }
      const data = await response.json() as { attestations?: { bundle?: unknown }[] };
      if (!Array.isArray(data?.attestations)) continue;
      for (const attestation of data.attestations) {
        const proof = parseAttestationBundle(attestation?.bundle);
        if (proof) proofs.push(proof);
      }
    } catch {
      continue;
    }
    if (!proofs.length) continue;
    if (verifyAttestationsForAsset(proofs, asset, digest)) return;
    throw new Error('provenance_failed: no matching release workflow attestation.');
  }
  if (rateLimited) throw new Error('provenance_rate_limited: wait and retry or configure a GitHub token.');
  throw new Error('provenance_unavailable: could not verify the release; nothing installed.');
}

function probeVersion(path: string, env: NodeJS.ProcessEnv): string | null {
  const result = spawnSync(path, ['--version'], { env, shell: false, timeout: 10_000, encoding: 'utf8' });
  if (result.status !== 0) return null;
  return /^(?:gbrain\s+)?(\d+\.\d+\.\d+\.\d+)$/.exec(result.stdout.trim())?.[1] ?? null;
}

async function install(opts: ResolveBinaryOptions, env: NodeJS.ProcessEnv): Promise<ResolvedBinary> {
  const platform = detectReleaseAsset(opts);
  if (!platform.ok) throw new Error(`${platform.code}: ${platform.reason}`);
  const { asset } = platform;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const stable = endpoint(env.GBRAIN_INSTALL_STABLE_URL, DEFAULT_STABLE_URL);
  const record = endpoint(env.GBRAIN_INSTALL_STABLE_RECORD_URL, DEFAULT_STABLE_RECORD_URL);
  const releases = endpoint(env.GBRAIN_INSTALL_RELEASES_URL, DEFAULT_RELEASES_URL);
  const api = endpoint(env.GBRAIN_INSTALL_ATTESTATION_API, DEFAULT_ATTESTATION_API);
  const get = (url: string) => fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  const response = await get(`${stable.href.replace(/\/$/, '')}/VERSION`);
  if (response.status !== 200) throw new Error(`Stable VERSION unavailable (HTTP ${response.status}).`);
  const version = (await response.text()).trim();
  if (!VERSION_RE.test(version)) throw new Error('Invalid stable VERSION; refusing to download.');
  const status = await get(record.href);
  if (status.status === 200) {
    if (isKnownBadVersion(version, await status.text())) throw new Error(`known_bad_release: ${version} was withdrawn.`);
  } else if (status.status !== 404) {
    throw new Error(`Stable record unavailable (HTTP ${status.status}).`);
  }
  const path = managedBinaryPathForBrain(opts.brainDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(dirname(path), '.gbrain-install-'));
  try {
    const staged = join(dir, 'gbrain');
    const allowedHosts = new Set(DEFAULT_DOWNLOAD_ALLOWED_HOSTS);
    for (const mirror of [
      env.GBRAIN_INSTALL_RELEASES_URL, env.GBRAIN_INSTALL_STABLE_URL,
      env.GBRAIN_INSTALL_STABLE_RECORD_URL, env.GBRAIN_INSTALL_ATTESTATION_API,
    ]) {
      if (mirror) allowedHosts.add(new URL(mirror).hostname);
    }
    const url = `${releases.href.replace(/\/$/, '')}/download/v${version}/${asset}`;
    const { sha256 } = await downloadWithRedirectAllowlist(url, {
      allowedHosts, allowHttp: releases.protocol === 'http:', fetchImpl, destPath: staged,
    });
    await verifyProvenance(api, asset, sha256, env, fetchImpl);
    chmodSync(staged, 0o755);
    const reported = (opts.probeVersion ?? probeVersion)(staged, buildChildEnvWithBinaryPath(staged, env));
    if (reported !== version) throw new Error(`version_mismatch: downloaded GBrain did not report ${version}.`);
    renameSync(staged, path);
    return { path, source: 'managed', version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function resolveBinary(opts: ResolveBinaryOptions): Promise<ResolvedBinary> {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  function candidate(path: string, source: ResolvedBinary['source']): ResolvedBinary | null {
    try {
      if (!statSync(path).isFile()) return null;
      accessSync(path, constants.X_OK);
      const version = (opts.probeVersion ?? probeVersion)(path, buildChildEnvWithBinaryPath(path, env));
      return version ? { path, source, version } : null;
    } catch {
      return null;
    }
  }
  if (opts.configBinaryPath != null) {
    const result = candidate(resolve(opts.configBinaryPath), 'config');
    if (!result) throw new Error('Configured binaryPath must be an executable GBrain that responds to --version.');
    return result;
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const result = candidate(join(dir, 'gbrain'), 'path');
    if (result) return result;
  }
  for (const path of [
    join(home, '.local/bin/gbrain'), managedBinaryPathForBrain(opts.brainDir),
    join(home, '.bun/bin/gbrain'), '/opt/homebrew/bin/gbrain',
  ]) {
    const result = candidate(path, 'standard');
    if (result) return result;
  }
  if (opts.allowDownload === false) throw new Error('GBrain not found; set binaryPath or enable release downloads.');
  return install(opts, env);
}
