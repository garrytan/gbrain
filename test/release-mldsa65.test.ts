/**
 * Offline FIPS 204 ML-DSA-65 release signing & binary self-update verification (GST-5003).
 *
 * Covers:
 * - Pure cryptographic framing, strict SHA256SUMS parsing, signature envelope validation,
 *   domain separation, tag binding, key rotation/retiring/revoked lifecycle, and multi-sig envelopes.
 * - scripts/release-keygen-mldsa65.ts (0600 exclusive private file, never leaks private key to stdout/stderr).
 * - scripts/release-sign-mldsa65.ts (rollout safety, fail-closed checks, self-verify, --verify-only).
 * - runBinarySelfUpdate integration (archive + extracted dual-hash, raw fallback, tampered manifest/binary,
 *   tag-swap replay, unknown/revoked key, enforced missing .sig vs historical pre-enforcement fallback,
 *   Phase-0 dormant upgrade to Phase-1 signed release, pre-download downgrade & tag pinning).
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { acquireNativeLock } from '../src/core/persistence/native-lock.ts';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  EXPECTED_BUILDER_IDS,
  MLDSA65_ENFORCED_FROM_VERSION,
  RELEASE_MLDSA65_KEYRING,
  SHA256SUMS_ASSET_NAME,
  SHA256SUMS_SIG_ASSET_NAME,
  defaultCheckVersion,
  defaultDownload,
  fetchAlphaRelease,
  fetchReleaseByTag,
  runBinarySelfUpdate,
  swapLockPathForTarget,
  type ParsedAttestation,
  type ReleaseAsset,
} from '../src/core/binary-self-update.ts';
import {
  MLDSA65_SIGNATURE_BYTES,
  buildSigningPayload,
  computeSpkiFingerprint,
  formatSha256Sums,
  isSignatureRequiredForVersion,
  parseSha256Sums,
  parseSignatureEnvelope,
  signKeyEndorsement,
  signReleaseManifest,
  validateKeyringConfig,
  verifyReleaseManifestSignature,
  type ReleaseMlDsa65Key,
  type ReleaseMlDsa65KeyringConfig,
} from '../src/core/release-mldsa65.ts';

const ROOT = join(import.meta.dir, '..');
const VALID_BUILDER = EXPECTED_BUILDER_IDS[0]!;

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeEphemeralKey(opts: {
  keyId?: string;
  status?: ReleaseMlDsa65Key['status'];
  notBeforeVersion?: string | null;
  notAfterVersion?: string | null;
} = {}): { privateKeyPem: string; key: ReleaseMlDsa65Key; spkiSha256: string } {
  const kp = generateKeyPairSync('ml-dsa-65', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const fp = computeSpkiFingerprint(kp.publicKey);
  const key_id = opts.keyId ?? fp.defaultKeyId;
  return {
    privateKeyPem: kp.privateKey,
    spkiSha256: fp.sha256,
    key: {
      key_id,
      algorithm: 'ML-DSA-65',
      spkiPem: kp.publicKey,
      status: opts.status ?? 'active',
      notBeforeVersion: opts.notBeforeVersion === undefined ? null : opts.notBeforeVersion,
      notAfterVersion: opts.notAfterVersion === undefined ? null : opts.notAfterVersion,
    },
  };
}

async function withTmp<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-mldsa65-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('SHA256SUMS formatting & strict parsing', () => {
  test('formats sorted canonical basenames and round-trips cleanly', () => {
    const raw = formatSha256Sums([
      { name: 'gbrain-linux-x64', sha256: 'b'.repeat(64) },
      { name: 'gbrain-darwin-arm64', sha256: 'a'.repeat(64) },
      { name: 'gbrain-linux-x64.tar.xz', sha256: 'c'.repeat(64) },
    ]);
    expect(raw.toString('utf8')).toBe(
      `${'a'.repeat(64)}  gbrain-darwin-arm64\n${'b'.repeat(64)}  gbrain-linux-x64\n${'c'.repeat(64)}  gbrain-linux-x64.tar.xz\n`,
    );
    const parsed = parseSha256Sums(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.entries.get('gbrain-darwin-arm64')).toBe('a'.repeat(64));
      expect(parsed.entries.get('gbrain-linux-x64')).toBe('b'.repeat(64));
      expect(parsed.entries.get('gbrain-linux-x64.tar.xz')).toBe('c'.repeat(64));
    }
  });

  test('rejects duplicates, unsorted names, path traversal, binary mode *, CRLF, BOM, NUL, and missing trailing LF', () => {
    const h = 'a'.repeat(64);
    const badInputs = [
      Buffer.from(''),
      Buffer.from(`${h}  gbrain-linux-x64`), // missing trailing LF
      Buffer.from(`${h}  gbrain-linux-x64\r\n`), // CRLF
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${h}  gbrain-linux-x64\n`)]), // BOM
      Buffer.from(`${h} *gbrain-linux-x64\n`), // binary mode marker
      Buffer.from(`${h}  ../gbrain-linux-x64\n`), // path traversal
      Buffer.from(`${h}  dir/gbrain-linux-x64\n`), // slash
      Buffer.from(`${h}  gbrain..linux\n`), // double dot
      Buffer.from(`${h}  gbrain-linux-x64\n${h}  gbrain-linux-x64\n`), // duplicate
      Buffer.from(`${h}  gbrain-linux-x64\n${h}  gbrain-darwin-arm64\n`), // unsorted
      Buffer.from(`${h}  gbrain-linux-x64\n\n`), // blank line
      Buffer.from(`${'A'.repeat(64)}  gbrain-linux-x64\n`), // uppercase hex
      Buffer.from(`${h}  gbrain-linux-x64\0\n`), // NUL
    ];
    for (const bad of badInputs) {
      expect(parseSha256Sums(bad).ok).toBe(false);
    }
  });
});

describe('ML-DSA-65 release manifest signing & offline verification', () => {
  const sums = formatSha256Sums([
    { name: 'gbrain-darwin-arm64', sha256: sha256Hex('darwin-bin') },
    { name: 'gbrain-linux-x64', sha256: sha256Hex('linux-bin') },
    { name: 'gbrain-linux-x64.tar.xz', sha256: sha256Hex('linux-archive') },
  ]);

  test('valid sign + verify round-trip succeeds with exact 3309-byte ML-DSA-65 signature', () => {
    const k1 = makeEphemeralKey({ keyId: 'release-2026-01', notBeforeVersion: '0.60.800.0' });
    const env = signReleaseManifest({ tag: 'v0.60.810.0', rawSha256Sums: sums, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id });
    expect(env.version).toBe(1);
    expect(env.algorithm).toBe('ML-DSA-65');
    expect(env.key_id).toBe('release-2026-01');
    expect(env.tag).toBe('v0.60.810.0');
    expect(env.sha256sums_sha256).toBe(sha256Hex(sums));
    expect(Buffer.from(env.signature, 'base64').length).toBe(MLDSA65_SIGNATURE_BYTES);

    const rawSig = Buffer.from(JSON.stringify(env, null, 2) + '\n');
    const res = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k1.key] },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.keyId).toBe('release-2026-01');
      expect(res.manifest.get('gbrain-linux-x64')).toBe(sha256Hex('linux-bin'));
    }
  });

  test('tampered SHA256SUMS bytes fail closed with pq_signature_invalid', () => {
    const k1 = makeEphemeralKey();
    const env = signReleaseManifest({ tag: 'v0.60.810.0', rawSha256Sums: sums, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id });
    const tamperedSums = formatSha256Sums([
      { name: 'gbrain-darwin-arm64', sha256: sha256Hex('darwin-bin') },
      { name: 'gbrain-linux-x64', sha256: sha256Hex('EVIL-linux-bin') },
      { name: 'gbrain-linux-x64.tar.xz', sha256: sha256Hex('linux-archive') },
    ]);
    const res = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: tamperedSums,
      rawSignature: Buffer.from(JSON.stringify(env)),
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k1.key] },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('pq_signature_invalid');
  });

  test('cross-release tag swap / replay fails closed with pq_signature_tag_mismatch (and cryptographic tag binding rejects rewritten envelope tag)', () => {
    const k1 = makeEphemeralKey();
    const env = signReleaseManifest({ tag: 'v0.60.810.0', rawSha256Sums: sums, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id });
    // Case A: attacker replays v0.60.810.0 sig onto v0.60.811.0
    const replay = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.811.0',
      rawSha256Sums: sums,
      rawSignature: Buffer.from(JSON.stringify(env)),
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k1.key] },
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe('pq_signature_tag_mismatch');

    // Case B: attacker edits envelope.tag to match v0.60.811.0 without re-signing
    const rewritten = { ...env, tag: 'v0.60.811.0' };
    const swapped = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.811.0',
      rawSha256Sums: sums,
      rawSignature: Buffer.from(JSON.stringify(rewritten)),
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k1.key] },
    });
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) expect(swapped.reason).toBe('pq_signature_invalid');
  });

  test('unknown key_id fails with pq_key_unknown and revoked key_id fails with pq_key_revoked', () => {
    const k1 = makeEphemeralKey({ keyId: 'key-1' });
    const k2 = makeEphemeralKey({ keyId: 'key-2' });
    const env = signReleaseManifest({ tag: 'v0.60.810.0', rawSha256Sums: sums, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id });
    const rawSig = Buffer.from(JSON.stringify(env));

    const unknown = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k2.key] },
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toBe('pq_key_unknown');

    const revokedKey: ReleaseMlDsa65Key = { ...k1.key, status: 'revoked' };
    const revoked = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [revokedKey] },
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.reason).toBe('pq_key_revoked');
  });

  test('retiring key verifies inside [notBeforeVersion, notAfterVersion] and fails outside bounds', () => {
    const k1 = makeEphemeralKey({ keyId: 'key-retiring', status: 'retiring', notBeforeVersion: '0.60.800.0', notAfterVersion: '0.60.810.0' });
    const envIn = signReleaseManifest({ tag: 'v0.60.810.0', rawSha256Sums: sums, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id });
    const envOut = signReleaseManifest({ tag: 'v0.60.811.0', rawSha256Sums: sums, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id });
    const keyring: ReleaseMlDsa65KeyringConfig = { enforcedFromVersion: '0.60.800.0', keys: [k1.key] };

    expect(verifyReleaseManifestSignature({ expectedTag: 'v0.60.810.0', rawSha256Sums: sums, rawSignature: Buffer.from(JSON.stringify(envIn)), keyring }).ok).toBe(true);
    const outRes = verifyReleaseManifestSignature({ expectedTag: 'v0.60.811.0', rawSha256Sums: sums, rawSignature: Buffer.from(JSON.stringify(envOut)), keyring });
    expect(outRes.ok).toBe(false);
    if (!outRes.ok) expect(outRes.reason).toBe('pq_signature_invalid');
  });

  test('multi-signature rotation envelope allows older client knowing only retiring K1 to verify K2+K1 release', () => {
    const k1 = makeEphemeralKey({ keyId: 'key-old', status: 'retiring', notBeforeVersion: '0.60.800.0', notAfterVersion: '0.60.820.0' });
    const k2 = makeEphemeralKey({ keyId: 'key-new', status: 'active', notBeforeVersion: '0.60.815.0' });
    const env = signReleaseManifest({
      tag: 'v0.60.816.0',
      rawSha256Sums: sums,
      privateKeyPem: k2.privateKeyPem,
      keyId: k2.key.key_id,
      additionalSigners: [{ privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id }],
    });
    const rawSig = Buffer.from(JSON.stringify(env));

    // Old client only pins K1
    const oldClient = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.816.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k1.key] },
    });
    expect(oldClient.ok).toBe(true);

    // New client pins K2
    const newClient = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.816.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring: { enforcedFromVersion: '0.60.800.0', keys: [k2.key] },
    });
    expect(newClient.ok).toBe(true);
  });

  test('malformed signature envelopes are rejected cleanly', () => {
    expect(parseSignatureEnvelope(Buffer.from('not json')).ok).toBe(false);
    expect(parseSignatureEnvelope(Buffer.from(JSON.stringify({ version: 2 }))).ok).toBe(false);
    expect(parseSignatureEnvelope(Buffer.from(JSON.stringify({
      version: 1, algorithm: 'ML-DSA-65', key_id: 'k1', tag: 'v0.60.810.0', sha256sums_sha256: 'a'.repeat(64), signature: Buffer.from('short').toString('base64'),
    }))).ok).toBe(false);
    expect(parseSignatureEnvelope(Buffer.from(JSON.stringify({
      version: 1, algorithm: 'Ed25519', key_id: 'k1', tag: 'v0.60.810.0', sha256sums_sha256: 'a'.repeat(64), signature: Buffer.alloc(3309).toString('base64'),
    }))).ok).toBe(false);
    expect(parseSignatureEnvelope(Buffer.from(JSON.stringify({
      version: 1, algorithm: 'ML-DSA-65', key_id: 'k1', tag: 'v0.60.810.0', sha256sums_sha256: 'a'.repeat(64), signature: Buffer.alloc(3309).toString('base64'), extraField: true,
    }))).ok).toBe(false);
  });

  test('signing payload is strictly domain-separated and binds tag, key_id, and raw SHA256SUMS bytes', () => {
    const p1 = buildSigningPayload('v0.60.810.0', 'k1', sums);
    const p2 = buildSigningPayload('v0.60.811.0', 'k1', sums);
    const p3 = buildSigningPayload('v0.60.810.0', 'k2', sums);
    expect(p1.equals(p2)).toBe(false);
    expect(p1.equals(p3)).toBe(false);
    expect(p1.subarray(0, 48).toString('ascii')).toContain('garrytan/gbrain:release:ML-DSA-65:SHA256SUMS:v1');
  });
});

describe('scripts/release-keygen-mldsa65.ts & scripts/release-sign-mldsa65.ts', () => {
  test('keygen writes 0600 private key exclusively, never prints private key, and refuses overwrite', async () => {
    await withTmp((dir) => {
      const privPath = join(dir, 'release.key.pem');
      const res = spawnSync('bun', [join(ROOT, 'scripts/release-keygen-mldsa65.ts'), '--out-private', privPath, '--key-id', 'gbrain-rel-test', '--json'], {
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain('PRIVATE KEY');
      expect(res.stderr).not.toContain('PRIVATE KEY');
      const out = JSON.parse(res.stdout);
      expect(out.key_id).toBe('gbrain-rel-test');
      expect(out.algorithm).toBe('ML-DSA-65');
      expect(out.spki_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(out.spki_pem).toContain('BEGIN PUBLIC KEY');
      expect(existsSync(privPath)).toBe(true);
      expect(statSync(privPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(privPath, 'utf8')).toContain('BEGIN PRIVATE KEY');

      // Refuses overwrite on existing path
      const second = spawnSync('bun', [join(ROOT, 'scripts/release-keygen-mldsa65.ts'), '--out-private', privPath], { encoding: 'utf8' });
      expect(second.status).not.toBe(0);
    });
  });

  test('sign script handles Phase 0 unsigned rollout, pre-staged secret without deadlock, fail-closed active key, and full sign+verify', async () => {
    await withTmp((dir) => {
      const artDir = join(dir, 'artifacts');
      mkdirSync(artDir);
      const binFile = join(artDir, 'gbrain-linux-x64');
      const arcFile = join(artDir, 'gbrain-linux-x64.tar.xz');
      writeFileSync(binFile, 'BIN_BYTES');
      writeFileSync(arcFile, 'ARCHIVE_BYTES');

      const emptyKeyringPath = join(dir, 'empty-keyring.json');
      writeFileSync(emptyKeyringPath, JSON.stringify({ enforcedFromVersion: null, keys: [] }));

      // 1. Phase 0: empty keyring + no secret -> publishes SHA256SUMS only, signed=false
      const out0 = join(dir, 'out0');
      const ghOut0 = join(dir, 'gh0.out');
      const r0 = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', emptyKeyringPath, '--out-dir', out0, '--github-output', ghOut0,
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: '', GBRAIN_REQUIRE_MLDSA65_SIGNING: '' } });
      expect(r0.status).toBe(0);
      expect(existsSync(join(out0, 'SHA256SUMS'))).toBe(true);
      expect(existsSync(join(out0, 'SHA256SUMS.mldsa65.sig'))).toBe(false);
      expect(readFileSync(ghOut0, 'utf8')).toContain('signed=false');

      // Generate keypair for Phases 1+
      const privPath = join(dir, 'priv.pem');
      const kg = spawnSync('bun', [join(ROOT, 'scripts/release-keygen-mldsa65.ts'), '--out-private', privPath, '--key-id', 'gbrain-2026-01', '--json'], { encoding: 'utf8' });
      expect(kg.status).toBe(0);
      const kgOut = JSON.parse(kg.stdout);
      const privPem = readFileSync(privPath, 'utf8');

      // 2. Pre-staged secret while keyring is still empty -> does NOT break release (signed=false)
      const outPre = join(dir, 'outPre');
      const rPre = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', emptyKeyringPath, '--out-dir', outPre,
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: privPem, GBRAIN_REQUIRE_MLDSA65_SIGNING: '' } });
      expect(rPre.status).toBe(0);
      expect(existsSync(join(outPre, 'SHA256SUMS.mldsa65.sig'))).toBe(false);

      // 3. Active key pinned + missing secret -> FAILS CLOSED
      const activeKeyringPath = join(dir, 'active-keyring.json');
      writeFileSync(activeKeyringPath, JSON.stringify({
        enforcedFromVersion: '0.60.810.0',
        keys: [{ key_id: 'gbrain-2026-01', algorithm: 'ML-DSA-65', spkiPem: kgOut.spki_pem, status: 'active', notBeforeVersion: '0.60.810.0', notAfterVersion: null }],
      }));
      const rMissingSecret = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', join(dir, 'outMissing'),
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: '', GBRAIN_REQUIRE_MLDSA65_SIGNING: '' } });
      expect(rMissingSecret.status).not.toBe(0);

      // 4. Active key pinned + valid secret -> signs + self-verifies + writes signed=true
      const out1 = join(dir, 'out1');
      const ghOut1 = join(dir, 'gh1.out');
      const r1 = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', out1, '--github-output', ghOut1,
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: privPem, GBRAIN_RELEASE_MLDSA65_KEY_ID: 'gbrain-2026-01' } });
      expect(r1.status).toBe(0);
      expect(existsSync(join(out1, 'SHA256SUMS'))).toBe(true);
      expect(existsSync(join(out1, 'SHA256SUMS.mldsa65.sig'))).toBe(true);
      expect(readFileSync(ghOut1, 'utf8')).toContain('signed=true');

      // 4b. GBRAIN_REQUIRE_MLDSA65_SIGNING=true with empty keyring -> FAILS CLOSED
      const rReqEmpty = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', emptyKeyringPath, '--out-dir', join(dir, 'outReqEmpty'),
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: privPem, GBRAIN_REQUIRE_MLDSA65_SIGNING: 'true' } });
      expect(rReqEmpty.status).not.toBe(0);

      // 4c. Wrong private key (mismatched public key in keyring) -> FAILS CLOSED
      const otherKey = makeEphemeralKey({ keyId: 'other-key' });
      const rWrongKey = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', join(dir, 'outWrongKey'),
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: otherKey.privateKeyPem } });
      expect(rWrongKey.status).not.toBe(0);

      // 4d. Escaped \n PEM via env and --private-key-stdin both sign and self-verify cleanly
      const escapedPem = privPem.trim().replace(/\n/g, '\\n');
      const rEscaped = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', join(dir, 'outEscaped'),
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: escapedPem } });
      expect(rEscaped.status).toBe(0);

      const rStdin = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', join(dir, 'outStdin'),
        '--private-key-stdin', '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', input: privPem, env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: '' } });
      expect(rStdin.status).toBe(0);

      // 4e. Revoking the last active key while enforcedFromVersion covers the tag FAILS CLOSED (never resumes unsigned publication!)
      const revokedFloorKeyringPath = join(dir, 'revoked-floor-keyring.json');
      writeFileSync(revokedFloorKeyringPath, JSON.stringify({
        enforcedFromVersion: '0.60.810.0',
        keys: [{ key_id: 'gbrain-2026-01', algorithm: 'ML-DSA-65', spkiPem: kgOut.spki_pem, status: 'revoked', notBeforeVersion: '0.60.810.0', notAfterVersion: null }],
      }));
      const rRevokedFloor = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.810.0', '--keyring', revokedFloorKeyringPath, '--out-dir', join(dir, 'outRevokedFloor'),
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: '', GBRAIN_REQUIRE_MLDSA65_SIGNING: '' } });
      expect(rRevokedFloor.status).not.toBe(0);

      // 4f. Production dual-signing during key rotation (K2 active + K1 retiring): K1-only client verifies the K2+K1 release!
      const k2PrivPath = join(dir, 'k2.pem');
      const kg2 = spawnSync('bun', [join(ROOT, 'scripts/release-keygen-mldsa65.ts'), '--out-private', k2PrivPath, '--key-id', 'gbrain-2026-02', '--json'], { encoding: 'utf8' });
      expect(kg2.status).toBe(0);
      const kg2Out = JSON.parse(kg2.stdout);
      const k2PrivPem = readFileSync(k2PrivPath, 'utf8');
      const rotationKeyringPath = join(dir, 'rotation-keyring.json');
      const k1RetiringEntry: ReleaseMlDsa65Key = { key_id: 'gbrain-2026-01', algorithm: 'ML-DSA-65', spkiPem: kgOut.spki_pem, status: 'retiring', notBeforeVersion: '0.60.810.0', notAfterVersion: '0.60.820.0' };
      const k2ActiveEntry: ReleaseMlDsa65Key = { key_id: 'gbrain-2026-02', algorithm: 'ML-DSA-65', spkiPem: kg2Out.spki_pem, status: 'active', notBeforeVersion: '0.60.815.0', notAfterVersion: null };
      writeFileSync(rotationKeyringPath, JSON.stringify({ enforcedFromVersion: '0.60.810.0', keys: [k1RetiringEntry, k2ActiveEntry] }));
      const outDual = join(dir, 'outDual');
      const rDual = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--tag', 'v0.60.816.0', '--keyring', rotationKeyringPath, '--out-dir', outDual,
        '--file', binFile, '--file', arcFile,
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY: k2PrivPem,
          GBRAIN_RELEASE_MLDSA65_KEY_ID: 'gbrain-2026-02',
          GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY: privPem,
          GBRAIN_RELEASE_MLDSA65_ADDITIONAL_KEY_ID: 'gbrain-2026-01',
        },
      });
      expect(rDual.status).toBe(0);
      // Verify older K1-only client accepts the dual-signed K2+K1 release produced by scripts/release-sign-mldsa65.ts
      const k1OnlyVerify = verifyReleaseManifestSignature({
        expectedTag: 'v0.60.816.0',
        rawSha256Sums: readFileSync(join(outDual, 'SHA256SUMS')),
        rawSignature: readFileSync(join(outDual, 'SHA256SUMS.mldsa65.sig')),
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1RetiringEntry] },
      });
      expect(k1OnlyVerify.ok).toBe(true);

      // 5. --verify-only passes on authentic outputs, fails on tampered artifact
      const rVerifyOk = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--verify-only', '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', out1,
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8' });
      expect(rVerifyOk.status).toBe(0);

      writeFileSync(binFile, 'TAMPERED_BYTES');
      const rVerifyBad = spawnSync('bun', [
        join(ROOT, 'scripts/release-sign-mldsa65.ts'),
        '--verify-only', '--tag', 'v0.60.810.0', '--keyring', activeKeyringPath, '--out-dir', out1,
        '--file', binFile, '--file', arcFile,
      ], { encoding: 'utf8' });
      expect(rVerifyBad.status).not.toBe(0);
    });
  });
});

describe('runBinarySelfUpdate with offline ML-DSA-65 verification', () => {
  const RAW_BYTES = 'REAL_RAW_BINARY_BYTES';
  const ARCHIVE_BYTES = 'REAL_ARCHIVE_BYTES';
  const RAW_SHA = sha256Hex(RAW_BYTES);
  const ARCHIVE_SHA = sha256Hex(ARCHIVE_BYTES);

  function buildSignedRelease(tag: string, signer: ReturnType<typeof makeEphemeralKey>, overrides: {
    manifestEntries?: Array<{ name: string; sha256: string }>;
    signTag?: string;
    includeSig?: boolean;
    includeSums?: boolean;
    includeArchive?: boolean;
    rawSigOverride?: Buffer;
    rawSumsOverride?: Buffer;
  } = {}) {
    const sumsBuf = overrides.rawSumsOverride ?? formatSha256Sums(overrides.manifestEntries ?? [
      { name: 'gbrain-linux-x64', sha256: RAW_SHA },
      { name: 'gbrain-linux-x64.tar.xz', sha256: ARCHIVE_SHA },
    ]);
    const sigEnv = signReleaseManifest({
      tag: overrides.signTag ?? tag,
      rawSha256Sums: sumsBuf,
      privateKeyPem: signer.privateKeyPem,
      keyId: signer.key.key_id,
    });
    const sigBuf = overrides.rawSigOverride ?? Buffer.from(JSON.stringify(sigEnv, null, 2) + '\n');
    const assets: ReleaseAsset[] = [
      { name: 'gbrain-linux-x64', url: 'https://example.test/raw' },
    ];
    if (overrides.includeArchive !== false) {
      assets.push({ name: 'gbrain-linux-x64.tar.xz', url: 'https://example.test/archive.tar.xz' });
    }
    if (overrides.includeSums !== false) {
      assets.push({ name: SHA256SUMS_ASSET_NAME, url: 'https://example.test/SHA256SUMS' });
    }
    if (overrides.includeSig !== false) {
      assets.push({ name: SHA256SUMS_SIG_ASSET_NAME, url: 'https://example.test/SHA256SUMS.mldsa65.sig' });
    }
    const fetchTextAsset = async (url: string): Promise<Buffer> => {
      if (url.endsWith('/SHA256SUMS')) return sumsBuf;
      if (url.endsWith('/SHA256SUMS.mldsa65.sig')) return sigBuf;
      throw new Error(`unexpected url: ${url}`);
    };
    const fetchAttestation = async (digest: string): Promise<ParsedAttestation[]> => [
      {
        subjects: [{ name: digest === ARCHIVE_SHA ? 'gbrain-linux-x64.tar.xz' : 'gbrain-linux-x64', sha256: digest }],
        builderId: VALID_BUILDER,
      },
    ];
    return { assets, fetchTextAsset, fetchAttestation };
  }

  test('verifies ML-DSA-65 signature + archive hash + extracted raw binary hash before chmod/exec', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const rel = buildSignedRelease('v0.60.810.0', k1);
      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        archiveSupported: () => true,
        download: async (url, dest) => writeFileSync(dest, url.endsWith('.tar.xz') ? ARCHIVE_BYTES : RAW_BYTES),
        extractArchive: (_arc, dest) => writeFileSync(dest, RAW_BYTES),
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(res.ok).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(RAW_BYTES);
      expect(readdirSync(dir).sort()).toEqual([basename(swapLockPathForTarget(target)), 'gbrain'].sort());
    });
  });

  test('malicious tar extracting tampered bytes despite valid archive hash fails closed with pq_digest_mismatch BEFORE smoke', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const rel = buildSignedRelease('v0.60.810.0', k1);
      let smokeCalled = false;
      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        archiveSupported: () => true,
        download: async (_url, dest) => writeFileSync(dest, ARCHIVE_BYTES),
        extractArchive: (_arc, dest) => writeFileSync(dest, 'EVIL_EXTRACTED_BINARY'),
        smoke: () => { smokeCalled = true; return true; },
        checkVersion: () => true,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('pq_digest_mismatch');
      expect(smokeCalled).toBe(false);
      expect(readFileSync(target, 'utf8')).toBe('OLD');
      expect(readdirSync(dir)).toEqual(['gbrain']);
    });
  });

  test('tampered raw binary hash fails closed with pq_digest_mismatch BEFORE chmod/smoke', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const rel = buildSignedRelease('v0.60.810.0', k1, { includeArchive: false });
      const evilRaw = 'TAMPERED_RAW_BINARY';
      const evilSha = sha256Hex(evilRaw);
      let smokeCalled = false;
      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        // Even if GitHub attestation API were compromised and attested the tampered raw binary,
        // offline ML-DSA-65 SHA256SUMS verification rejects it!
        fetchAttestation: async () => [{ subjects: [{ name: 'gbrain-linux-x64', sha256: evilSha }], builderId: VALID_BUILDER }],
        download: async (_url, dest) => writeFileSync(dest, evilRaw),
        smoke: () => { smokeCalled = true; return true; },
        checkVersion: () => true,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('pq_digest_mismatch');
      expect(smokeCalled).toBe(false);
      expect(readFileSync(target, 'utf8')).toBe('OLD');
    });
  });

  test('missing .sig on enforced version fails closed with pq_signature_missing, while historical pre-enforcement tag falls back cleanly to Sigstore', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const keyring: ReleaseMlDsa65KeyringConfig = { enforcedFromVersion: '0.60.810.0', keys: [k1.key] };

      // Enforced version missing .sig -> fail closed
      const enforcedNoSig = buildSignedRelease('v0.60.810.0', k1, { includeArchive: false, includeSig: false, includeSums: false });
      const rEnforced = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring,
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: enforcedNoSig.assets }),
        fetchAttestation: enforcedNoSig.fetchAttestation,
        download: async (_url, dest) => writeFileSync(dest, RAW_BYTES),
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(rEnforced.ok).toBe(false);
      expect(rEnforced.reason).toBe('pq_signature_missing');

      // Historical pre-enforcement tag without .sig -> backward-compat fallback succeeds via Sigstore
      const histNoSig = buildSignedRelease('v0.60.805.0', k1, { includeArchive: false, includeSig: false, includeSums: false });
      const rHist = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring,
        expectedVersion: '0.60.805.0',
        fetchRelease: async () => ({ tag: 'v0.60.805.0', assets: histNoSig.assets }),
        fetchAttestation: histNoSig.fetchAttestation,
        download: async (_url, dest) => writeFileSync(dest, RAW_BYTES),
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(rHist.ok).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(RAW_BYTES);
    });
  });

  test('Phase-0 dormant client (empty keyring, no floor) upgrades seamlessly to a Phase-1 signed release without self-bricking', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const rel = buildSignedRelease('v0.60.810.0', k1, { includeArchive: false });
      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: null, keys: [] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        download: async (_url, dest) => writeFileSync(dest, RAW_BYTES),
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(res.ok).toBe(true);
      // Production keyring config is always structurally valid regardless of rollout phase.
      expect(validateKeyringConfig({ enforcedFromVersion: MLDSA65_ENFORCED_FROM_VERSION, keys: RELEASE_MLDSA65_KEYRING })).toBeNull();
    });
  });

  test('enforcing client refuses unsigned rollback across enforcement floor even when expectedVersion is supplied', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'ENFORCING_BINARY');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const keyring: ReleaseMlDsa65KeyringConfig = { enforcedFromVersion: '0.60.810.0', keys: [k1.key] };
      const histUnsigned = buildSignedRelease('v0.60.805.0', k1, { includeArchive: false, includeSig: false, includeSums: false });
      let downloaded = false;

      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring,
        currentVersion: '0.60.812.0',
        expectedVersion: '0.60.805.0',
        fetchRelease: async () => ({ tag: 'v0.60.805.0', assets: histUnsigned.assets }),
        fetchAttestation: histUnsigned.fetchAttestation,
        download: async () => { downloaded = true; },
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('pq_signature_missing');
      expect(res.error).toContain('enforcement floor');
      expect(downloaded).toBe(false);
      expect(readFileSync(target, 'utf8')).toBe('ENFORCING_BINARY');
    });
  });

  test('pre-download tag pinning rejects mismatched tag with version_mismatch and newer running alpha returns already_newer without downloading', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      let downloaded = false;

      // expectedVersion mismatch
      const r1 = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        expectedVersion: '0.60.810.0',
        fetchRelease: async () => ({ tag: 'v0.60.809.0', assets: [{ name: 'gbrain-linux-x64', url: 'https://example.test/raw' }] }),
        download: async () => { downloaded = true; },
      });
      expect(r1.ok).toBe(false);
      expect(r1.reason).toBe('version_mismatch');
      expect(downloaded).toBe(false);

      // currentVersion already newer than published alpha release -> already_newer (not integrity error)
      const r2 = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        fetchRelease: async () => ({ tag: 'v0.60.809.0', assets: [{ name: 'gbrain-linux-x64', url: 'https://example.test/raw' }] }),
        download: async () => { downloaded = true; },
      });
      expect(r2.ok).toBe(false);
      expect(r2.reason).toBe('already_newer');
      expect(downloaded).toBe(false);
    });
  });

  test('concurrent swap race: slower updater refuses to overwrite a newer binary that landed on disk mid-download', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, '#!/bin/sh\necho "gbrain 0.60.809.0"\n');
      chmodSync(target, 0o755);
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const rel = buildSignedRelease('v0.60.810.0', k1, { includeArchive: false });

      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.809.0',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: rel.fetchAttestation,
        download: async (_url, dest) => {
          writeFileSync(dest, RAW_BYTES);
          // Simulate a faster concurrent updater swapping v0.60.811.0 onto target mid-flight
          writeFileSync(target, '#!/bin/sh\necho "gbrain 0.60.811.0"\n');
          chmodSync(target, 0o755);
        },
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('concurrent_newer');
      expect(execFileSync(target, ['--version'], { encoding: 'utf8' }).trim()).toBe('gbrain 0.60.811.0');
    });
  });

  test('streaming defaultDownload writes chunked body to 0600 file and unlinks on size cap overflow', async () => {
    const realFetch = globalThis.fetch;
    await withTmp(async (dir) => {
      try {
        // Multi-chunk stream succeeds
        globalThis.fetch = (async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('chunk1-'));
                controller.enqueue(new TextEncoder().encode('chunk2'));
                controller.close();
              },
            }),
            { status: 200 },
          )) as unknown as typeof fetch;
        const okPath = join(dir, 'ok.bin');
        await defaultDownload('https://example.test/ok', okPath, 64);
        expect(readFileSync(okPath, 'utf8')).toBe('chunk1-chunk2');
        expect(statSync(okPath).mode & 0o777).toBe(0o600);

        // Overflow stream fails and cleans up partial file
        globalThis.fetch = (async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(40));
                controller.enqueue(new Uint8Array(40));
                controller.close();
              },
            }),
            { status: 200 },
          )) as unknown as typeof fetch;
        const bigPath = join(dir, 'too-big.bin');
        await expect(defaultDownload('https://example.test/big', bigPath, 64)).rejects.toThrow('maximum allowed size');
        expect(existsSync(bigPath)).toBe(false);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });

  test('defaultCheckVersion requires exact version token match (blocks prefix spoofing like 0.42.67.0 matching 0.42.6)', async () => {
    await withTmp((dir) => {
      const script = join(dir, 'fake-gbrain');
      writeFileSync(script, '#!/bin/sh\necho "gbrain 0.42.67.0"\n');
      chmodSync(script, 0o755);
      expect(defaultCheckVersion(script, '0.42.67.0')).toBe(true);
      expect(defaultCheckVersion(script, '0.42.6')).toBe(false);
      expect(defaultCheckVersion(script, '0.42.67')).toBe(false);
    });
  });

  test('fetchAlphaRelease & fetchReleaseByTag reject API tag_name mismatch', async () => {
    const fake = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.endsWith('/VERSION')) return new Response('0.60.810.0\n', { status: 200 });
      return new Response(JSON.stringify({ tag_name: 'v0.60.700.0', assets: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await fetchAlphaRelease(fake)).toBeNull();
    expect(await fetchReleaseByTag('v0.60.810.0', fake)).toBeNull();
  });

  test('tampered archive hash fails closed with pq_digest_mismatch (no unpack, no raw fallback)', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });
      const rel = buildSignedRelease('v0.60.810.0', k1);
      const evilArchive = 'TAMPERED_ARCHIVE';
      const evilSha = sha256Hex(evilArchive);
      const downloadedUrls: string[] = [];
      let unpacked = false;
      const res = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: rel.assets }),
        fetchTextAsset: rel.fetchTextAsset,
        fetchAttestation: async () => [{ subjects: [{ name: 'gbrain-linux-x64.tar.xz', sha256: evilSha }], builderId: VALID_BUILDER }],
        archiveSupported: () => true,
        download: async (url, dest) => { downloadedUrls.push(url); writeFileSync(dest, evilArchive); },
        extractArchive: () => { unpacked = true; },
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('pq_digest_mismatch');
      expect(unpacked).toBe(false);
      expect(downloadedUrls).toEqual(['https://example.test/archive.tar.xz']);
      expect(readFileSync(target, 'utf8')).toBe('OLD');
    });
  });

  test('tag swap, revoked key, unknown key, malformed .sig, and metadata fetch failure all fail closed before binary download', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'OLD');
      const k1 = makeEphemeralKey({ keyId: 'k1', notBeforeVersion: '0.60.810.0' });
      const k2 = makeEphemeralKey({ keyId: 'k2', notBeforeVersion: '0.60.810.0' });
      let downloaded = false;

      // Tag swap replay
      const swapRel = buildSignedRelease('v0.60.810.0', k1, { signTag: 'v0.60.809.0' });
      const rSwap = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: swapRel.assets }),
        fetchTextAsset: swapRel.fetchTextAsset,
        download: async () => { downloaded = true; },
      });
      expect(rSwap.reason).toBe('pq_signature_tag_mismatch');

      // Revoked key
      const validRel = buildSignedRelease('v0.60.810.0', k1);
      const rRev = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [{ ...k1.key, status: 'revoked' }] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: validRel.assets }),
        fetchTextAsset: validRel.fetchTextAsset,
        download: async () => { downloaded = true; },
      });
      expect(rRev.reason).toBe('pq_key_revoked');

      // Unknown key
      const rUnk = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k2.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: validRel.assets }),
        fetchTextAsset: validRel.fetchTextAsset,
        download: async () => { downloaded = true; },
      });
      expect(rUnk.reason).toBe('pq_key_unknown');

      // Malformed .sig
      const badRel = buildSignedRelease('v0.60.810.0', k1, { rawSigOverride: Buffer.from('{corrupt') });
      const rBad = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: badRel.assets }),
        fetchTextAsset: badRel.fetchTextAsset,
        download: async () => { downloaded = true; },
      });
      expect(rBad.reason).toBe('pq_signature_invalid');

      // Metadata fetch failure
      const rUnavail = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.810.0', assets: validRel.assets }),
        fetchTextAsset: async () => { throw new Error('HTTP 503'); },
        download: async () => { downloaded = true; },
      });
      expect(rUnavail.reason).toBe('pq_signature_unavailable');

      // Present tampered .sig on a historical pre-enforcement tag STILL fails closed
      const histBadSig = buildSignedRelease('v0.60.805.0', k1, { rawSigOverride: Buffer.from('{corrupt') });
      const rHistBad = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        expectedVersion: '0.60.805.0',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.805.0', assets: histBadSig.assets }),
        fetchTextAsset: histBadSig.fetchTextAsset,
        download: async () => { downloaded = true; },
      });
      expect(rHistBad.reason).toBe('pq_signature_invalid');

      // Duplicate asset names rejected
      const rDup = await runBinarySelfUpdate(target, {
        platform: 'linux', arch: 'x64',
        fetchRelease: async () => ({
          tag: 'v0.60.810.0',
          assets: [
            { name: 'gbrain-linux-x64', url: 'https://example.test/a' },
            { name: 'gbrain-linux-x64', url: 'https://example.test/b' },
          ],
        }),
        download: async () => { downloaded = true; },
      });
      expect(rDup.reason).toBe('integrity_failed');

      expect(downloaded).toBe(false);
    });
  });

  test('isSignatureRequiredForVersion treats enforcedFromVersion as canonical floor even when active key omits notBeforeVersion or all keys are revoked', () => {
    const kUnbounded = makeEphemeralKey({ notBeforeVersion: null });
    const kr: ReleaseMlDsa65KeyringConfig = { enforcedFromVersion: '0.60.810.0', keys: [kUnbounded.key] };
    expect(isSignatureRequiredForVersion('0.60.810.0', kr)).toBe(true);
    expect(isSignatureRequiredForVersion('0.60.811.0', kr)).toBe(true);
    // Key with notBeforeVersion: null must NOT override explicit enforcedFromVersion on historical pre-enforcement tags
    expect(isSignatureRequiredForVersion('0.60.809.0', kr)).toBe(false);
    // Revoking the last active key while enforcedFromVersion is set STILL requires a signature (fails closed)
    const krAllRevoked: ReleaseMlDsa65KeyringConfig = { enforcedFromVersion: '0.60.810.0', keys: [{ ...kUnbounded.key, status: 'revoked' }] };
    expect(isSignatureRequiredForVersion('0.60.810.0', krAllRevoked)).toBe(true);
    expect(isSignatureRequiredForVersion('0.60.810.0', { enforcedFromVersion: null, keys: [] })).toBe(false);
  });
});

describe('Pass 2 security & rotation hardening regressions (GST-5003)', () => {
  test('Finding #1: validateKeyringConfig rejects non-empty keys with null enforcedFromVersion and isSignatureRequiredForVersion fails closed', () => {
    const k1 = makeEphemeralKey({ keyId: 'k1', notBeforeVersion: '0.60.810.0' });
    expect(validateKeyringConfig({ enforcedFromVersion: null, keys: [k1.key] })).toContain('must set enforcedFromVersion');
    expect(validateKeyringConfig({ enforcedFromVersion: null, keys: [{ ...k1.key, status: 'revoked' }] })).toContain(
      'must set enforcedFromVersion',
    );
    // Defensive fail-closed even if called directly without validateKeyringConfig:
    expect(isSignatureRequiredForVersion('0.60.810.0', { enforcedFromVersion: null, keys: [{ ...k1.key, status: 'revoked' }] })).toBe(
      true,
    );
    expect(validateKeyringConfig({ enforcedFromVersion: null, keys: [] })).toBeNull();
  });

  test('Finding #2: --verify-published requires positive GitHub API digests and catches stale signatures after partial repair', () => {
    withTmp((dir) => {
      const k1 = makeEphemeralKey({ keyId: 'k1-pub', notBeforeVersion: '0.60.810.0' });
      const krPath = join(dir, 'keyring.json');
      writeFileSync(krPath, JSON.stringify({ enforcedFromVersion: '0.60.810.0', keys: [k1.key] }));
      const privPath = join(dir, 'k1.pem');
      writeFileSync(privPath, k1.privateKeyPem, { mode: 0o600 });

      const f1 = join(dir, 'gbrain-linux-x64');
      const f2 = join(dir, 'gbrain-darwin-arm64');
      writeFileSync(f1, 'linux-v1');
      writeFileSync(f2, 'darwin-v1');
      const outDir = join(dir, 'out1');
      const rSign = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--tag', 'v0.60.810.0',
          '--out-dir', outDir,
          '--keyring', krPath,
          '--private-key-file', privPath,
          '--file', f1,
          '--file', f2,
        ],
        { encoding: 'utf8' },
      );
      expect(rSign.status).toBe(0);

      // Valid positive digests JSON passes
      const goodAssetsPath = join(dir, 'assets-good.json');
      writeFileSync(
        goodAssetsPath,
        JSON.stringify({
          assets: [
            { name: 'gbrain-linux-x64', digest: `sha256:${sha256Hex('linux-v1')}` },
            { name: 'gbrain-darwin-arm64', digest: `sha256:${sha256Hex('darwin-v1')}` },
          ],
        }),
      );
      const rOk = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', join(outDir, SHA256SUMS_ASSET_NAME),
          '--sig', join(outDir, SHA256SUMS_SIG_ASSET_NAME),
          '--digests-json', goodAssetsPath,
          '--expected-assets', 'gbrain-linux-x64,gbrain-darwin-arm64',
        ],
        { encoding: 'utf8' },
      );
      expect(rOk.status).toBe(0);

      // Missing API digest (digest: null) MUST fail (no silent match!)
      const missingDigestPath = join(dir, 'assets-missing-digest.json');
      writeFileSync(
        missingDigestPath,
        JSON.stringify({
          assets: [
            { name: 'gbrain-linux-x64', digest: null },
            { name: 'gbrain-darwin-arm64', digest: `sha256:${sha256Hex('darwin-v1')}` },
          ],
        }),
      );
      const rMissingDigest = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', join(outDir, SHA256SUMS_ASSET_NAME),
          '--sig', join(outDir, SHA256SUMS_SIG_ASSET_NAME),
          '--digests-json', missingDigestPath,
          '--expected-assets', 'gbrain-linux-x64,gbrain-darwin-arm64',
        ],
        { encoding: 'utf8' },
      );
      expect(rMissingDigest.status).not.toBe(0);
      expect(rMissingDigest.stderr).toContain('positive sha256 digest evidence');

      // Interrupted repair: rebuilt binaries + fresh SHA256SUMS matching API digests,
      // but STALE .sig from v1 MUST fail!
      const rebuiltSums = formatSha256Sums([
        { name: 'gbrain-linux-x64', sha256: sha256Hex('linux-rebuilt') },
        { name: 'gbrain-darwin-arm64', sha256: sha256Hex('darwin-v1') },
      ]);
      const rebuiltSumsPath = join(dir, 'SHA256SUMS.rebuilt');
      writeFileSync(rebuiltSumsPath, rebuiltSums);
      const rebuiltAssetsPath = join(dir, 'assets-rebuilt.json');
      writeFileSync(
        rebuiltAssetsPath,
        JSON.stringify({
          assets: [
            { name: 'gbrain-linux-x64', digest: `sha256:${sha256Hex('linux-rebuilt')}` },
            { name: 'gbrain-darwin-arm64', digest: `sha256:${sha256Hex('darwin-v1')}` },
          ],
        }),
      );
      const rStaleSig = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', rebuiltSumsPath,
          '--sig', join(outDir, SHA256SUMS_SIG_ASSET_NAME),
          '--digests-json', rebuiltAssetsPath,
          '--expected-assets', 'gbrain-linux-x64,gbrain-darwin-arm64',
        ],
        { encoding: 'utf8' },
      );
      expect(rStaleSig.status).not.toBe(0);
      expect(rStaleSig.stderr).toContain('verification failed');

      // Missing .sig on enforced version MUST fail, while historical pre-floor tag passes unsigned
      const rNoSig = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.810.0',
          '--keyring', krPath,
          '--sums', join(outDir, SHA256SUMS_ASSET_NAME),
          '--digests-json', goodAssetsPath,
          '--expected-assets', 'gbrain-linux-x64,gbrain-darwin-arm64',
        ],
        { encoding: 'utf8' },
      );
      expect(rNoSig.status).not.toBe(0);

      const rPreFloor = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--verify-published',
          '--tag', 'v0.60.805.0',
          '--keyring', krPath,
          '--sums', join(outDir, SHA256SUMS_ASSET_NAME),
          '--digests-json', goodAssetsPath,
          '--expected-assets', 'gbrain-linux-x64,gbrain-darwin-arm64',
        ],
        { encoding: 'utf8' },
      );
      expect(rPreFloor.status).toBe(0);
    });
  });

  test('Finding #3: missing configured co-signer or unbridged retiring overlap key fails signing closed', () => {
    withTmp((dir) => {
      const k1 = makeEphemeralKey({ keyId: 'k1-ret', status: 'retiring', notBeforeVersion: '0.60.810.0', notAfterVersion: '0.60.820.0' });
      const k2 = makeEphemeralKey({ keyId: 'k2-act', status: 'active', notBeforeVersion: '0.60.815.0', notAfterVersion: null });
      const krPath = join(dir, 'keyring.json');
      writeFileSync(krPath, JSON.stringify({ enforcedFromVersion: '0.60.810.0', keys: [k1.key, k2.key] }));
      const k2PrivPath = join(dir, 'k2.pem');
      writeFileSync(k2PrivPath, k2.privateKeyPem, { mode: 0o600 });
      const artifact = join(dir, 'gbrain-linux-x64');
      writeFileSync(artifact, 'payload');

      // Explicit GBRAIN_RELEASE_MLDSA65_ADDITIONAL_KEY_ID without additional private key MUST fail
      const rExplicit = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--tag', 'v0.60.825.0',
          '--out-dir', join(dir, 'out-a'),
          '--keyring', krPath,
          '--private-key-file', k2PrivPath,
          '--additional-key-id', 'k1-ret',
          '--file', artifact,
        ],
        { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY: '' } },
      );
      expect(rExplicit.status).not.toBe(0);
      expect(rExplicit.stderr).toContain('refusing to silently skip co-signing');

      // Retiring overlap key covering v0.60.816.0 with neither co-signer nor endorsement MUST fail
      const rOverlap = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--tag', 'v0.60.816.0',
          '--out-dir', join(dir, 'out-b'),
          '--keyring', krPath,
          '--private-key-file', k2PrivPath,
          '--file', artifact,
        ],
        { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY: '' } },
      );
      expect(rOverlap.status).not.toBe(0);
      expect(rOverlap.stderr).toContain('Rotation continuity check failed');

      // Past K1's notAfterVersion (v0.60.825.0) without additional key_id succeeds cleanly
      const rAfter = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--tag', 'v0.60.825.0',
          '--out-dir', join(dir, 'out-c'),
          '--keyring', krPath,
          '--private-key-file', k2PrivPath,
          '--file', artifact,
        ],
        { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY: '' } },
      );
      expect(rAfter.status).toBe(0);
    });
  });

  test('Finding #4: offline ML-DSA-65 key endorsements bridge long-offline clients across rotations and enforce revocation/spoofing guards', () => {
    withTmp((dir) => {
      const k1 = makeEphemeralKey({ keyId: 'k1', status: 'retiring', notBeforeVersion: '0.60.810.0', notAfterVersion: '0.60.820.0' });
      const k2 = makeEphemeralKey({ keyId: 'k2', status: 'active', notBeforeVersion: '0.60.815.0', notAfterVersion: '0.60.900.0' });
      const k3 = makeEphemeralKey({ keyId: 'k3', status: 'active', notBeforeVersion: '0.60.850.0', notAfterVersion: null });

      const e12 = signKeyEndorsement({
        issuerPrivateKeyPem: k1.privateKeyPem,
        issuerKeyId: 'k1',
        endorsedSpkiPem: k2.key.spkiPem,
        endorsedKeyId: 'k2',
        notBeforeVersion: '0.60.815.0',
        notAfterVersion: '0.60.900.0',
      });
      const e23 = signKeyEndorsement({
        issuerPrivateKeyPem: k2.privateKeyPem,
        issuerKeyId: 'k2',
        endorsedSpkiPem: k3.key.spkiPem,
        endorsedKeyId: 'k3',
        notBeforeVersion: '0.60.850.0',
        notAfterVersion: null,
      });

      const sums = formatSha256Sums([{ name: 'gbrain-linux-x64', sha256: sha256Hex('future-v0.61.0.0') }]);
      // Signed ONLY by K3, long after K1 expired (v0.61.0.0 > K1.notAfterVersion 0.60.820.0)
      const envK3 = signReleaseManifest({
        tag: 'v0.61.0.0',
        rawSha256Sums: sums,
        privateKeyPem: k3.privateKeyPem,
        keyId: 'k3',
        keyEndorsements: [e12, e23],
      });
      const sigBuf = Buffer.from(JSON.stringify(envK3), 'utf8');

      // Long-offline K1-only client verifies v0.61.0.0 in ONE offline hop via K1 -> K2 -> K3!
      const k1OnlyKeyring: ReleaseMlDsa65KeyringConfig = {
        enforcedFromVersion: '0.60.810.0',
        keys: [{ ...k1.key, status: 'active' }],
      };
      const verified = verifyReleaseManifestSignature({
        expectedTag: 'v0.61.0.0',
        rawSha256Sums: sums,
        rawSignature: sigBuf,
        keyring: k1OnlyKeyring,
      });
      expect(verified.ok).toBe(true);
      if (verified.ok) expect(verified.keyId).toBe('k3');

      // Revoked issuer K1 rejects the chain
      const revokedIssuer = verifyReleaseManifestSignature({
        expectedTag: 'v0.61.0.0',
        rawSha256Sums: sums,
        rawSignature: sigBuf,
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [{ ...k1.key, status: 'revoked' }] },
      });
      expect(revokedIssuer.ok).toBe(false);
      if (!revokedIssuer.ok) expect(revokedIssuer.reason).toBe('pq_key_revoked');

      // Revoked endorsed key K2 rejects chain by key_id AND even if re-endorsed under an alias key_id (SPKI match!)
      const revokedMid = verifyReleaseManifestSignature({
        expectedTag: 'v0.61.0.0',
        rawSha256Sums: sums,
        rawSignature: sigBuf,
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [{ ...k1.key, status: 'active' }, { ...k2.key, status: 'revoked' }] },
      });
      expect(revokedMid.ok).toBe(false);
      if (!revokedMid.ok) expect(revokedMid.reason).toBe('pq_key_revoked');

      const aliasEndorsement = signKeyEndorsement({
        issuerPrivateKeyPem: k1.privateKeyPem,
        issuerKeyId: 'k1',
        endorsedSpkiPem: k2.key.spkiPem,
        endorsedKeyId: 'k2-alias',
        notBeforeVersion: '0.60.815.0',
      });
      const envAlias = signReleaseManifest({
        tag: 'v0.60.850.0',
        rawSha256Sums: sums,
        privateKeyPem: k2.privateKeyPem,
        keyId: 'k2-alias',
        keyEndorsements: [aliasEndorsement],
      });
      const aliasBlocked = verifyReleaseManifestSignature({
        expectedTag: 'v0.60.850.0',
        rawSha256Sums: sums,
        rawSignature: Buffer.from(JSON.stringify(envAlias), 'utf8'),
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [{ ...k1.key, status: 'active' }, { ...k2.key, status: 'revoked' }] },
      });
      expect(aliasBlocked.ok).toBe(false);
      if (!aliasBlocked.ok) expect(aliasBlocked.reason).toBe('pq_key_revoked');

      // Tampered endorsement signature fails closed immediately with pq_signature_invalid
      const badE12 = { ...e12, signature: Buffer.alloc(MLDSA65_SIGNATURE_BYTES, 7).toString('base64') };
      const envTampered = { ...envK3, key_endorsements: [badE12, e23] };
      const tamperedRes = verifyReleaseManifestSignature({
        expectedTag: 'v0.61.0.0',
        rawSha256Sums: sums,
        rawSignature: Buffer.from(JSON.stringify(envTampered), 'utf8'),
        keyring: k1OnlyKeyring,
      });
      expect(tamperedRes.ok).toBe(false);
      if (!tamperedRes.ok) expect(tamperedRes.reason).toBe('pq_signature_invalid');

      // Endorsement spoofing an existing pinned key_id with a different SPKI fails closed
      const spoofedEndorsement = signKeyEndorsement({
        issuerPrivateKeyPem: k1.privateKeyPem,
        issuerKeyId: 'k1',
        endorsedSpkiPem: k3.key.spkiPem,
        endorsedKeyId: 'k2', // collides with pinned k2!
        notBeforeVersion: '0.60.815.0',
      });
      const envSpoof = signReleaseManifest({
        tag: 'v0.60.850.0',
        rawSha256Sums: sums,
        privateKeyPem: k3.privateKeyPem,
        keyId: 'k2',
        keyEndorsements: [spoofedEndorsement],
      });
      const spoofRes = verifyReleaseManifestSignature({
        expectedTag: 'v0.60.850.0',
        rawSha256Sums: sums,
        rawSignature: Buffer.from(JSON.stringify(envSpoof), 'utf8'),
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key, k2.key] },
      });
      expect(spoofRes.ok).toBe(false);
      if (!spoofRes.ok) expect(spoofRes.reason).toBe('pq_signature_invalid');

      // End-to-end keygen --endorse-with + sign script embeds endorsement and passes rotation continuity without K1 private key
      const k1PrivPath = join(dir, 'k1.pem');
      const k2GenPrivPath = join(dir, 'k2-gen.pem');
      writeFileSync(k1PrivPath, k1.privateKeyPem, { mode: 0o600 });
      const kg = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-keygen-mldsa65.ts'),
          '--out-private', k2GenPrivPath,
          '--key-id', 'k2-gen',
          '--not-before', '0.60.815.0',
          '--endorse-with', k1PrivPath,
          '--endorse-issuer-key-id', 'k1',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      expect(kg.status).toBe(0);
      expect(kg.stdout).not.toContain('PRIVATE KEY');
      const kgJson = JSON.parse(kg.stdout);
      expect(kgJson.key_endorsement.issuer_key_id).toBe('k1');
      expect(kgJson.key_endorsement.endorsed_key_id).toBe('k2-gen');

      const endorsedKrPath = join(dir, 'endorsed-keyring.json');
      writeFileSync(
        endorsedKrPath,
        JSON.stringify({
          enforcedFromVersion: '0.60.810.0',
          keys: [k1.key, kgJson.keyring_entry],
          endorsements: [kgJson.key_endorsement],
        }),
      );
      const art = join(dir, 'gbrain-linux-x64');
      writeFileSync(art, 'endorsed-release');
      const rEndorsedSign = spawnSync(
        'bun',
        [
          join(ROOT, 'scripts', 'release-sign-mldsa65.ts'),
          '--tag', 'v0.60.816.0',
          '--out-dir', join(dir, 'endorsed-out'),
          '--keyring', endorsedKrPath,
          '--private-key-file', k2GenPrivPath,
          '--file', art,
        ],
        { encoding: 'utf8', env: { ...process.env, GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY: '' } },
      );
      expect(rEndorsedSign.status).toBe(0);
      expect(rEndorsedSign.stdout).toContain('+1 endorsement(s)');

      // Retired issuer guard: a newer client that already knows K1 is 'retiring' and pins K2 as 'active'
      // MUST NOT accept an unpinned K3 endorsed by retiring K1 past K1's expiry!
      const rogueE13 = signKeyEndorsement({
        issuerPrivateKeyPem: k1.privateKeyPem,
        issuerKeyId: 'k1',
        endorsedSpkiPem: k3.key.spkiPem,
        endorsedKeyId: 'k3-rogue',
        notBeforeVersion: '0.60.820.0',
        notAfterVersion: null,
      });
      const rogueEnv = signReleaseManifest({
        tag: 'v9.0.0.0',
        rawSha256Sums: sums,
        privateKeyPem: k3.privateKeyPem,
        keyId: 'k3-rogue',
        keyEndorsements: [rogueE13],
      });
      const retiringBlocked = verifyReleaseManifestSignature({
        expectedTag: 'v9.0.0.0',
        rawSha256Sums: sums,
        rawSignature: Buffer.from(JSON.stringify(rogueEnv), 'utf8'),
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key, k2.key] }, // k1 is 'retiring', k2 is 'active'
      });
      expect(retiringBlocked.ok).toBe(false);
      if (!retiringBlocked.ok) expect(retiringBlocked.reason).toBe('pq_key_unknown');

      // Duplicate SPKI alias in keyring is rejected by validateKeyringConfig (blocks alias bypass of revocation)
      const aliasDupErr = validateKeyringConfig({
        enforcedFromVersion: '0.60.810.0',
        keys: [
          { ...k1.key, key_id: 'k1-revoked', status: 'revoked' },
          { ...k1.key, key_id: 'k1-alias', status: 'active' },
        ],
      });
      expect(aliasDupErr).toContain('Duplicate SPKI public key fingerprint');
    });
  });

  test('Finding #5 & stale stage sweep: kernel swap lock serializes concurrent updates, preserves intentional stable withdrawal, fails closed on unreadable target, and only sweeps owned stage dirs', async () => {
    await withTmp(async (dir) => {
      const target = join(dir, 'gbrain');
      writeFileSync(target, 'old-binary');
      const k1 = makeEphemeralKey({ notBeforeVersion: '0.60.810.0' });

      // Updater-owned stale stage dir (>1h old, valid marker + owned files) is swept;
      // unmarked operator dir (.gbrain-stage-backup) and fresh stage dir are preserved!
      const staleStage = join(dir, '.gbrain-stage-stale');
      const operatorStage = join(dir, '.gbrain-stage-backup');
      const freshStage = join(dir, '.gbrain-stage-fresh');
      mkdirSync(staleStage);
      writeFileSync(join(staleStage, '.gbrain-self-update-stage'), '{"owner":"gbrain-binary-self-update","v":1}\n');
      writeFileSync(join(staleStage, 'gbrain-linux-x64'), 'abandoned');
      mkdirSync(operatorStage);
      writeFileSync(join(operatorStage, 'important.txt'), 'keep-me');
      mkdirSync(freshStage);
      writeFileSync(join(freshStage, '.gbrain-self-update-stage'), '{"owner":"gbrain-binary-self-update","v":1}\n');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(staleStage, twoHoursAgo, twoHoursAgo);
      utimesSync(operatorStage, twoHoursAgo, twoHoursAgo);

      const rawPayload = 'SIGNED_BINARY_PAYLOAD_811';
      const rawSha = sha256Hex(rawPayload);
      const sums811 = formatSha256Sums([{ name: 'gbrain-linux-x64', sha256: rawSha }]);
      const sig811 = Buffer.from(JSON.stringify(signReleaseManifest({ tag: 'v0.60.811.0', rawSha256Sums: sums811, privateKeyPem: k1.privateKeyPem, keyId: k1.key.key_id })), 'utf8');
      const assets811: ReleaseAsset[] = [
        { name: 'gbrain-linux-x64', url: 'https://example.test/raw-811' },
        { name: SHA256SUMS_ASSET_NAME, url: 'https://example.test/SHA256SUMS' },
        { name: SHA256SUMS_SIG_ASSET_NAME, url: 'https://example.test/SHA256SUMS.mldsa65.sig' },
      ];
      const fetchText811 = async (url: string) => (url.endsWith('.sig') ? sig811 : sums811);
      const fetchAtt811 = async (digest: string): Promise<ParsedAttestation[]> => [
        { subjects: [{ name: 'gbrain-linux-x64', sha256: digest }], builderId: VALID_BUILDER },
      ];

      // Stable path: concurrent updater moved target from 0.60.810.0 -> 0.60.812.0 while we fetched 0.60.811.0 -> MUST refuse concurrent_newer
      const resStableRace = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        expectedVersion: '0.60.811.0',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: assets811 }),
        fetchTextAsset: fetchText811,
        fetchAttestation: fetchAtt811,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        readInstalledVersion: () => '0.60.812.0',
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resStableRace.ok).toBe(false);
      expect(resStableRace.reason).toBe('concurrent_newer');
      expect(existsSync(staleStage)).toBe(false);
      expect(existsSync(operatorStage)).toBe(true);
      expect(readFileSync(join(operatorStage, 'important.txt'), 'utf8')).toBe('keep-me');
      expect(existsSync(freshStage)).toBe(true);

      // Unreadable installed binary version fails closed instead of disabling rollback protection
      const resUnreadable = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        expectedVersion: '0.60.811.0',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: assets811 }),
        fetchTextAsset: fetchText811,
        fetchAttestation: fetchAtt811,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        readInstalledVersion: () => null,
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resUnreadable.ok).toBe(false);
      expect(resUnreadable.reason).toBe('replace_failed');
      expect(resUnreadable.error).toContain('Could not verify version');

      // Intentional stable withdrawal: on-disk IS still currentVersion (0.60.812.0) and expectedVersion is 0.60.811.0 -> ALLOWED!
      const resWithdrawal = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.812.0',
        expectedVersion: '0.60.811.0',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: assets811 }),
        fetchTextAsset: fetchText811,
        fetchAttestation: fetchAtt811,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        readInstalledVersion: () => '0.60.812.0',
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resWithdrawal.ok).toBe(true);

      // Real kernel-backed OS lock held by another opener blocks cleanly until timeout (no TTL takeover)
      const lockPath = swapLockPathForTarget(target);
      const heldLock = await acquireNativeLock(lockPath, { timeoutMs: 500 });
      expect(heldLock).not.toBeNull();
      try {
        const resBusy = await runBinarySelfUpdate(target, {
          platform: 'linux',
          arch: 'x64',
          currentVersion: '0.60.810.0',
          expectedVersion: '0.60.811.0',
          swapLockTimeoutMs: 60,
          keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
          fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: assets811 }),
          fetchTextAsset: fetchText811,
          fetchAttestation: fetchAtt811,
          download: async (_url, dest) => writeFileSync(dest, rawPayload),
          readInstalledVersion: () => '0.60.810.0',
          smoke: () => true,
          checkVersion: () => true,
        });
        expect(resBusy.ok).toBe(false);
        expect(resBusy.reason).toBe('replace_failed');
      } finally {
        await heldLock!.release();
      }
      rmSync(lockPath, { force: true });

      // Directory at lockPath fails closed immediately without busy-looping
      mkdirSync(lockPath);
      const resDirLock = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        expectedVersion: '0.60.811.0',
        swapLockTimeoutMs: 200,
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: assets811 }),
        fetchTextAsset: fetchText811,
        fetchAttestation: fetchAtt811,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        readInstalledVersion: () => '0.60.810.0',
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resDirLock.ok).toBe(false);
      expect(resDirLock.reason).toBe('replace_failed');
      expect(resDirLock.error).toContain('directory');
      rmSync(lockPath, { recursive: true, force: true });

      // Symlink swap lock is refused fail-closed
      const decoy = join(dir, 'decoy');
      writeFileSync(decoy, 'decoy');
      symlinkSync(decoy, lockPath);
      const resSymlink = await runBinarySelfUpdate(target, {
        platform: 'linux',
        arch: 'x64',
        currentVersion: '0.60.810.0',
        expectedVersion: '0.60.811.0',
        keyring: { enforcedFromVersion: '0.60.810.0', keys: [k1.key] },
        fetchRelease: async () => ({ tag: 'v0.60.811.0', assets: assets811 }),
        fetchTextAsset: fetchText811,
        fetchAttestation: fetchAtt811,
        download: async (_url, dest) => writeFileSync(dest, rawPayload),
        readInstalledVersion: () => '0.60.810.0',
        smoke: () => true,
        checkVersion: () => true,
      });
      expect(resSymlink.ok).toBe(false);
      expect(resSymlink.reason).toBe('replace_failed');
      expect(resSymlink.error).toContain('symlink');
      rmSync(lockPath, { force: true });
    });
  });
});

