/**
 * Red-first regression suite for GST-5160 (PQ Wave 1.2 Phase-1 operational polish):
 * 1. swap-lock-home-scope: co-locate binary swap lock with target binary directory
 *    so distinct HOME values share one lock and read-only HOME environments work safely.
 * 2. zero-byte-sums-retry: --verify-published exits 2 on verification/corrupt-asset failure
 *    (0-byte SHA256SUMS or .sig, missing digests, stale .sig) vs exit 1 on tooling/JSON error.
 * 3. key-recovery-hint: pq_key_unknown / pq_key_revoked recovery hints point at actual
 *    install path via scripts/install.sh + #stable (never unpinned default-branch bun reinstall).
 * 4. digest-streaming-memory: defaultComputeDigest streams in bounded chunks and
 *    runBinarySelfUpdate reuses digests across attestation + signed manifest checks.
 * 5. unpack-subdir-sweep: sweepStaleStageDirs reclaims stale updater-owned .gbrain-unpack.*
 *    subdirectories safely (lstatSync, zero symlink traversal, preserves fresh/unexpected dirs).
 * 6. readInstalledBinaryVersion: 10s probe timeout aligned with defaultSmoke/defaultCheckVersion,
 *    distinguishing timeouts in the replace_failed error message.
 */
import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DEFAULT_SWAP_LOCK_TIMEOUT_MS,
  SHA256SUMS_ASSET_NAME,
  SHA256SUMS_SIG_ASSET_NAME,
  VERSION_PROBE_TIMEOUT_MS,
  defaultComputeDigest,
  legacyHomeSwapLockPathForTarget,
  runBinarySelfUpdate,
  swapLockPathForTarget,
  type ParsedAttestation,
  type ReleaseAsset,
} from '../src/core/binary-self-update.ts';
import { CLI_FLAG_REGISTRY } from '../src/core/cli-flag-registry.generated.ts';
import {
  computeSpkiFingerprint,
  formatSha256Sums,
  signReleaseManifest,
  type ReleaseMlDsa65Key,
} from '../src/core/release-mldsa65.ts';
import { acquireNativeLock } from '../src/core/persistence/native-lock.ts';
import { binaryKeyRecoveryHint } from '../src/commands/upgrade.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = resolve(import.meta.dir, '..');
const VALID_BUILDER = 'https://github.com/garrytan/gbrain/.github/workflows/release.yml@refs/heads/master';

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeEphemeralKey(notBeforeVersion = '0.60.810.0'): { key: ReleaseMlDsa65Key; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const fp = computeSpkiFingerprint(publicKey);
  return {
    key: {
      key_id: fp.defaultKeyId,
      algorithm: 'ML-DSA-65',
      spkiPem: publicKey,
      status: 'active',
      notBeforeVersion,
      notAfterVersion: null,
    },
    privateKeyPem: privateKey,
  };
}

async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst5160-'));
  const isolatedHome = join(dir, '_isolated-home');
  mkdirSync(isolatedHome, { recursive: true });
  try {
    return await withEnv({ HOME: isolatedHome }, () => fn(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildSignedFixture(tag: string, k: { key: ReleaseMlDsa65Key; privateKeyPem: string }, rawBytes: string, archiveBytes?: string) {
  const entries = [{ name: 'gbrain-linux-x64', sha256: sha256Hex(rawBytes) }];
  if (archiveBytes !== undefined) {
    entries.push({ name: 'gbrain-linux-x64.tar.xz', sha256: sha256Hex(archiveBytes) });
  }
  const sums = formatSha256Sums(entries);
  const sig = Buffer.from(
    JSON.stringify(
      signReleaseManifest({
        tag,
        rawSha256Sums: sums,
        privateKeyPem: k.privateKeyPem,
        keyId: k.key.key_id,
      }),
    ),
    'utf8',
  );
  const assets: ReleaseAsset[] = [
    { name: 'gbrain-linux-x64', url: 'https://example.test/gbrain-linux-x64' },
    ...(archiveBytes !== undefined
      ? [{ name: 'gbrain-linux-x64.tar.xz', url: 'https://example.test/gbrain-linux-x64.tar.xz' }]
      : []),
    { name: SHA256SUMS_ASSET_NAME, url: 'https://example.test/SHA256SUMS' },
    { name: SHA256SUMS_SIG_ASSET_NAME, url: 'https://example.test/SHA256SUMS.mldsa65.sig' },
  ];
  const fetchTextAsset = async (url: string) => (url.endsWith('.sig') ? sig : sums);
  const fetchAttestation = async (digest: string): Promise<ParsedAttestation[]> => [
    {
      subjects: [
        {
          name: archiveBytes !== undefined && digest === sha256Hex(archiveBytes) ? 'gbrain-linux-x64.tar.xz' : 'gbrain-linux-x64',
          sha256: digest,
        },
      ],
      builderId: VALID_BUILDER,
    },
  ];
  return { assets, fetchTextAsset, fetchAttestation };
}

describe('GST-5160 item 1: swap-lock-home-scope', () => {
  test('co-locates swap lock with target binary dir, shares lock across distinct HOME values, and succeeds with read-only HOME', async () => {
    await withTmp(async (dir) => {
      const binDir = join(dir, 'shared-bin');
      const linkBinDir = join(dir, 'bin-symlink');
      const homeA = join(dir, 'home-a');
      const homeB = join(dir, 'home-b');
      const roHome = join(dir, 'home-ro');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeA, { recursive: true });
      mkdirSync(homeB, { recursive: true });
      mkdirSync(roHome, { recursive: true });
      symlinkSync(binDir, linkBinDir);
      const target = join(binDir, 'gbrain');
      writeFileSync(target, '#!/bin/sh\necho "gbrain 0.60.810.0"\n', { mode: 0o755 });

      // Lock path must live inside the canonical target binary directory, never under HOME.
      const lockFromA = await withEnv({ HOME: homeA }, () => swapLockPathForTarget(target));
      const lockFromB = await withEnv({ HOME: homeB }, () => swapLockPathForTarget(target));
      const lockFromLink = await withEnv({ HOME: homeB }, () => swapLockPathForTarget(join(linkBinDir, 'gbrain')));

      expect(dirname(lockFromA)).toBe(realpathSync(binDir));
      expect(lockFromA).toBe(lockFromB);
      expect(lockFromLink).toBe(lockFromA);
      expect(lockFromA.startsWith(homeA)).toBe(false);
      expect(lockFromA.startsWith(homeB)).toBe(false);

      // Mutual exclusion across distinct HOME values: a lock held under HOME=homeA blocks HOME=homeB.
      const k1 = makeEphemeralKey('0.60.810.0');
      const rawPayload = '#!/bin/sh\necho "gbrain 0.60.811.0"\n';
      const rel = buildSignedFixture('v0.60.811.0', k1, rawPayload);

      const held = await acquireNativeLock(lockFromA, { timeoutMs: 500 });
      expect(held).not.toBeNull();
      try {
        const blocked = await withEnv({ HOME: homeB }, () =>
          runBinarySelfUpdate(target, {
            platform: 'linux',
            arch: 'x64',
            currentVersion: '0.60.810.0',
            expectedVersion: '0.60.811.0',
            swapLockTimeoutMs: 60,
            keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
            fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
            fetchTextAsset: rel.fetchTextAsset,
            fetchAttestation: rel.fetchAttestation,
            download: async (_url, dest) => writeFileSync(dest, rawPayload),
            readInstalledVersion: () => '0.60.810.0',
            smoke: () => true,
            checkVersion: () => true,
          }),
        );
        expect(blocked.ok).toBe(false);
        expect(blocked.reason).toBe('replace_failed');
      } finally {
        await held!.release();
      }

      // Read-only HOME (0555) must NOT prevent locking and swapping a writable binary prefix.
      chmodSync(roHome, 0o555);
      try {
        const resRo = await withEnv({ HOME: roHome }, () =>
          runBinarySelfUpdate(target, {
            platform: 'linux',
            arch: 'x64',
            currentVersion: '0.60.810.0',
            expectedVersion: '0.60.811.0',
            keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
            fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
            fetchTextAsset: rel.fetchTextAsset,
            fetchAttestation: rel.fetchAttestation,
            download: async (_url, dest) => writeFileSync(dest, rawPayload),
            readInstalledVersion: () => '0.60.810.0',
            smoke: () => true,
            checkVersion: () => true,
          }),
        );
        expect(resRo.ok).toBe(true);
        expect(readFileSync(target, 'utf8')).toBe(rawPayload);
      } finally {
        chmodSync(roHome, 0o755);
      }
    });
  });

  test('uses mount-independent basename lock names, pre-creates 0660 in group-writable prefixes, names lockPath+uid on EACCES, and coordinates with legacy HOME lock', async () => {
    await withTmp(async (dir) => {
      const mountA = join(dir, 'mount-a');
      const mountB = join(dir, 'mount-b');
      const sharedBin = join(dir, 'shared-bin');
      const home = join(dir, 'home');
      mkdirSync(mountA, { recursive: true });
      mkdirSync(mountB, { recursive: true });
      mkdirSync(sharedBin, { recursive: true });
      mkdirSync(home, { recursive: true });

      // Mount-path independence: same binary basename in two different directory paths shares the same lock basename.
      expect(basename(swapLockPathForTarget(join(mountA, 'gbrain')))).toBe(
        basename(swapLockPathForTarget(join(mountB, 'gbrain'))),
      );
      expect(basename(swapLockPathForTarget(join(mountA, 'gbrain')))).not.toBe(
        basename(swapLockPathForTarget(join(mountA, 'gbrain-beta'))),
      );

      const k1 = makeEphemeralKey('0.60.810.0');
      const rawPayload = '#!/bin/sh\necho "gbrain 0.60.811.0"\n';
      const rel = buildSignedFixture('v0.60.811.0', k1, rawPayload);

      // Group-writable non-sticky shared prefix pre-creates lock with 0660 so co-writers in the group do not hit EACCES.
      chmodSync(sharedBin, 0o775);
      const sharedTarget = join(sharedBin, 'gbrain');
      writeFileSync(sharedTarget, '#!/bin/sh\necho "gbrain 0.60.810.0"\n', { mode: 0o755 });
      const resShared = await withEnv({ HOME: home }, () =>
        runBinarySelfUpdate(sharedTarget, {
          platform: 'linux',
          arch: 'x64',
          currentVersion: '0.60.810.0',
          expectedVersion: '0.60.811.0',
          keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
          fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
          fetchTextAsset: rel.fetchTextAsset,
          fetchAttestation: rel.fetchAttestation,
          download: async (_url, dest) => writeFileSync(dest, rawPayload),
          readInstalledVersion: () => '0.60.810.0',
          smoke: () => true,
          checkVersion: () => true,
        }),
      );
      expect(resShared.ok).toBe(true);
      const sharedLock = swapLockPathForTarget(sharedTarget);
      if (process.platform !== 'win32') {
        const sharedLockSt = lstatSync(sharedLock);
        expect(sharedLockSt.mode & 0o777).toBe(0o660);
        expect(sharedLockSt.gid).toBe(lstatSync(sharedBin).gid);
      }

      // Single-owner 0700 prefix keeps lock 0600, and an unreadable lock fails closed naming lockPath + uid.
      const privateBin = join(dir, 'private-bin');
      mkdirSync(privateBin, { recursive: true, mode: 0o700 });
      chmodSync(privateBin, 0o700);
      const privateTarget = join(privateBin, 'gbrain');
      writeFileSync(privateTarget, '#!/bin/sh\necho "gbrain 0.60.810.0"\n', { mode: 0o755 });
      const privateLock = swapLockPathForTarget(privateTarget);
      writeFileSync(privateLock, '', { mode: 0o600 });
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        chmodSync(privateLock, 0o000);
        try {
          const blockedPerm = await withEnv({ HOME: home }, () =>
            runBinarySelfUpdate(privateTarget, {
              platform: 'linux',
              arch: 'x64',
              currentVersion: '0.60.810.0',
              expectedVersion: '0.60.811.0',
              keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
              fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
              fetchTextAsset: rel.fetchTextAsset,
              fetchAttestation: rel.fetchAttestation,
              download: async (_url, dest) => writeFileSync(dest, rawPayload),
              readInstalledVersion: () => '0.60.810.0',
              smoke: () => true,
              checkVersion: () => true,
            }),
          );
          expect(blockedPerm.ok).toBe(false);
          expect(blockedPerm.reason).toBe('replace_failed');
          expect(blockedPerm.error).toContain(privateLock);
          expect(blockedPerm.error).toContain('EACCES');
          expect(blockedPerm.error).toContain(`uid ${process.getuid()}`);
          expect(blockedPerm.error).not.toContain(`remove ${privateLock}`);
        } finally {
          chmodSync(privateLock, 0o600);
        }

        // Missing lock inside an unwritable binary directory names the directory, not a nonexistent lock owner.
        const roMidBin = join(dir, 'ro-mid-bin');
        mkdirSync(roMidBin, { recursive: true, mode: 0o700 });
        const roMidTarget = join(roMidBin, 'gbrain');
        writeFileSync(roMidTarget, '#!/bin/sh\necho "gbrain 0.60.810.0"\n', { mode: 0o755 });
        try {
          const blockedDir = await withEnv({ HOME: home }, () =>
            runBinarySelfUpdate(roMidTarget, {
              platform: 'linux',
              arch: 'x64',
              currentVersion: '0.60.810.0',
              expectedVersion: '0.60.811.0',
              keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
              fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
              fetchTextAsset: rel.fetchTextAsset,
              fetchAttestation: rel.fetchAttestation,
              download: async (_url, dest) => {
                writeFileSync(dest, rawPayload);
                chmodSync(roMidBin, 0o555);
              },
              readInstalledVersion: () => '0.60.810.0',
              smoke: () => true,
              checkVersion: () => true,
            }),
          );
          expect(blockedDir.ok).toBe(false);
          expect(blockedDir.reason).toBe('replace_failed');
          expect(blockedDir.error).toContain('not writable');
          expect(blockedDir.error).toContain(realpathSync(roMidBin));
          expect(blockedDir.error).not.toContain('owned by uid');
        } finally {
          chmodSync(roMidBin, 0o700);
        }
      }

      // Rollout cut-over coordination: holding the legacy ~/.gbrain/locks/binary-swap-*.lock serializes the new updater.
      const legacyLockPath = await withEnv({ HOME: home }, () => legacyHomeSwapLockPathForTarget(privateTarget));
      const legacyHeld = await acquireNativeLock(legacyLockPath, { timeoutMs: 500 });
      expect(legacyHeld).not.toBeNull();
      try {
        const blockedByLegacy = await withEnv({ HOME: home }, () =>
          runBinarySelfUpdate(privateTarget, {
            platform: 'linux',
            arch: 'x64',
            currentVersion: '0.60.810.0',
            expectedVersion: '0.60.811.0',
            swapLockTimeoutMs: 80,
            keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
            fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
            fetchTextAsset: rel.fetchTextAsset,
            fetchAttestation: rel.fetchAttestation,
            download: async (_url, dest) => writeFileSync(dest, rawPayload),
            readInstalledVersion: () => '0.60.810.0',
            smoke: () => true,
            checkVersion: () => true,
          }),
        );
        expect(blockedByLegacy.ok).toBe(false);
        expect(blockedByLegacy.reason).toBe('replace_failed');
        expect(blockedByLegacy.error).toContain('Another gbrain upgrade is currently replacing this binary');
      } finally {
        await legacyHeld!.release();
      }

      // Existing inaccessible legacy HOME lock (e.g. 0600 held by a privileged old updater) MUST fail closed, never be skipped.
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        chmodSync(legacyLockPath, 0o000);
        try {
          const blockedLegacyPerm = await withEnv({ HOME: home }, () =>
            runBinarySelfUpdate(privateTarget, {
              platform: 'linux',
              arch: 'x64',
              currentVersion: '0.60.810.0',
              expectedVersion: '0.60.811.0',
              keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
              fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
              fetchTextAsset: rel.fetchTextAsset,
              fetchAttestation: rel.fetchAttestation,
              download: async (_url, dest) => writeFileSync(dest, rawPayload),
              readInstalledVersion: () => '0.60.810.0',
              smoke: () => true,
              checkVersion: () => true,
            }),
          );
          expect(blockedLegacyPerm.ok).toBe(false);
          expect(blockedLegacyPerm.reason).toBe('replace_failed');
          expect(blockedLegacyPerm.error).toContain(legacyLockPath);
          expect(blockedLegacyPerm.error).toContain('EACCES');
        } finally {
          chmodSync(legacyLockPath, 0o600);
        }
      }
    });
  });
});

describe('GST-5160 item 2: --verify-published exit 2 on corrupt/incomplete published assets vs exit 1 on tooling/JSON error', () => {
  test('0-byte SHA256SUMS and 0-byte .sig exit 2 while malformed digests JSON exits 1', async () => {
    await withTmp(async (dir) => {
      const k1 = makeEphemeralKey('0.60.810.0');
      const krPath = join(dir, 'keyring.json');
      writeFileSync(krPath, JSON.stringify({ enforcedFromVersion: '0.60.810.0', keys: [k1.key] }));
      const assetsJson = join(dir, 'assets.json');
      writeFileSync(
        assetsJson,
        JSON.stringify({
          assets: [{ name: 'gbrain-linux-x64', digest: `sha256:${sha256Hex('payload')}` }],
        }),
      );

      const zeroSums = join(dir, 'SHA256SUMS.zero');
      writeFileSync(zeroSums, '');
      const rZeroSums = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', zeroSums,
          '--digests-json', assetsJson,
          '--expected-assets', 'gbrain-linux-x64',
        ],
        { encoding: 'utf8' },
      );
      expect(rZeroSums.status).toBe(2);

      const goodSums = join(dir, 'SHA256SUMS.good');
      writeFileSync(goodSums, formatSha256Sums([{ name: 'gbrain-linux-x64', sha256: sha256Hex('payload') }]));
      const zeroSig = join(dir, 'SHA256SUMS.mldsa65.sig.zero');
      writeFileSync(zeroSig, '');
      const rZeroSig = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', goodSums,
          '--sig', zeroSig,
          '--digests-json', assetsJson,
          '--expected-assets', 'gbrain-linux-x64',
        ],
        { encoding: 'utf8' },
      );
      expect(rZeroSig.status).toBe(2);

      const badJson = join(dir, 'bad-assets.json');
      writeFileSync(badJson, '{not valid json');
      const rBadJson = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', goodSums,
          '--digests-json', badJson,
          '--expected-assets', 'gbrain-linux-x64',
        ],
        { encoding: 'utf8' },
      );
      expect(rBadJson.status).toBe(1);

      // Corrupt CDN download: local SHA256SUMS is 0 bytes while assets.json reports non-zero healthy SHA256SUMS -> exit 1 (abort, never repair healthy release)
      const goodSumsBytes = formatSha256Sums([{ name: 'gbrain-linux-x64', sha256: sha256Hex('payload') }]);
      const healthyMetaJson = join(dir, 'healthy-meta-assets.json');
      writeFileSync(
        healthyMetaJson,
        JSON.stringify({
          assets: [
            { name: 'gbrain-linux-x64', digest: `sha256:${sha256Hex('payload')}` },
            { name: 'SHA256SUMS', size: goodSumsBytes.length, digest: `sha256:${sha256Hex(goodSumsBytes)}` },
          ],
        }),
      );
      const rCdnCorrupt = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', zeroSums,
          '--digests-json', healthyMetaJson,
          '--expected-assets', 'gbrain-linux-x64',
        ],
        { encoding: 'utf8' },
      );
      expect(rCdnCorrupt.status).toBe(1);
      expect(rCdnCorrupt.stderr).toContain('does not match release API size');

      // Published 0-byte SHA256SUMS confirmed by assets.json (size=0 + empty sha256) -> exit 2 (trigger repair)
      const zeroMetaJson = join(dir, 'zero-meta-assets.json');
      writeFileSync(
        zeroMetaJson,
        JSON.stringify({
          assets: [
            { name: 'gbrain-linux-x64', digest: `sha256:${sha256Hex('payload')}` },
            { name: 'SHA256SUMS', size: 0, digest: `sha256:${sha256Hex('')}` },
          ],
        }),
      );
      const rPublishedZero = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', zeroSums,
          '--digests-json', zeroMetaJson,
          '--expected-assets', 'gbrain-linux-x64',
        ],
        { encoding: 'utf8' },
      );
      expect(rPublishedZero.status).toBe(2);
    });
  });
});

describe('GST-5160 item 3: key-recovery-hint points at actual install path + #stable (never unpinned default branch)', () => {
  test('binaryKeyRecoveryHint formats exact standalone binary reinstall path and #stable Bun fallback without pinning unverified/revoked tags', async () => {
    await withTmp(async (dir) => {
      const teamBin = join(dir, 'my team', 'bin');
      const stdBin = join(dir, 'std-bin');
      const linkDir = join(dir, 'link-bin');
      const toolsDir = join(dir, 'tools');
      mkdirSync(teamBin, { recursive: true });
      mkdirSync(stdBin, { recursive: true });
      mkdirSync(linkDir, { recursive: true });
      mkdirSync(toolsDir, { recursive: true });

      const teamExe = join(teamBin, 'gbrain');
      const stdExe = join(stdBin, 'gbrain');
      const linkedExe = join(linkDir, 'gbrain');
      const altExe = join(toolsDir, 'gbrain-linux-x64');
      writeFileSync(teamExe, '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(stdExe, '#!/bin/sh\n', { mode: 0o755 });
      symlinkSync(stdExe, linkedExe);
      writeFileSync(altExe, '#!/bin/sh\n', { mode: 0o755 });

      const resolvedTeamBin = realpathSync(teamBin);
      const resolvedStdBin = realpathSync(stdBin);
      const resolvedStdExe = realpathSync(stdExe);
      const resolvedToolsDir = realpathSync(toolsDir);
      const resolvedAltExe = realpathSync(altExe);

      const stableUnknown = binaryKeyRecoveryHint({
        execPath: teamExe,
        channel: 'stable',
        reason: 'pq_key_unknown',
        targetVersion: '0.60.810.0',
      });
      expect(stableUnknown).toContain('https://raw.githubusercontent.com/garrytan/gbrain/stable/scripts/install.sh');
      expect(stableUnknown).toContain(`--no-init --prefix '${resolvedTeamBin}'`);
      expect(stableUnknown).not.toContain('--version');
      expect(stableUnknown).toContain('github:garrytan/gbrain#stable');
      expect(stableUnknown).not.toMatch(/github:garrytan\/gbrain(?![#])/);

      // Alpha unknown key resolves symlinks, stages #stable in a private sibling temp dir, runs --swap-only there,
      // and only atomically replaces the live executable after alpha verifies (never downgrading live binary on failure
      // and never pinning the rejected alpha tag).
      const alphaUnknown = binaryKeyRecoveryHint({
        execPath: linkedExe,
        channel: 'alpha',
        reason: 'pq_key_unknown',
        targetVersion: '0.60.811.0',
      });
      expect(alphaUnknown).toContain('https://raw.githubusercontent.com/garrytan/gbrain/stable/VERSION');
      expect(alphaUnknown).toContain('https://raw.githubusercontent.com/garrytan/gbrain/stable/scripts/install.sh');
      expect(alphaUnknown).toContain(`mktemp -d '${join(resolvedStdBin, '.gbrain-recover.XXXXXX')}'`);
      expect(alphaUnknown).toContain('--no-init --prefix "$d" --version "v$v"');
      expect(alphaUnknown).toContain('"$d/gbrain" upgrade --channel alpha --swap-only');
      expect(alphaUnknown).toContain(`mv -f "$d/gbrain" '${resolvedStdExe}'`);
      expect(alphaUnknown).not.toContain('--version v0.60.811.0');
      expect(alphaUnknown).toContain('github:garrytan/gbrain#stable');
      expect(alphaUnknown).not.toMatch(/github:garrytan\/gbrain(?![#])/);

      // Revoked key must NEVER tell the user to install --version v<revoked-tag>
      const alphaRevoked = binaryKeyRecoveryHint({
        execPath: stdExe,
        channel: 'alpha',
        reason: 'pq_key_revoked',
        targetVersion: '0.60.811.0',
      });
      expect(alphaRevoked).toContain('--no-init --prefix "$d" --version "v$v"');
      expect(alphaRevoked).toContain(`mv -f "$d/gbrain" '${resolvedStdExe}'`);
      expect(alphaRevoked).not.toContain('--version v0.60.811.0');
      expect(alphaRevoked).toContain('github:garrytan/gbrain#stable');

      // Non-canonical executable basename (gbrain-linux-x64 and gbrain.exe on Unix) is handled explicitly on both channels
      const nonCanonicalAlpha = binaryKeyRecoveryHint({
        execPath: altExe,
        channel: 'alpha',
        reason: 'pq_key_unknown',
        targetVersion: '0.60.811.0',
      });
      expect(nonCanonicalAlpha).toContain(`mktemp -d '${join(resolvedToolsDir, '.gbrain-recover.XXXXXX')}'`);
      expect(nonCanonicalAlpha).toContain('"$d/gbrain" upgrade --channel alpha --swap-only');
      expect(nonCanonicalAlpha).toContain(`mv -f "$d/gbrain" '${resolvedAltExe}'`);
      expect(nonCanonicalAlpha).not.toContain('--version v0.60.811.0');

      const nonCanonicalStable = binaryKeyRecoveryHint({
        execPath: altExe,
        channel: 'stable',
        reason: 'pq_key_unknown',
        targetVersion: '0.60.810.0',
      });
      expect(nonCanonicalStable).toContain(resolvedAltExe);
      expect(nonCanonicalStable).toContain('will not replace gbrain-linux-x64');
      expect(nonCanonicalStable).not.toContain('--version');

      const exeFile = join(toolsDir, 'gbrain.exe');
      writeFileSync(exeFile, '#!/bin/sh\n', { mode: 0o755 });
      const resolvedExeFile = realpathSync(exeFile);
      const exeStable = binaryKeyRecoveryHint({
        execPath: exeFile,
        channel: 'stable',
        reason: 'pq_key_unknown',
        targetVersion: '0.60.810.0',
      });
      expect(exeStable).toContain('will not replace gbrain.exe');
      expect(exeStable).toContain(resolvedExeFile);
      const exeAlpha = binaryKeyRecoveryHint({
        execPath: exeFile,
        channel: 'alpha',
        reason: 'pq_key_unknown',
        targetVersion: '0.60.811.0',
      });
      expect(exeAlpha).toContain(`mv -f "$d/gbrain" '${resolvedExeFile}'`);
      expect(exeAlpha).toContain('"$d/gbrain" upgrade --channel alpha --swap-only');

      // Hint helper must NOT leak install.sh flags (--no-init) into upgrade / post-upgrade CLI flag registry
      expect(CLI_FLAG_REGISTRY.upgrade).not.toContain('--no-init');
      expect(CLI_FLAG_REGISTRY['post-upgrade']).not.toContain('--no-init');
    });
  });
});

describe('GST-5160 item 4: digest-streaming-memory', () => {
  test('defaultComputeDigest streams multi-chunk (>2 MiB) and empty files with exact SHA-256 and avoids readFileSync', async () => {
    await withTmp(async (dir) => {
      const emptyFile = join(dir, 'empty.bin');
      writeFileSync(emptyFile, Buffer.alloc(0));
      expect(defaultComputeDigest(emptyFile)).toBe(sha256Hex(Buffer.alloc(0)));

      // 2.25 MiB non-repeating buffer crossing multiple 512 KiB chunks + trailing partial chunk
      const size = 2 * 1024 * 1024 + 262_147;
      const bigBuf = Buffer.alloc(size);
      for (let i = 0; i + 4 <= size; i += 4) bigBuf.writeUInt32LE((i * 2654435761) >>> 0, i);
      for (let i = size - (size % 4); i < size; i++) bigBuf[i] = i & 0xff;
      const bigFile = join(dir, 'big.bin');
      writeFileSync(bigFile, bigBuf);
      expect(defaultComputeDigest(bigFile)).toBe(sha256Hex(bigBuf));

      // Also verify a 16 MiB sparse file (32 x 512 KiB chunks) hashes accurately without OOM.
      const sparseFile = join(dir, 'sparse-16m.bin');
      const sparseSize = 16 * 1024 * 1024;
      const expectedHash = createHash('sha256');
      const zeroChunk = Buffer.alloc(1024 * 1024);
      const firstChunk = Buffer.alloc(1024 * 1024);
      firstChunk.write('START-MARKER', 0, 'utf8');
      const lastChunk = Buffer.alloc(1024 * 1024);
      lastChunk.write('END-MARKER', lastChunk.length - 10, 'utf8');
      expectedHash.update(firstChunk);
      for (let i = 1; i < 15; i++) expectedHash.update(zeroChunk);
      expectedHash.update(lastChunk);
      const fd = openSync(sparseFile, 'w');
      try {
        writeSync(fd, Buffer.from('START-MARKER', 'utf8'), 0, 12, 0);
        writeSync(fd, Buffer.from('END-MARKER', 'utf8'), 0, 10, sparseSize - 10);
      } finally {
        closeSync(fd);
      }
      expect(defaultComputeDigest(sparseFile)).toBe(expectedHash.digest('hex'));

      // Verify defaultComputeDigest streams with readSync rather than whole-file readFileSync.
      const fnBody = defaultComputeDigest.toString();
      expect(fnBody).toContain('readSync');
      expect(fnBody).not.toContain('readFileSync');
    });
  });

  test('runBinarySelfUpdate reuses computed digest across attestation and signed manifest checks (once per file, never twice)', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey('0.60.810.0');
      const rawBytes = 'RAW_BINARY_BYTES';
      const arcBytes = 'ARCHIVE_BYTES';
      const rel = buildSignedFixture('v0.60.810.0', k1, rawBytes, arcBytes);

      // Archive path: 1 digest for archive (reused for attestation + PQ manifest) + 1 digest for extracted binary
      const archiveCalls: string[] = [];
      const resArc = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        archiveSupported: () => true,
        download: async (_url, dest) => writeFileSync(dest, arcBytes),
        extractArchive: (_arc, dest) => writeFileSync(dest, rawBytes),
        computeDigest: (p) => {
          archiveCalls.push(p);
          return defaultComputeDigest(p);
        },
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resArc.ok).toBe(true);
      expect(archiveCalls.filter((p) => p.endsWith('.tar.xz'))).toHaveLength(1);
      expect(archiveCalls.filter((p) => !p.endsWith('.tar.xz'))).toHaveLength(1);

      // Raw binary fallback path: 1 digest total (reused for attestation + PQ manifest)
      const rawCalls: string[] = [];
      const resRaw = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        archiveSupported: () => false,
        download: async (_url, dest) => writeFileSync(dest, rawBytes),
        computeDigest: (p) => {
          rawCalls.push(p);
          return defaultComputeDigest(p);
        },
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resRaw.ok).toBe(true);
      expect(rawCalls).toHaveLength(1);
    });
  });
});

describe('GST-5160 item 5: unpack-subdir-sweep', () => {
  test('reclaims stale updater-owned .gbrain-unpack.* subdirectories while refusing symlinks, unexpected files, and fresh unpack dirs', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const marker = '{"owner":"gbrain-binary-self-update","v":1}\n';

      // 1. Stale stage dir left by SIGKILL mid-extract with .gbrain-unpack.abc123/gbrain -> MUST be reclaimed
      const staleMidExtract = join(dir, '.gbrain-stage-mid-extract');
      const unpackWithBin = join(staleMidExtract, '.gbrain-unpack.abc123');
      mkdirSync(unpackWithBin, { recursive: true });
      writeFileSync(join(staleMidExtract, '.gbrain-self-update-stage'), marker);
      writeFileSync(join(staleMidExtract, 'gbrain-linux-x64.tar.xz'), 'partial-archive');
      writeFileSync(join(unpackWithBin, 'gbrain'), 'partial-binary');
      utimesSync(join(unpackWithBin, 'gbrain'), twoHoursAgo, twoHoursAgo);
      utimesSync(unpackWithBin, twoHoursAgo, twoHoursAgo);
      utimesSync(staleMidExtract, twoHoursAgo, twoHoursAgo);

      // 2. Stale stage dir with empty .gbrain-unpack.empty1 -> MUST be reclaimed
      const staleEmptyUnpack = join(dir, '.gbrain-stage-empty-unpack');
      const unpackEmpty = join(staleEmptyUnpack, '.gbrain-unpack.empty1');
      mkdirSync(unpackEmpty, { recursive: true });
      writeFileSync(join(staleEmptyUnpack, '.gbrain-self-update-stage'), marker);
      utimesSync(unpackEmpty, twoHoursAgo, twoHoursAgo);
      utimesSync(staleEmptyUnpack, twoHoursAgo, twoHoursAgo);

      // 3. Stale stage dir with SYMLINKED .gbrain-unpack.evil -> outsideDir -> MUST NOT sweep & outsideDir untouched!
      const outsideDir = join(dir, 'outside-precious');
      mkdirSync(outsideDir);
      writeFileSync(join(outsideDir, 'gbrain'), 'DO-NOT-DELETE');
      const symlinkUnpackStage = join(dir, '.gbrain-stage-symlink-unpack');
      mkdirSync(symlinkUnpackStage);
      writeFileSync(join(symlinkUnpackStage, '.gbrain-self-update-stage'), marker);
      symlinkSync(outsideDir, join(symlinkUnpackStage, '.gbrain-unpack.evil'));
      utimesSync(symlinkUnpackStage, twoHoursAgo, twoHoursAgo);

      // 4. Stale stage dir with symlinked gbrain INSIDE .gbrain-unpack.symfile -> MUST NOT sweep & target untouched!
      const outsideTarget = join(dir, 'outside-file');
      writeFileSync(outsideTarget, 'KEEP-ME');
      const symlinkGrandchildStage = join(dir, '.gbrain-stage-symlink-grandchild');
      const unpackSymFile = join(symlinkGrandchildStage, '.gbrain-unpack.symfile');
      mkdirSync(unpackSymFile, { recursive: true });
      writeFileSync(join(symlinkGrandchildStage, '.gbrain-self-update-stage'), marker);
      symlinkSync(outsideTarget, join(unpackSymFile, 'gbrain'));
      utimesSync(unpackSymFile, twoHoursAgo, twoHoursAgo);
      utimesSync(symlinkGrandchildStage, twoHoursAgo, twoHoursAgo);

      // 5. Stale stage dir with unexpected file inside .gbrain-unpack.extra -> MUST NOT sweep
      const extraFileStage = join(dir, '.gbrain-stage-extra-in-unpack');
      const unpackExtra = join(extraFileStage, '.gbrain-unpack.extra');
      mkdirSync(unpackExtra, { recursive: true });
      writeFileSync(join(extraFileStage, '.gbrain-self-update-stage'), marker);
      writeFileSync(join(unpackExtra, 'not-gbrain.txt'), 'keep');
      utimesSync(join(unpackExtra, 'not-gbrain.txt'), twoHoursAgo, twoHoursAgo);
      utimesSync(unpackExtra, twoHoursAgo, twoHoursAgo);
      utimesSync(extraFileStage, twoHoursAgo, twoHoursAgo);

      // 6. Stale outer stage dir with a FRESH .gbrain-unpack.active (mtime = now) -> MUST NOT sweep
      const freshUnpackStage = join(dir, '.gbrain-stage-fresh-unpack');
      const unpackFresh = join(freshUnpackStage, '.gbrain-unpack.active');
      mkdirSync(unpackFresh, { recursive: true });
      writeFileSync(join(freshUnpackStage, '.gbrain-self-update-stage'), marker);
      writeFileSync(join(unpackFresh, 'gbrain'), 'actively-unpacking');
      utimesSync(freshUnpackStage, twoHoursAgo, twoHoursAgo);

      // Trigger sweepStaleStageDirs via runBinarySelfUpdate (fetchRelease returns null so no download occurs)
      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        fetchRelease: async () => null,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('fetch_failed');

      expect(existsSync(staleMidExtract)).toBe(false);
      expect(existsSync(staleEmptyUnpack)).toBe(false);

      expect(existsSync(symlinkUnpackStage)).toBe(true);
      expect(readFileSync(join(outsideDir, 'gbrain'), 'utf8')).toBe('DO-NOT-DELETE');

      expect(existsSync(symlinkGrandchildStage)).toBe(true);
      expect(readFileSync(outsideTarget, 'utf8')).toBe('KEEP-ME');

      expect(existsSync(extraFileStage)).toBe(true);
      expect(readFileSync(join(unpackExtra, 'not-gbrain.txt'), 'utf8')).toBe('keep');

      expect(existsSync(freshUnpackStage)).toBe(true);
      expect(readFileSync(join(unpackFresh, 'gbrain'), 'utf8')).toBe('actively-unpacking');

      // 7. Group-writable shared prefix (0775) -> MUST NOT sweep stale unpack trees (prevents cross-user symlink-swap unlink)
      if (process.platform !== 'win32') {
        const sharedDir = join(dir, 'shared-prefix');
        mkdirSync(sharedDir, { recursive: true });
        chmodSync(sharedDir, 0o775);
        const sharedTarget = join(sharedDir, 'gbrain');
        writeFileSync(sharedTarget, '#!/bin/sh\necho "gbrain 0.60.810.0"\n', { mode: 0o755 });
        const sharedStage = join(sharedDir, '.gbrain-stage-shared-stale');
        const sharedUnpack = join(sharedStage, '.gbrain-unpack.abc');
        mkdirSync(sharedUnpack, { recursive: true });
        writeFileSync(join(sharedStage, '.gbrain-self-update-stage'), marker);
        writeFileSync(join(sharedUnpack, 'gbrain'), 'keep-in-shared');
        utimesSync(join(sharedUnpack, 'gbrain'), twoHoursAgo, twoHoursAgo);
        utimesSync(sharedUnpack, twoHoursAgo, twoHoursAgo);
        utimesSync(sharedStage, twoHoursAgo, twoHoursAgo);

        await runBinarySelfUpdate(sharedTarget, {
          platform: 'linux',
          arch: 'x64',
          fetchRelease: async () => null,
        });
        expect(existsSync(sharedStage)).toBe(true);
        expect(readFileSync(join(sharedUnpack, 'gbrain'), 'utf8')).toBe('keep-in-shared');
      }
    });
  });
});

describe('GST-5160 item 6: readInstalledBinaryVersion 10s probe timeout & timeout error distinction', () => {
  test('aligns VERSION_PROBE_TIMEOUT_MS to 10_000, sets swap lock wait > probe timeout, hard-kills TERM-ignoring probes with SIGKILL, and distinguishes timeouts', async () => {
    expect(VERSION_PROBE_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_SWAP_LOCK_TIMEOUT_MS).toBeGreaterThan(VERSION_PROBE_TIMEOUT_MS);

    await withTmp(async (dir) => {
      const k1 = makeEphemeralKey('0.60.810.0');
      const rawPayload = '#!/bin/sh\necho "gbrain 0.60.811.0"\n';
      const rel = buildSignedFixture('v0.60.811.0', k1, rawPayload);

      // Hanging existing binary that ignores SIGTERM -> MUST be hard-killed by SIGKILL before writing sentinel
      const slowTarget = join(dir, 'gbrain-slow');
      const survivedSentinel = join(dir, 'term-ignored-survived');
      writeFileSync(
        slowTarget,
        `#!/bin/sh\ntrap '' TERM\nsleep 2\necho SURVIVED > ${JSON.stringify(survivedSentinel)}\n`,
        { mode: 0o755 },
      );
      const resTimeout = await runBinarySelfUpdate(slowTarget, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        expectedVersion: '0.60.811.0',
        versionProbeTimeoutMs: 120,
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resTimeout.ok).toBe(false);
      expect(resTimeout.reason).toBe('replace_failed');
      expect(resTimeout.error).toContain('timed out');
      expect(resTimeout.error).toContain('120ms');
      expect(existsSync(survivedSentinel)).toBe(false);

      // Broken (non-timeout) existing binary -> replace_failed WITHOUT claiming a timeout
      const brokenTarget = join(dir, 'gbrain-broken');
      writeFileSync(brokenTarget, '#!/bin/sh\necho "not gbrain"\n', { mode: 0o755 });
      const resBroken = await runBinarySelfUpdate(brokenTarget, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        expectedVersion: '0.60.811.0',
        versionProbeTimeoutMs: 2_000,
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resBroken.ok).toBe(false);
      expect(resBroken.reason).toBe('replace_failed');
      expect(resBroken.error).toContain('Could not verify version');
      expect(resBroken.error).not.toContain('timed out');
    });
  });
});