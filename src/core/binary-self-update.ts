/**
 * Real atomic self-update for the compiled-`binary` install method
 * (v0.42 self-upgrading-gbrain wave, eng-review Finding 2 — "make the atomic
 * swap claim true for the one method we own").
 *
 * `bun` / `bun-link` delegate their swap to those package managers.
 * The compiled standalone binary is the only method gbrain itself writes, so
 * it's the only place we can (and now do) guarantee atomicity:
 *
 *   resolve published asset → verify offline ML-DSA-65 signed SHA256SUMS →
 *   download into a private 0700 staging sibling of the live binary →
 *   verify attestation + signed manifest digest (and extracted raw binary digest) →
 *   fsync + chmod +x → `--version` smoke test →
 *   verify exact version matches the release tag (downgrade-replay guard) →
 *   renameSync over the live path.
 *
 * rename(2) over a running binary is safe on darwin/linux (the running process
 * keeps the old inode; the next exec picks up the new file). Every failure
 * (no asset / fetch / download / integrity / PQ signature / smoke / rename)
 * leaves the OLD binary untouched — there is no half-written-binary brick path.
 * Windows can't rename over a running .exe, and no Windows/`darwin-x64`/
 * `linux-arm64` asset is published, so those degrade to notify-only via
 * `resolvePlatformAsset` returning null.
 *
 * Dual-layer integrity:
 * 1. Offline post-quantum FIPS 204 ML-DSA-65 signature verification (GST-5003):
 *    when pinned keys are present (or at/above `MLDSA65_ENFORCED_FROM_VERSION`),
 *    fetches `SHA256SUMS` + `SHA256SUMS.mldsa65.sig`, verifies the domain-separated
 *    ML-DSA-65 signature offline via Bun's built-in `node:crypto` against
 *    `RELEASE_MLDSA65_KEYRING`, confirms the signed tag equals the requested tag,
 *    and requires the downloaded archive (pre-untar) AND extracted/raw binary
 *    SHA-256 to match the signed manifest BEFORE `chmod +x` or execution.
 * 2. Online SLSA build-provenance attestation (D7a): verifies the downloaded
 *    artifact's SHA-256 against the GitHub attestation REST API
 *    (`/repos/OWNER/REPO/attestations/sha256:<digest>`) and checks that the
 *    builder id is THIS repo's release workflow on `refs/heads/master`.
 *    (Does not independently verify the Fulcio cert chain or Rekor inclusion;
 *    offline cryptographic authentication comes from layer 1.)
 *
 * Both checks are dependency-free (`node:crypto` + fetch + base64 + JSON only,
 * all Bun built-ins that survive `bun build --compile --bytecode --format=esm`).
 * An unverified binary is NEVER chmod-exec'd or renamed over the live path;
 * integrity failure is fail-closed.
 *
 * Published asset matrix mirrors `.github/workflows/release.yml`:
 *   darwin-arm64 → gbrain-darwin-arm64 (+ gbrain-darwin-arm64.tar.xz)
 *   linux-x64    → gbrain-linux-x64    (+ gbrain-linux-x64.tar.xz)
 */

import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { execFileSync } from './spawn.ts';
import { createHash } from 'node:crypto';
import { acquireNativeLock, isLockOpenFailure } from './persistence/native-lock.ts';
import { parseSemver, semverGt } from './semver.ts';
import {
  MAX_SHA256SUMS_BYTES,
  MAX_SIG_BYTES,
  MLDSA65_ENFORCED_FROM_VERSION,
  RELEASE_MLDSA65_ENDORSEMENTS,
  RELEASE_MLDSA65_KEYRING,
  SHA256SUMS_ASSET_NAME,
  SHA256SUMS_SIG_ASSET_NAME,
  isSignatureRequiredForVersion,
  isValidReleaseTag,
  parseSha256Sums,
  parseSignatureEnvelope,
  verifyAssetDigestAgainstManifest,
  verifyReleaseManifestSignature,
  type PqVerifyReason,
  type ReleaseKeyStatus,
  type ReleaseMlDsa65Key,
  type ReleaseMlDsa65KeyEndorsement,
  type ReleaseMlDsa65KeyringConfig,
  type ReleaseMlDsa65SignatureEnvelope,
} from './release-mldsa65.ts';

export {
  MLDSA65_ENFORCED_FROM_VERSION,
  RELEASE_MLDSA65_ENDORSEMENTS,
  RELEASE_MLDSA65_KEYRING,
  SHA256SUMS_ASSET_NAME,
  SHA256SUMS_SIG_ASSET_NAME,
  isSignatureRequiredForVersion,
  parseSha256Sums,
  parseSignatureEnvelope,
  verifyReleaseManifestSignature,
  type PqVerifyReason,
  type ReleaseKeyStatus,
  type ReleaseMlDsa65Key,
  type ReleaseMlDsa65KeyEndorsement,
  type ReleaseMlDsa65KeyringConfig,
  type ReleaseMlDsa65SignatureEnvelope,
};

/**
 * The attestation's builder id must be EXACTLY one of these — it binds the
 * provenance to THIS repo's release workflow running on a trusted ref, so a
 * valid attestation for some OTHER artifact, a fork's workflow, or a
 * workflow_dispatch of release.yml from an arbitrary branch can't be replayed.
 * If tag-triggered releases ever ship, add their ref form here in the same PR.
 * Mirrors `expectedAssetName`'s coupling to release.yml; pinned by
 * test/release-workflow.test.ts.
 */
export const EXPECTED_BUILDER_ID_PREFIX =
  'https://github.com/garrytan/gbrain/.github/workflows/release.yml@';
export const EXPECTED_BUILDER_IDS: readonly string[] = [
  `${EXPECTED_BUILDER_ID_PREFIX}refs/heads/master`,
];

/** Base for the GitHub attestation REST endpoint (per-subject-digest lookup). */
const ATTESTATION_API_BASE =
  'https://api.github.com/repos/garrytan/gbrain/attestations/sha256:';

/** Hard byte cap for downloaded release binaries/archives (512 MiB). */
const MAX_BINARY_DOWNLOAD_BYTES = 512 * 1024 * 1024;

export interface ReleaseAsset {
  name: string;
  url: string;
}

export type BinarySelfUpdateReason =
  | 'unsupported_platform'
  | 'fetch_failed'
  | 'no_asset'
  | 'already_newer'
  | 'concurrent_newer'
  | 'download_failed'
  | 'integrity_unavailable'
  | 'integrity_failed'
  | PqVerifyReason
  | 'version_mismatch'
  | 'smoke_failed'
  | 'replace_failed'
  | 'managed_by_homebrew';

/** One attested subject: an artifact name + its SHA-256 (hex, no `sha256:` prefix). */
export interface AttestedSubject {
  name: string;
  sha256: string;
}

/** A parsed build-provenance attestation: the subjects it covers + its builder id. */
export interface ParsedAttestation {
  subjects: AttestedSubject[];
  builderId: string;
}

export interface BinarySelfUpdateResult {
  ok: boolean;
  reason?: BinarySelfUpdateReason;
  error?: string;
  /** Asset name resolved (when applicable). */
  asset?: string;
  /** Release version resolved from GitHub, even when a later step fails. */
  targetVersion?: string;
}

/** The release asset basename gbrain publishes for this platform/arch, or null
 * when no asset is published (degrade to notify-only). */
export function expectedAssetName(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | null {
  if (platform === 'darwin' && arch === 'arm64') return 'gbrain-darwin-arm64';
  if (platform === 'linux' && arch === 'x64') return 'gbrain-linux-x64';
  return null;
}

/** The compressed archive of the same binary, or null when no asset is published. */
export function expectedArchiveName(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | null {
  const name = expectedAssetName(platform, arch);
  return name ? `${name}.tar.xz` : null;
}

/** The command that upgrades a Homebrew install; the self-updater never replaces a binary Homebrew owns. */
export const HOMEBREW_UPGRADE_COMMAND = 'brew upgrade gbrain && gbrain post-upgrade';

/** True when `path` resolves into a Homebrew Cellar keg for gbrain. */
export function isHomebrewManaged(path: string): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  return /\/Cellar\/gbrain\//.test(real);
}

/** Pick the download URL for this platform/arch from a release's asset list. */
export function resolvePlatformAsset(
  assets: ReleaseAsset[],
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string | null {
  const name = expectedAssetName(platform, arch);
  if (!name) return null;
  const match = assets.find((a) => a.name === name);
  return match?.url ?? null;
}

export interface BinarySelfUpdateDeps {
  /** Fetch the latest release's tag + asset list. Default hits the GitHub API. */
  fetchRelease?: () => Promise<{ tag: string; assets: ReleaseAsset[] } | null>;
  /** Download `url` to `destPath`. Default streams the HTTP body to disk with a size cap. */
  download?: (url: string, destPath: string) => Promise<void>;
  /** Fetch a small release metadata asset (SHA256SUMS / .sig) with a strict byte cap. */
  fetchTextAsset?: (url: string, maxBytes: number) => Promise<Buffer>;
  /** Smoke-test the staged binary; returns true if `<path> --version` looks like gbrain. */
  smoke?: (stagedPath: string) => boolean;
  /**
   * Confirm the staged binary actually IS the release it claims to be — its
   * `--version` must report `expectedVersion` (derived from the release tag).
   * Defaults to a real `--version` exec with exact version token matching.
   */
  checkVersion?: (stagedPath: string, expectedVersion: string) => boolean;
  /** SHA-256 (hex) of the file at `path`. Default reads the file with node:crypto. */
  computeDigest?: (path: string) => string;
  /**
   * Fetch + parse the build-provenance attestations for `digest` (hex, no
   * prefix). Returns the parsed attestations, or null when none are available
   * (missing / network / rate-limited) — null maps to `integrity_unavailable`,
   * NOT `integrity_failed`.
   */
  fetchAttestation?: (digest: string) => Promise<ParsedAttestation[] | null>;
  /** Injectable ML-DSA-65 keyring for unit tests; defaults to the pinned keyring. */
  keyring?: ReleaseMlDsa65KeyringConfig;
  /**
   * When set (e.g. stable channel pinned target), require `release.tag` to match
   * this exact version BEFORE downloading or executing any asset.
   */
  expectedVersion?: string;
  /**
   * When set without `expectedVersion` (e.g. floating alpha channel), refuse any
   * release numerically older than `currentVersion` BEFORE downloading anything.
   */
  currentVersion?: string;
  /** Whether this machine can unpack a `.tar.xz`. Default: `tar` on PATH, plus `xz` on Linux (GNU tar shells out to it). */
  archiveSupported?: (platform: NodeJS.Platform) => boolean;
  /** Unpack the archive's single `gbrain` entry to `destPath`. Default runs the system tar. Throws on failure. */
  extractArchive?: (archivePath: string, destPath: string) => void;
  /** Whether `targetPath` belongs to a Homebrew install. Default: `isHomebrewManaged`. */
  homebrewManaged?: (targetPath: string) => boolean;
  /** Read the version currently installed at `swapTarget` under the swap lock. Default runs `--version`. */
  readInstalledVersion?: (swapTarget: string) => string | null;
  /** Max milliseconds for the `--version` probe on the installed binary under the swap lock. Default: 10000. */
  versionProbeTimeoutMs?: number;
  /** Max milliseconds to wait for the interprocess swap lock. Default: 15000 (DEFAULT_SWAP_LOCK_TIMEOUT_MS). */
  swapLockTimeoutMs?: number;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
}

async function defaultFetchRelease(): Promise<{ tag: string; assets: ReleaseAsset[] } | null> {
  return fetchAlphaRelease();
}

/**
 * The alpha channel's release: the version in VERSION at the `latest-stable` tag (which release.yml moves on every
 * published release), then that exact release. Not `releases/latest`: GitHub's Latest is the stable release, and
 * every batch release is published as a pre-release, so reading it would quietly put alpha binaries on stable.
 */
export async function fetchAlphaRelease(fetchImpl: typeof fetch = fetch): Promise<{ tag: string; assets: ReleaseAsset[] } | null> {
  try {
    const res = await fetchImpl('https://raw.githubusercontent.com/garrytan/gbrain/latest-stable/VERSION', {
      headers: { 'User-Agent': 'gbrain-self-upgrade' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const version = /^v?(\d+\.\d+\.\d+(?:\.\d+)?)(?:[-+][0-9A-Za-z.-]+)?$/.exec(((await res.text()).slice(0, 256).trim().split('\n')[0] ?? '').trim())?.[1];
    if (!version) return null;
    const expectedTag = `v${version}`;
    return fetchReleaseJson(`https://api.github.com/repos/garrytan/gbrain/releases/tags/${expectedTag}`, fetchImpl, expectedTag);
  } catch {
    return null;
  }
}

/** GBRA-175: one named release (the stable channel's), in the same shape as the latest release. */
export function fetchReleaseByTag(tag: string, fetchImpl: typeof fetch = fetch): Promise<{ tag: string; assets: ReleaseAsset[] } | null> {
  if (!isValidReleaseTag(tag)) return Promise.resolve(null);
  return fetchReleaseJson(`https://api.github.com/repos/garrytan/gbrain/releases/tags/${encodeURIComponent(tag)}`, fetchImpl, tag);
}

async function fetchReleaseJson(
  url: string,
  fetchImpl: typeof fetch = fetch,
  expectedTag?: string,
): Promise<{ tag: string; assets: ReleaseAsset[] } | null> {
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': 'gbrain-self-upgrade' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const tag = String(data.tag_name ?? '').trim();
    if (!isValidReleaseTag(tag)) return null;
    if (expectedTag && tag !== expectedTag) return null;
    const assets: ReleaseAsset[] = Array.isArray(data.assets)
      ? data.assets.map((a: any) => ({ name: String(a.name ?? ''), url: String(a.browser_download_url ?? '') }))
      : [];
    return { tag, assets };
  } catch {
    return null;
  }
}

async function readResponseBounded(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`response exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`response exceeds maximum allowed size (${maxBytes} bytes)`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`response exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function defaultFetchTextAsset(url: string, maxBytes: number): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'gbrain-self-upgrade' },
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`metadata fetch HTTP ${res.status}`);
  const buf = await readResponseBounded(res, maxBytes);
  if (buf.length === 0) throw new Error('downloaded metadata asset is empty');
  return buf;
}

export async function defaultDownload(url: string, destPath: string, maxBytes: number = MAX_BINARY_DOWNLOAD_BYTES): Promise<void> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'gbrain-self-upgrade' },
    redirect: 'follow',
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const lenHeader = res.headers.get('content-length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`downloaded asset exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  // Stream chunks directly into the exclusive (wx, 0600) descriptor so large
  // binaries never double memory in Buffer.concat; fsync on the writable fd
  // prevents torn files on crash and satisfies Windows FlushFileBuffers.
  const fd = openSync(destPath, 'wx', 0o600);
  let total = 0;
  let succeeded = false;
  try {
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error(`downloaded asset exceeds maximum allowed size (${maxBytes} bytes)`);
      if (buf.length > 0) writeFileSync(fd, buf);
      total = buf.length;
    } else {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error(`downloaded asset exceeds maximum allowed size (${maxBytes} bytes)`);
          }
          writeFileSync(fd, value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (total === 0) throw new Error('downloaded asset is empty');
    fsyncSync(fd);
    succeeded = true;
  } finally {
    closeSync(fd);
    if (!succeeded) safeUnlink(destPath);
  }
}

/** Shared timeout for `--version` probes across smoke, version check, and pre-swap inspection. */
export const VERSION_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_SWAP_LOCK_TIMEOUT_MS = 15_000;

function defaultSmoke(stagedPath: string): boolean {
  try {
    const out = execFileSync(stagedPath, ['--version'], {
      encoding: 'utf-8',
      timeout: VERSION_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    return /gbrain\s/i.test(out);
  } catch {
    return false;
  }
}

export function defaultCheckVersion(stagedPath: string, expectedVersion: string): boolean {
  try {
    const out = execFileSync(stagedPath, ['--version'], {
      encoding: 'utf-8',
      timeout: VERSION_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    // Exact version token match: prevents prefix collisions such as
    // "gbrain 0.42.67.0" falsely matching expected version "0.42.6".
    const match = /\bgbrain\s+v?(\d+\.\d+\.\d+(?:\.\d+)?)\b/i.exec(out);
    return match !== null && match[1] === expectedVersion.replace(/^v/, '');
  } catch {
    return false;
  }
}

function defaultArchiveSupported(platform: NodeJS.Platform): boolean {
  return Bun.which('tar') !== null && (platform !== 'linux' || Bun.which('xz') !== null);
}

/**
 * Unpack only the `gbrain` entry into a private directory beside `destPath`, require a single-link regular file,
 * lock mode to 0600 before fsync, then move it to `destPath`. -o (no-same-owner in both GNU tar and bsdtar) keeps a
 * root-run update from taking the build runner's uid.
 */
export function defaultExtractArchive(archivePath: string, destPath: string): void {
  const dir = mkdtempSync(join(dirname(destPath), '.gbrain-unpack.'));
  try {
    execFileSync('tar', ['-xJof', archivePath, '-C', dir, 'gbrain'], { stdio: 'ignore', timeout: 120_000 });
    const out = join(dir, 'gbrain');
    const st = lstatSync(out);
    if (!st.isFile() || st.nlink !== 1) throw new Error('archive entry gbrain is not a single-link regular file');
    chmodSync(out, 0o600);
    const fd = openSync(out, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(out, destPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const DIGEST_CHUNK_BYTES = 512 * 1024;

export function defaultComputeDigest(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buf = Buffer.allocUnsafe(DIGEST_CHUNK_BYTES);
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Decode one GitHub attestation `bundle` into `{subjects, builderId}`.
 * The DSSE payload is a base64-encoded in-toto Statement:
 *   { subject: [{name, digest:{sha256}}], predicate:{ runDetails:{ builder:{id} } } }
 * Returns null when the bundle is malformed (missing/undecodable payload).
 */
export function parseAttestationBundle(bundle: any): ParsedAttestation | null {
  try {
    const payloadB64 = bundle?.dsseEnvelope?.payload;
    if (typeof payloadB64 !== 'string' || payloadB64.length === 0) return null;
    const stmt = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));
    // Only accept SLSA build-provenance statements — don't let some other
    // attestation type that happens to carry subject[]+builder.id be read as
    // provenance.
    if (typeof stmt?.predicateType === 'string' && !stmt.predicateType.includes('slsa.dev/provenance')) {
      return null;
    }
    const subjects: AttestedSubject[] = Array.isArray(stmt?.subject)
      ? stmt.subject
          .map((s: any) => ({ name: String(s?.name ?? ''), sha256: String(s?.digest?.sha256 ?? '') }))
          .filter((s: AttestedSubject) => s.sha256.length > 0)
      : [];
    const builderId = String(stmt?.predicate?.runDetails?.builder?.id ?? '');
    if (subjects.length === 0 || builderId.length === 0) return null;
    return { subjects, builderId };
  } catch {
    return null;
  }
}

/**
 * Reads the build-provenance attestations GitHub holds for a SHA-256. When GH_TOKEN or GITHUB_TOKEN is set it is sent
 * as a bearer token first, because unauthenticated calls share GitHub's 60-an-hour limit per IP address, which CI
 * runners exhaust; with neither set the call stays keyless. Any authenticated attempt that yields no usable attestation
 * (a refused or rate-limited token, a token that is not a valid header value, a network error) is followed by one
 * keyless attempt, so an ambient token never blocks a read the keyless call can make.
 * Returns null when no attempt yields a usable attestation, after telling `onUnavailable` why each attempt failed: the
 * HTTP status with the rate-limit headers, or the error. An attempt with the token reports only that it failed, because a
 * header error can quote the token, and Bun's verbose fetch logging stays off for these requests, so the token is never
 * printed or part of that detail.
 */
export async function defaultFetchAttestation(
  digest: string,
  onUnavailable?: (detail: string) => void,
): Promise<ParsedAttestation[] | null> {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || '';
  const failures: string[] = [];
  for (const auth of token ? [true, false] : [false]) {
    const label = auth ? 'with a GitHub token' : 'no GitHub token';
    try {
      const res = await fetch(`${ATTESTATION_API_BASE}${digest}`, {
        headers: {
          'User-Agent': 'gbrain-self-upgrade',
          Accept: 'application/vnd.github+json',
          ...(auth ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(10_000),
        verbose: false,
      });
      // 404 (no attestation), 403/429 (rate limit), any non-2xx → "unavailable"
      // (caller fails closed), never "verified".
      if (!res.ok) {
        const remaining = res.headers.get('x-ratelimit-remaining');
        const reset = Number(res.headers.get('x-ratelimit-reset'));
        failures.push(
          [
            `HTTP ${res.status} from the GitHub attestation API (${label})`,
            remaining === null ? null : `x-ratelimit-remaining ${remaining}`,
            Number.isFinite(reset) && reset > 0 ? `x-ratelimit-reset ${new Date(reset * 1000).toISOString()}` : null,
          ]
            .filter(Boolean)
            .join(', '),
        );
        continue;
      }
      const data = (await res.json()) as any;
      if (!Array.isArray(data?.attestations)) {
        failures.push(`the GitHub attestation API returned an unexpected body (${label})`);
        continue;
      }
      const parsed = data.attestations
        .map((a: any) => parseAttestationBundle(a?.bundle))
        .filter((p: ParsedAttestation | null): p is ParsedAttestation => p !== null);
      if (parsed.length > 0) return parsed;
      // Reachable but no usable attestation (none, or only malformed bundles) is
      // also unavailable.
      failures.push(`the GitHub attestation API returned no usable build attestation (${label})`);
    } catch (err) {
      failures.push(
        auth
          ? `the GitHub attestation API could not be read (${label})`
          : `the GitHub attestation API could not be read (${label}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  onUnavailable?.(failures.join('; '));
  return null;
}

/**
 * Verify the staged binary against its build-provenance attestation. Returns a
 * reason on failure (fail-closed), or null on success.
 *   - digest can't be computed        → integrity_unavailable
 *   - no attestation available        → integrity_unavailable
 *   - attestation exists but does not
 *     cover this (name, digest) under
 *     our release-workflow builder id  → integrity_failed
 */
export async function verifyIntegrity(
  stagedPath: string,
  assetName: string,
  computeDigest: (path: string) => string,
  fetchAttestation: (digest: string) => Promise<ParsedAttestation[] | null>,
): Promise<BinarySelfUpdateReason | null> {
  let digest: string;
  try {
    digest = computeDigest(stagedPath);
  } catch {
    return 'integrity_unavailable';
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) return 'integrity_unavailable';

  // fetchAttestation is an injected seam; a throwing implementation must not
  // escape runBinarySelfUpdate's never-throws contract (which would skip the
  // staged-file cleanup). Any failure to obtain attestations is fail-closed.
  let attestations: ParsedAttestation[] | null;
  try {
    attestations = await fetchAttestation(digest);
  } catch {
    return 'integrity_unavailable';
  }
  if (!attestations || attestations.length === 0) return 'integrity_unavailable';

  // A match requires: an attestation from OUR release workflow ON A TRUSTED REF
  // that names this asset with exactly this digest. Digest-match alone is
  // insufficient (any artifact could carry it), and workflow-match alone is
  // insufficient (a dispatch from an untrusted branch mints a real attestation).
  const verified = attestations.some(
    (att) =>
      EXPECTED_BUILDER_IDS.includes(att.builderId) &&
      att.subjects.some((s) => s.name === assetName && s.sha256 === digest),
  );
  return verified ? null : 'integrity_failed';
}

function resolveSwapTarget(targetPath: string): string {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      return realpathSync(targetPath);
    }
  } catch {
    // silent-read-ok: targetPath may not exist yet or may not be a symlink; fall back to targetPath directly
  }
  return targetPath;
}

type InstalledVersionProbeResult =
  | { ok: true; version: string }
  | { ok: false; timedOut: boolean; detail?: string };

function isExecTimeoutError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ETIMEDOUT' || (err instanceof Error && /\bETIMEDOUT\b/.test(err.message));
}

function probeInstalledBinaryVersion(
  binaryPath: string,
  timeoutMs: number = VERSION_PROBE_TIMEOUT_MS,
): InstalledVersionProbeResult {
  try {
    const out = execFileSync(binaryPath, ['--version'], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const version = /\bgbrain\s+v?(\d+\.\d+\.\d+(?:\.\d+)?)\b/i.exec(out)?.[1] ?? null;
    if (version) return { ok: true, version };
    return { ok: false, timedOut: false, detail: 'unrecognized --version output' };
  } catch (err) {
    if (isExecTimeoutError(err)) {
      return { ok: false, timedOut: true, detail: `--version probe timed out after ${timeoutMs}ms` };
    }
    return { ok: false, timedOut: false, detail: errMsg(err) };
  }
}

/**
 * The release's SHA256SUMS, once its ML-DSA-65 signature is verified offline against the pinned keyring. `manifest` is null
 * while neither the keyring nor the release asks for one. `currentVersion` is the gbrain that asks, if it may be newer than the release.
 */
export async function readSignedManifest(
  release: { tag: string; assets: readonly ReleaseAsset[] },
  keyring: ReleaseMlDsa65KeyringConfig,
  fetchTextAsset: (url: string, maxBytes: number) => Promise<Buffer>,
  currentVersion?: string,
): Promise<{ ok: true; manifest: ReadonlyMap<string, string> | null } | { ok: false; reason: BinarySelfUpdateReason; error: string }> {
  const targetVersion = release.tag.replace(/^v/, '');
  const hasConfiguredTrust = keyring.keys.length > 0 || keyring.enforcedFromVersion !== null;
  const sigAsset = release.assets.find((a) => a.name === SHA256SUMS_SIG_ASSET_NAME);
  const sumsAsset = release.assets.find((a) => a.name === SHA256SUMS_ASSET_NAME);
  // Once a running binary enforces ML-DSA-65, an unauthenticated channel rollback
  // cannot downgrade it across the floor to an unsigned pre-enforcement build.
  const callerEnforcesPq =
    hasConfiguredTrust &&
    currentVersion !== undefined &&
    isSignatureRequiredForVersion(currentVersion, keyring);
  const sigRequired = isSignatureRequiredForVersion(targetVersion, keyring) || callerEnforcesPq;
  if (!hasConfiguredTrust || (!sigRequired && sigAsset === undefined)) return { ok: true, manifest: null };
  if (!sigAsset || !sumsAsset) {
    const crossingFloor = callerEnforcesPq && !isSignatureRequiredForVersion(targetVersion, keyring);
    return {
      ok: false,
      reason: 'pq_signature_missing',
      error: crossingFloor
        ? `Refusing unsigned downgrade to ${release.tag} across the ML-DSA-65 enforcement floor`
        : `Release ${release.tag} is missing ${!sigAsset ? SHA256SUMS_SIG_ASSET_NAME : SHA256SUMS_ASSET_NAME}`,
    };
  }
  let rawSha256Sums: Buffer;
  let rawSignature: Buffer;
  try {
    [rawSha256Sums, rawSignature] = await Promise.all([
      fetchTextAsset(sumsAsset.url, MAX_SHA256SUMS_BYTES),
      fetchTextAsset(sigAsset.url, MAX_SIG_BYTES),
    ]);
  } catch (e) {
    return {
      ok: false,
      reason: 'pq_signature_unavailable',
      error: errMsg(e),
    };
  }
  const pqResult = verifyReleaseManifestSignature({
    expectedTag: release.tag,
    rawSha256Sums,
    rawSignature,
    keyring,
  });
  if (!pqResult.ok) {
    return {
      ok: false,
      reason: pqResult.reason,
      error: pqResult.error,
    };
  }
  return { ok: true, manifest: pqResult.manifest };
}

export async function verifyStagedAsset(params: {
  filePath: string;
  assetName: string;
  computeDigest: (path: string) => string;
  fetchAttestation: (digest: string) => Promise<ParsedAttestation[] | null>;
  verifiedManifest: ReadonlyMap<string, string> | null;
}): Promise<{ ok: true } | { ok: false; reason: BinarySelfUpdateReason; error?: string }> {
  let digest: string;
  try {
    digest = params.computeDigest(params.filePath);
  } catch {
    return { ok: false, reason: 'integrity_unavailable' };
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    return { ok: false, reason: 'integrity_unavailable' };
  }
  const integrityFailure = await verifyIntegrity(
    params.filePath,
    params.assetName,
    () => digest,
    params.fetchAttestation,
  );
  if (integrityFailure) {
    return { ok: false, reason: integrityFailure };
  }
  if (params.verifiedManifest !== null) {
    const pq = verifyAssetDigestAgainstManifest(params.verifiedManifest, params.assetName, digest);
    if (!pq.ok) {
      return { ok: false, reason: pq.reason, error: pq.error };
    }
  }
  return { ok: true };
}

function hasDuplicateAssetNames(assets: readonly ReleaseAsset[], names: readonly string[]): boolean {
  const watched = new Set(names);
  const seen = new Set<string>();
  for (const a of assets) {
    if (!watched.has(a.name)) continue;
    if (seen.has(a.name)) return true;
    seen.add(a.name);
  }
  return false;
}

function verifyAgainstSignedManifest(
  manifest: ReadonlyMap<string, string>,
  filePath: string,
  assetName: string,
  computeDigest: (path: string) => string,
): { ok: true } | { ok: false; reason: BinarySelfUpdateReason; error: string } {
  let digest: string;
  try {
    digest = computeDigest(filePath);
  } catch (err) {
    return { ok: false, reason: 'integrity_unavailable', error: errMsg(err) };
  }
  return verifyAssetDigestAgainstManifest(manifest, assetName, digest);
}

/**
 * Perform a real atomic self-update of the binary at `targetPath` (defaults to
 * the running binary, `process.execPath`). Returns a tagged result; never
 * throws. On any failure the original binary is left untouched.
 */
export async function runBinarySelfUpdate(
  targetPath: string = process.execPath,
  deps: BinarySelfUpdateDeps = {},
): Promise<BinarySelfUpdateResult> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const fetchRelease = deps.fetchRelease ?? defaultFetchRelease;
  const download = deps.download ?? defaultDownload;
  const fetchTextAsset = deps.fetchTextAsset ?? defaultFetchTextAsset;
  const smoke = deps.smoke ?? defaultSmoke;
  const checkVersion = deps.checkVersion ?? defaultCheckVersion;
  const computeDigest = deps.computeDigest ?? defaultComputeDigest;
  const fetchAttestation = deps.fetchAttestation ?? defaultFetchAttestation;
  const archiveSupported = deps.archiveSupported ?? defaultArchiveSupported;
  const extractArchive = deps.extractArchive ?? defaultExtractArchive;
  const homebrewManaged = deps.homebrewManaged ?? isHomebrewManaged;
  const readInstalledVersion = deps.readInstalledVersion;
  const versionProbeTimeoutMs = deps.versionProbeTimeoutMs ?? VERSION_PROBE_TIMEOUT_MS;
  const swapLockTimeoutMs = deps.swapLockTimeoutMs ?? DEFAULT_SWAP_LOCK_TIMEOUT_MS;
  const keyring: ReleaseMlDsa65KeyringConfig = deps.keyring ?? {
    enforcedFromVersion: MLDSA65_ENFORCED_FROM_VERSION,
    keys: RELEASE_MLDSA65_KEYRING,
    endorsements: RELEASE_MLDSA65_ENDORSEMENTS,
  };

  const assetName = expectedAssetName(platform, arch);
  if (!assetName) {
    return { ok: false, reason: 'unsupported_platform' };
  }
  if (homebrewManaged(targetPath)) {
    return { ok: false, reason: 'managed_by_homebrew', error: `Homebrew owns this binary; run: ${HOMEBREW_UPGRADE_COMMAND}`, asset: assetName };
  }
  const swapTarget = resolveSwapTarget(targetPath);
  sweepStaleStageDirs(dirname(swapTarget));

  let release: { tag: string; assets: ReleaseAsset[] } | null;
  try {
    release = await fetchRelease();
  } catch (e) {
    return { ok: false, reason: 'fetch_failed', error: errMsg(e), asset: assetName };
  }
  if (!release) {
    return { ok: false, reason: 'fetch_failed', asset: assetName };
  }
  const rawTag = String(release.tag ?? '').trim();
  const targetVersion = rawTag.replace(/^v/, '').trim();
  if (!isValidReleaseTag(rawTag)) {
    return {
      ok: false,
      reason: 'version_mismatch',
      error: `Release metadata carried an invalid tag: ${rawTag || '(empty)'}`,
      asset: assetName,
      targetVersion,
    };
  }
  if (deps.expectedVersion !== undefined) {
    const wantVersion = deps.expectedVersion.replace(/^v/, '').trim();
    if (targetVersion !== wantVersion) {
      return {
        ok: false,
        reason: 'version_mismatch',
        error: `Release tag ${rawTag} does not match requested version ${wantVersion}`,
        asset: assetName,
        targetVersion,
      };
    }
  } else if (deps.currentVersion !== undefined) {
    const curTuple = parseSemver(deps.currentVersion);
    const tgtTuple = parseSemver(targetVersion);
    if (curTuple && tgtTuple && semverGt(curTuple, tgtTuple)) {
      return {
        ok: false,
        reason: 'already_newer',
        error: `Running version ${deps.currentVersion} is already newer than ${targetVersion}`,
        asset: assetName,
        targetVersion,
      };
    }
  }

  const archiveName = expectedArchiveName(platform, arch)!;
  if (hasDuplicateAssetNames(release.assets, [assetName, archiveName, SHA256SUMS_ASSET_NAME, SHA256SUMS_SIG_ASSET_NAME])) {
    return {
      ok: false,
      reason: 'integrity_failed',
      error: 'Release metadata contains duplicate asset names',
      asset: assetName,
      targetVersion,
    };
  }

  const url = resolvePlatformAsset(release.assets, platform, arch);
  if (!url) {
    return { ok: false, reason: 'no_asset', asset: assetName, targetVersion };
  }

  // Up-front offline ML-DSA-65 verification of SHA256SUMS + SHA256SUMS.mldsa65.sig
  // BEFORE downloading any executable bytes.
  const signed = await readSignedManifest({ tag: rawTag, assets: release.assets }, keyring, fetchTextAsset, deps.currentVersion);
  if (!signed.ok) return { ok: false, reason: signed.reason, error: signed.error, asset: assetName, targetVersion };
  const verifiedManifest = signed.manifest;

  // Stage inside a private 0700 sibling directory marked as updater-owned so
  // every rename is same-filesystem (atomic), predictable temp filenames cannot
  // be symlink-hijacked, and stale cleanup never touches operator directories.
  let stageDir: string;
  try {
    stageDir = mkdtempSync(join(dirname(swapTarget), '.gbrain-stage-'));
    const markerFd = openSync(join(stageDir, STAGE_OWNER_MARKER), 'wx', 0o600);
    try {
      writeFileSync(markerFd, STAGE_OWNER_CONTENT, 'utf8');
    } finally {
      closeSync(markerFd);
    }
  } catch (e) {
    return { ok: false, reason: 'download_failed', error: errMsg(e), asset: assetName, targetVersion };
  }

  try {
    const staged = join(stageDir, assetName);
    const stagedArchive = join(stageDir, archiveName);

    // Prefer the compressed archive. Integrity failures (attestation OR signed manifest
    // mismatch on archive or extracted binary) are final; only a missing archive, a
    // failed archive download, or a failed unpack falls back to the raw binary.
    let verified = false;
    const archiveUrl = release.assets.find((a) => a.name === archiveName)?.url;
    if (archiveUrl && archiveSupported(platform)) {
      let archiveDownloaded = false;
      try {
        await download(archiveUrl, stagedArchive);
        archiveDownloaded = true;
      } catch {
        // silent-read-ok: transport failure on optional compressed archive falls back to raw binary
        safeUnlink(stagedArchive);
      }

      if (archiveDownloaded) {
        const archiveCheck = await verifyStagedAsset({
          filePath: stagedArchive,
          assetName: archiveName,
          computeDigest,
          fetchAttestation,
          verifiedManifest,
        });
        if (!archiveCheck.ok) {
          return {
            ok: false,
            reason: archiveCheck.reason,
            ...(archiveCheck.error !== undefined ? { error: archiveCheck.error } : {}),
            asset: archiveName,
            targetVersion,
          };
        }

        let unpacked = false;
        try {
          extractArchive(stagedArchive, staged);
          unpacked = true;
        } catch {
          // silent-read-ok: unpack failure on optional compressed archive falls back to raw binary
          safeUnlink(staged);
        } finally {
          safeUnlink(stagedArchive);
        }

        if (unpacked) {
          if (verifiedManifest !== null) {
            const pqExtracted = verifyAgainstSignedManifest(verifiedManifest, staged, assetName, computeDigest);
            if (!pqExtracted.ok) {
              return { ok: false, reason: pqExtracted.reason, error: pqExtracted.error, asset: assetName, targetVersion };
            }
          }
          verified = true;
        }
      }
    }

    if (!verified) {
      try {
        await download(url, staged);
      } catch (e) {
        return { ok: false, reason: 'download_failed', error: errMsg(e), asset: assetName, targetVersion };
      }

      // Integrity BEFORE chmod/exec: never make an unverified binary executable and
      // never run its `--version` smoke test. Fail-closed on unavailable or mismatch.
      const rawCheck = await verifyStagedAsset({
        filePath: staged,
        assetName,
        computeDigest,
        fetchAttestation,
        verifiedManifest,
      });
      if (!rawCheck.ok) {
        return {
          ok: false,
          reason: rawCheck.reason,
          ...(rawCheck.error !== undefined ? { error: rawCheck.error } : {}),
          asset: assetName,
          targetVersion,
        };
      }
    }

    try {
      chmodSync(staged, 0o755);
    } catch (e) {
      return { ok: false, reason: 'download_failed', error: errMsg(e), asset: assetName, targetVersion };
    }

    if (!smoke(staged)) {
      return { ok: false, reason: 'smoke_failed', asset: assetName, targetVersion };
    }

    // Downgrade-replay guard: the staged binary must actually report the exact
    // version of the release tag it was verified against.
    if (!checkVersion(staged, targetVersion)) {
      return { ok: false, reason: 'version_mismatch', asset: assetName, targetVersion };
    }

    return await commitStagedBinaryWithLock({
      staged,
      swapTarget,
      assetName,
      targetVersion,
      currentVersion: deps.currentVersion,
      expectedVersion: deps.expectedVersion,
      readInstalledVersion,
      versionProbeTimeoutMs,
      swapLockTimeoutMs,
    });
  } finally {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch { // silent-read-ok: best-effort staging cleanup if target dir became unwritable mid-update
    }
  }
}

async function commitStagedBinaryWithLock(params: {
  staged: string;
  swapTarget: string;
  assetName: string;
  targetVersion: string;
  currentVersion: string | undefined;
  expectedVersion: string | undefined;
  readInstalledVersion: ((path: string) => string | null) | undefined;
  versionProbeTimeoutMs: number;
  swapLockTimeoutMs: number;
}): Promise<BinarySelfUpdateResult> {
  const { staged, swapTarget, assetName, targetVersion, currentVersion, expectedVersion, readInstalledVersion, versionProbeTimeoutMs, swapLockTimeoutMs } = params;
  // Serialize the final on-disk version check and atomic rename across
  // concurrent updater processes using the kernel-backed OS lock (no TTL
  // takeover, released automatically by the OS if a holder crashes).
  const lockPath = swapLockPathForTarget(swapTarget);
  const legacyLockPath = legacyHomeSwapLockPathForTarget(swapTarget);
  let lock: Awaited<ReturnType<typeof acquireNativeLock>> = null;
  let legacyLock: Awaited<ReturnType<typeof acquireNativeLock>> = null;
  const lockStartMs = Date.now();
  try {
    const lockErr = checkSwapLockPathSafe(lockPath);
    if (lockErr) {
      return { ok: false, reason: 'replace_failed', error: lockErr, asset: assetName, targetVersion };
    }
    prepareSharedSwapLockFile(lockPath);
    try {
      lock = await acquireNativeLock(lockPath, { timeoutMs: swapLockTimeoutMs });
    } catch (err) {
      if (isLockOpenFailure(err) && (err.osError === 'EACCES' || err.osError === 'EPERM')) {
        return {
          ok: false,
          reason: 'replace_failed',
          error: formatLockPermissionError(lockPath, err.osError),
          asset: assetName,
          targetVersion,
        };
      }
      throw err;
    }
    if (!lock) {
      return {
        ok: false,
        reason: 'replace_failed',
        error: 'Another gbrain upgrade is currently replacing this binary; retry shortly',
        asset: assetName,
        targetVersion,
      };
    }
    if (legacyLockPath && legacyLockPath !== lockPath) {
      const legacyPresence = inspectLegacyLockPresence(legacyLockPath);
      if (legacyPresence === 'inaccessible') {
        return {
          ok: false,
          reason: 'replace_failed',
          error: formatLockPermissionError(legacyLockPath, 'EACCES'),
          asset: assetName,
          targetVersion,
        };
      }
      const legacySafeErr = checkSwapLockPathSafe(legacyLockPath);
      if (legacySafeErr) {
        return { ok: false, reason: 'replace_failed', error: legacySafeErr, asset: assetName, targetVersion };
      }
      const remainingMs = Math.max(0, swapLockTimeoutMs - (Date.now() - lockStartMs));
      let legacyContended = false;
      try {
        legacyLock = await acquireNativeLock(legacyLockPath, { timeoutMs: remainingMs });
        if (!legacyLock) legacyContended = true;
      } catch (err) {
        // Only skip when the legacy lock is CONFIRMED absent (ENOENT before and after)
        // inside a read-only/unwritable HOME. If the lock exists (e.g. 0600 held by a
        // privileged old updater) or its presence cannot be determined, fail closed.
        if (
          legacyPresence === 'missing' &&
          isLegacyHomeLockIgnorableError(err) &&
          inspectLegacyLockPresence(legacyLockPath) === 'missing'
        ) {
          legacyLock = null;
        } else if (isLockOpenFailure(err) && (err.osError === 'EACCES' || err.osError === 'EPERM')) {
          return {
            ok: false,
            reason: 'replace_failed',
            error: formatLockPermissionError(legacyLockPath, err.osError),
            asset: assetName,
            targetVersion,
          };
        } else {
          throw err;
        }
      }
      if (legacyContended) {
        return {
          ok: false,
          reason: 'replace_failed',
          error: 'Another gbrain upgrade is currently replacing this binary; retry shortly',
          asset: assetName,
          targetVersion,
        };
      }
    }
    const targetState = inspectExistingTarget(swapTarget);
    if (targetState === 'error') {
      return {
        ok: false,
        reason: 'replace_failed',
        error: `Could not stat existing binary at ${swapTarget} before swap`,
        asset: assetName,
        targetVersion,
      };
    }
    let onDisk: string | null = null;
    let probeFailure: { timedOut: boolean; detail?: string } | null = null;
    if (targetState === 'exists') {
      if (readInstalledVersion) {
        onDisk = readInstalledVersion(swapTarget);
      } else {
        const probe = probeInstalledBinaryVersion(swapTarget, versionProbeTimeoutMs);
        if (probe.ok) {
          onDisk = probe.version;
        } else {
          probeFailure = { timedOut: probe.timedOut, detail: probe.detail };
        }
      }
    }
    const onDiskTuple = onDisk ? parseSemver(onDisk) : null;
    const tgtTuple = parseSemver(targetVersion);
    const curTuple = currentVersion ? parseSemver(currentVersion) : null;
    if (targetState === 'exists' && currentVersion !== undefined && !onDiskTuple) {
      const error = probeFailure?.timedOut
        ? `Could not verify version of installed binary at ${swapTarget} before swap: ${probeFailure.detail}`
        : `Could not verify version of installed binary at ${swapTarget} before swap${probeFailure?.detail ? ` (${probeFailure.detail})` : ''}`;
      return {
        ok: false,
        reason: 'replace_failed',
        error,
        asset: assetName,
        targetVersion,
      };
    }
    if (onDiskTuple && tgtTuple && semverGt(onDiskTuple, tgtTuple)) {
      const intentionalWithdrawal =
        expectedVersion !== undefined &&
        curTuple !== null &&
        onDiskTuple.join('.') === curTuple.join('.');
      if (!intentionalWithdrawal) {
        return {
          ok: false,
          reason: 'concurrent_newer',
          error: `Another upgrade already installed newer version ${onDisk}`,
          asset: assetName,
          targetVersion,
        };
      }
    }
    renameSync(staged, swapTarget); // atomic on same fs; old binary intact if this throws
    return { ok: true, asset: assetName, targetVersion };
  } catch (e) {
    return { ok: false, reason: 'replace_failed', error: errMsg(e), asset: assetName, targetVersion };
  } finally {
    if (legacyLock) {
      try {
        await legacyLock.release();
      } catch { // silent-read-ok: best-effort kernel lock release in finally
      }
    }
    if (lock) {
      try {
        await lock.release();
      } catch { // silent-read-ok: best-effort kernel lock release in finally
      }
    }
  }
}

const STALE_STAGE_MAX_AGE_MS = 60 * 60 * 1000;
const STAGE_OWNER_MARKER = '.gbrain-self-update-stage';
const STAGE_OWNER_CONTENT = '{"owner":"gbrain-binary-self-update","v":1}\n';
const STAGE_OWNED_FILE_RE = /^gbrain-[a-z0-9-]+(?:\.tar\.xz)?$/;
const STAGE_OWNED_UNPACK_DIR_RE = /^\.gbrain-unpack\.[A-Za-z0-9._-]+$/;

function canonicalTargetForLock(swapTarget: string): { dir: string; canonicalPath: string } {
  const resolved = resolveSwapTarget(swapTarget);
  let dir = dirname(resolved);
  try {
    dir = realpathSync(dir);
  } catch {
    // silent-read-ok: target directory may not exist yet in synthetic tests
    dir = resolve(dir);
  }
  return { dir, canonicalPath: join(dir, basename(resolved)) };
}

/**
 * Resolve the stable kernel lock path for serializing swaps of `swapTarget`.
 * Co-located in the canonical target binary directory and keyed only by the
 * target basename SHA-256 (mount-path independent so containers mounting the
 * same install directory at different paths share one lock). Shared across
 * distinct `HOME` values and group-writable non-sticky prefixes (pre-created
 * `0660` via `O_CREAT|O_EXCL|O_NOFOLLOW`); single-owner `0600` otherwise.
 */
export function swapLockPathForTarget(swapTarget: string): string {
  const { dir, canonicalPath } = canonicalTargetForLock(swapTarget);
  const digest = createHash('sha256').update(basename(canonicalPath)).digest('hex').slice(0, 32);
  return join(dir, `.gbrain-swap-${digest}.lock`);
}

/**
 * Legacy pre-GST-5160 swap lock path under `~/.gbrain/locks/`. Acquired after
 * the co-located primary lock during rollout so an older in-flight updater and
 * a newly installed updater still serialize their version-check-and-rename
 * critical section when `HOME` is writable; silently skipped on read-only `HOME`.
 */
export function legacyHomeSwapLockPathForTarget(swapTarget: string): string {
  const canonical = resolveSwapTarget(swapTarget);
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const home = homedir();
  const baseDir = home ? join(home, '.gbrain') : join(tmpdir(), 'gbrain');
  return resolve(baseDir, 'locks', `binary-swap-${digest}.lock`);
}

function inspectLegacyLockPresence(lockPath: string): 'exists' | 'missing' | 'inaccessible' {
  try {
    lstatSync(lockPath);
    return 'exists';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return 'missing';
    return 'inaccessible';
  }
}

function prepareSharedSwapLockFile(lockPath: string): void {
  if (process.platform === 'win32') return;
  try {
    const dirSt = lstatSync(dirname(lockPath));
    // Only pre-create group-writable lock files inside non-sticky group-writable
    // directories (e.g. a shared 0775 install prefix); keep single-owner 0600 elsewhere.
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return;
    if ((dirSt.mode & 0o020) === 0 || (dirSt.mode & 0o1000) !== 0) return;
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(lockPath, flags, 0o600);
    try {
      // On Linux without the setgid bit, a new file inherits the creator's primary
      // GID instead of the shared directory's GID; align the open fd to dirSt.gid
      // and only widen to 0660 once the lock's group matches the directory's group.
      try {
        fchownSync(fd, -1, dirSt.gid);
      } catch {
        // silent-read-ok: caller may not belong to dirSt.gid; verified via fstatSync below
      }
      if (fstatSync(fd).gid === dirSt.gid) {
        fchmodSync(fd, 0o660);
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // silent-read-ok: EEXIST (lock already exists) or open error is handled by acquireNativeLock
  }
}

function formatLockPermissionError(lockPath: string, osError: string): string {
  let st: Stats | null = null;
  try {
    st = lstatSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      const dir = dirname(lockPath);
      return `Cannot create upgrade lock in ${dir} (${osError}): install directory is not writable; re-run with write permission to ${dir} or reinstall into a directory you own`;
    }
    return `Cannot access upgrade lock ${lockPath} (${osError}): check directory permissions on ${dirname(lockPath)} or re-run as the directory owner`;
  }
  let dirGid: number | null = null;
  let dirGroupWritable = false;
  try {
    const dirSt = lstatSync(dirname(lockPath));
    dirGid = dirSt.gid;
    dirGroupWritable = (dirSt.mode & 0o020) !== 0;
  } catch {
    // silent-read-ok: best-effort directory metadata lookup for diagnostic message
  }
  const ownerDetail = typeof st.uid === 'number' ? `, owned by uid ${st.uid}, gid ${st.gid}` : '';
  if (dirGroupWritable && dirGid !== null && st.gid !== dirGid) {
    return `Cannot open upgrade lock ${lockPath} (${osError}${ownerDetail}): lock group (${st.gid}) does not match shared directory group (${dirGid}); re-run as uid ${st.uid} or align group/permissions on ${lockPath} (do not unlink an active lock)`;
  }
  return `Cannot open upgrade lock ${lockPath} (${osError}${ownerDetail}): re-run as uid ${st.uid} or fix permissions on ${lockPath} once no other gbrain upgrade is running`;
}

function isLegacyHomeLockIgnorableError(err: unknown): boolean {
  const ignorable = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR']);
  if (isLockOpenFailure(err) && err.osError && ignorable.has(err.osError)) return true;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && ignorable.has(code);
}

function checkSwapLockPathSafe(lockPath: string): string | null {
  try {
    const dirSt = lstatSync(dirname(lockPath));
    if (dirSt.isSymbolicLink()) return `Refusing symlink upgrade lock directory at ${dirname(lockPath)}`;
    if (!dirSt.isDirectory()) return `Refusing non-directory upgrade lock directory at ${dirname(lockPath)}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  try {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink()) return `Refusing symlink upgrade lock at ${lockPath}`;
    if (st.isDirectory()) return `Refusing directory at upgrade lock path ${lockPath}`;
    if (!st.isFile()) return `Refusing non-regular file at upgrade lock path ${lockPath}`;
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function inspectExistingTarget(swapTarget: string): 'exists' | 'missing' | 'error' {
  try {
    lstatSync(swapTarget);
    return 'exists';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    return 'error';
  }
}

function isPosixOwnerConfinedDir(st: Stats, myUid: number | null): boolean {
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (myUid === null) return true;
  return st.uid === myUid && (st.mode & 0o022) === 0;
}

function isPosixOwnedRegularFile(st: Stats, myUid: number | null): boolean {
  if (!st.isFile() || st.isSymbolicLink()) return false;
  if (myUid === null) return true;
  return st.uid === myUid;
}

function sweepStaleStageDirs(dir: string): void {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let entries: string[];
  try {
    const dirSt = lstatSync(dir);
    // Refuse to sweep inside symlinked, non-owned, or group/world-writable
    // directories where another OS user could race a symlink swap between lstat and unlink.
    if (!isPosixOwnerConfinedDir(dirSt, myUid)) return;
    entries = readdirSync(dir);
  } catch { // silent-read-ok: best-effort cleanup of abandoned staging directories
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.startsWith('.gbrain-stage-')) continue;
    const full = join(dir, entry);
    try {
      const st = lstatSync(full);
      if (!isPosixOwnerConfinedDir(st, myUid) || now - st.mtimeMs <= STALE_STAGE_MAX_AGE_MS) continue;
      const markerPath = join(full, STAGE_OWNER_MARKER);
      const markerSt = lstatSync(markerPath);
      if (!isPosixOwnedRegularFile(markerSt, myUid) || markerSt.size > 256) continue;
      if (readFileSync(markerPath, 'utf8') !== STAGE_OWNER_CONTENT) continue;
      const children = readdirSync(full);
      const ownedFiles: string[] = [];
      const ownedUnpackDirs: Array<{ dirPath: string; files: string[] }> = [];
      let allOwned = true;
      for (const child of children) {
        const childPath = join(full, child);
        if (STAGE_OWNED_UNPACK_DIR_RE.test(child)) {
          const childSt = lstatSync(childPath);
          if (!isPosixOwnerConfinedDir(childSt, myUid) || now - childSt.mtimeMs <= STALE_STAGE_MAX_AGE_MS) {
            allOwned = false;
            break;
          }
          const unpackEntries = readdirSync(childPath);
          const unpackFiles: string[] = [];
          for (const unpackChild of unpackEntries) {
            if (unpackChild !== 'gbrain') {
              allOwned = false;
              break;
            }
            const grandPath = join(childPath, unpackChild);
            const grandSt = lstatSync(grandPath);
            if (!isPosixOwnedRegularFile(grandSt, myUid) || now - grandSt.mtimeMs <= STALE_STAGE_MAX_AGE_MS) {
              allOwned = false;
              break;
            }
            unpackFiles.push(grandPath);
          }
          if (!allOwned) break;
          ownedUnpackDirs.push({ dirPath: childPath, files: unpackFiles });
          continue;
        }
        if (child !== STAGE_OWNER_MARKER && !STAGE_OWNED_FILE_RE.test(child)) {
          allOwned = false;
          break;
        }
        const childSt = lstatSync(childPath);
        if (!isPosixOwnedRegularFile(childSt, myUid)) {
          allOwned = false;
          break;
        }
        if (child !== STAGE_OWNER_MARKER) ownedFiles.push(childPath);
      }
      if (!allOwned) continue;
      for (const unpack of ownedUnpackDirs) {
        if (!isPosixOwnerConfinedDir(lstatSync(unpack.dirPath), myUid)) {
          allOwned = false;
          break;
        }
        for (const f of unpack.files) {
          if (!isPosixOwnedRegularFile(lstatSync(f), myUid)) {
            allOwned = false;
            break;
          }
          safeUnlink(f);
        }
        if (!allOwned) break;
        rmdirSync(unpack.dirPath);
      }
      if (!allOwned) continue;
      for (const f of ownedFiles) safeUnlink(f);
      // Unlink the owner marker last so a partial cleanup retains ownership for a future sweep.
      safeUnlink(markerPath);
      rmdirSync(full);
    } catch { // silent-read-ok: best-effort cleanup of abandoned staging directories
    }
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
