#!/usr/bin/env bun
/**
 * Generate canonical SHA256SUMS, optionally sign with FIPS 204 ML-DSA-65, and
 * verify offline against the repository's pinned keyring (GST-5003).
 *
 * Modes:
 * - Default (sign): hashes --file inputs into canonical SHA256SUMS and signs with
 *   ML-DSA-65 when signing is required (enforcedFromVersion covers --tag or
 *   GBRAIN_REQUIRE_MLDSA65_SIGNING=true). Embeds any keyring key_endorsements and
 *   supports dual-signing via GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY.
 * - --verify-only: verifies existing SHA256SUMS (+ SHA256SUMS.mldsa65.sig) against
 *   local artifact files and checks retiring/endorsement client continuity.
 * - --verify-published: verifies a published GitHub release's SHA256SUMS, positive
 *   GitHub asset SHA-256 digests (--digests-json), and SHA256SUMS.mldsa65.sig together.
 *   Exits 0 when verified, 2 when published assets are incomplete/corrupt/stale, and
 *   1 on usage, keyring, or malformed API JSON errors.
 */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  SHA256SUMS_ASSET_NAME,
  SHA256SUMS_SIG_ASSET_NAME,
  computeSpkiFingerprint,
  derivePublicKeyFromPrivate,
  formatSha256Sums,
  isSignatureRequiredForVersion,
  isValidKeyId,
  isValidReleaseTag,
  parseSha256Sums,
  parseSignatureEnvelope,
  signReleaseManifest,
  validateKeyringConfig,
  verifyReleaseManifestSignature,
  versionInKeyRange,
  type ReleaseMlDsa65Key,
  type ReleaseMlDsa65KeyringConfig,
} from '../src/core/release-mldsa65.ts';

const DIGEST_FIELD_RE = /^sha256:([0-9a-f]{64})$/i;

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function failPublished(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(2);
}

const SHA256_CHUNK_BYTES = 512 * 1024;

function sha256File(path: string): string {
  const st = lstatSync(path);
  if (!st.isFile()) fail(`not a regular file: ${path}`);
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buf = Buffer.allocUnsafe(SHA256_CHUNK_BYTES);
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

function normalizePrivatePem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes('\n') && trimmed.includes('\\n')) {
    return trimmed.replace(/\\n/g, '\n').trim() + '\n';
  }
  return trimmed + '\n';
}

function loadKeyring(path: string): ReleaseMlDsa65KeyringConfig {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ReleaseMlDsa65KeyringConfig;
  const err = validateKeyringConfig(parsed);
  if (err) fail(`invalid keyring ${path}: ${err}`);
  return parsed;
}

function writeGithubOutput(outputPath: string | null, values: Record<string, string>): void {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join('');
  appendFileSync(outputPath, lines, 'utf8');
}

function matchSigningKey(
  keyring: ReleaseMlDsa65KeyringConfig,
  derivedSpkiDer: Buffer,
  tagVersion: string,
  requestedKeyId: string | null,
  allowedStatuses: ReadonlyArray<ReleaseMlDsa65Key['status']>,
  roleLabel: string,
): ReleaseMlDsa65Key {
  const eligibleKeys = keyring.keys.filter((k) => allowedStatuses.includes(k.status));
  if (eligibleKeys.length === 0) {
    fail(`no ${allowedStatuses.join('/')} key is pinned in keyring for ${roleLabel}; cannot sign release`);
  }
  if (requestedKeyId) {
    if (!isValidKeyId(requestedKeyId)) fail(`invalid ${roleLabel} key_id: ${requestedKeyId}`);
    const found = keyring.keys.find((k) => k.key_id === requestedKeyId);
    if (!found) fail(`requested ${roleLabel} key_id ${requestedKeyId} is not present in keyring`);
    if (!allowedStatuses.includes(found.status)) {
      fail(`requested ${roleLabel} key_id ${requestedKeyId} has status '${found.status}' (must be ${allowedStatuses.join('/')})`);
    }
    const pinnedFp = computeSpkiFingerprint(found.spkiPem);
    if (!pinnedFp.spkiDer.equals(derivedSpkiDer)) {
      fail(`${roleLabel} private key does not match pinned public key for key_id ${requestedKeyId}`);
    }
    if (!versionInKeyRange(tagVersion, found)) {
      fail(`${roleLabel} key ${requestedKeyId} is outside version bounds for ${tagVersion}`);
    }
    return found;
  }

  const matches = eligibleKeys.filter((k) => computeSpkiFingerprint(k.spkiPem).spkiDer.equals(derivedSpkiDer));
  if (matches.length === 0) {
    fail(`${roleLabel} private key does not match any ${allowedStatuses.join('/')} pinned public key in keyring`);
  }
  if (matches.length > 1) {
    fail(`${roleLabel} private key matches multiple keyring entries (${matches.map((m) => m.key_id).join(', ')}); pass key_id explicitly`);
  }
  const matched = matches[0]!;
  if (!versionInKeyRange(tagVersion, matched)) {
    fail(`matched ${roleLabel} key ${matched.key_id} is outside version bounds for ${tagVersion}`);
  }
  return matched;
}

/**
 * Verify that simulated older clients holding ONLY a retiring overlap key (or any
 * non-revoked issuer key referenced in keyring.endorsements) can still verify this
 * release offline via either direct co-signature or the embedded endorsement chain.
 */
function verifyRotationContinuity(
  tag: string,
  tagVersion: string,
  rawSha256Sums: Buffer,
  rawSignature: Buffer,
  keyring: ReleaseMlDsa65KeyringConfig,
  onFail: (msg: string) => never = fail,
): void {
  const checkedKeys = new Map<string, ReleaseMlDsa65Key>();
  for (const k of keyring.keys) {
    if (k.status === 'retiring' && versionInKeyRange(tagVersion, k)) {
      checkedKeys.set(k.key_id, k);
    }
  }
  for (const e of keyring.endorsements ?? []) {
    const issuer = keyring.keys.find((k) => k.key_id === e.issuer_key_id);
    if (issuer && issuer.status !== 'revoked') {
      checkedKeys.set(issuer.key_id, issuer);
    }
  }
  for (const legacyKey of checkedKeys.values()) {
    // Simulate a legacy client built before rotation: it pinned legacyKey as 'active'
    // and does not yet know the successor key directly.
    const legacyResult = verifyReleaseManifestSignature({
      expectedTag: tag,
      rawSha256Sums,
      rawSignature,
      keyring: {
        enforcedFromVersion: keyring.enforcedFromVersion,
        keys: [{ ...legacyKey, status: 'active' }],
      },
    });
    if (!legacyResult.ok) {
      onFail(
        `Rotation continuity check failed: a client pinned only to key ${legacyKey.key_id} would reject ${tag} (${legacyResult.reason}: ${legacyResult.error}). Provide GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY or commit a valid key_endorsement from ${legacyKey.key_id}.`,
      );
    }
  }
}

function runVerifyPublished(params: {
  tag: string;
  tagVersion: string;
  sumsPath: string;
  sigPath: string | null;
  digestsJsonPath: string;
  expectedAssets: string[];
  keyring: ReleaseMlDsa65KeyringConfig;
  requireSigning: boolean;
}): void {
  // Parse API metadata first so corrupt/unreadable digests-json aborts (exit 1)
  // rather than being mistaken for an incomplete release (exit 2).
  let rawAssetsJson:
    | { assets?: Array<{ name?: unknown; digest?: unknown; size?: unknown }> }
    | Array<{ name?: unknown; digest?: unknown; size?: unknown }>;
  try {
    rawAssetsJson = JSON.parse(readFileSync(params.digestsJsonPath, 'utf8'));
  } catch (err) {
    fail(`failed to parse digests-json at ${params.digestsJsonPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const assetList = Array.isArray(rawAssetsJson) ? rawAssetsJson : rawAssetsJson?.assets;
  if (!Array.isArray(assetList)) fail('digests-json must contain an assets array');

  const apiDigests = new Map<string, string>();
  const apiSizes = new Map<string, number>();
  for (const item of assetList) {
    if (typeof item?.name !== 'string') continue;
    if (typeof item.digest === 'string') {
      const m = DIGEST_FIELD_RE.exec(item.digest.trim());
      if (m) apiDigests.set(item.name, m[1]!.toLowerCase());
    }
    if (typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0) {
      apiSizes.set(item.name, item.size);
    }
  }

  function assertDownloadedMatchesApi(assetName: string, raw: Buffer): void {
    const expectedSize = apiSizes.get(assetName);
    if (expectedSize !== undefined && raw.length !== expectedSize) {
      fail(
        `downloaded ${assetName} size (${raw.length} bytes) does not match release API size (${expectedSize} bytes); refusing to treat a corrupt download as a broken published release`,
      );
    }
    const expectedDigest = apiDigests.get(assetName);
    if (expectedDigest !== undefined) {
      const actualDigest = createHash('sha256').update(raw).digest('hex');
      if (actualDigest !== expectedDigest) {
        fail(
          `downloaded ${assetName} sha256 (${actualDigest}) does not match release API digest (${expectedDigest}); refusing to treat a corrupt download as a broken published release`,
        );
      }
    }
  }

  if (!existsSync(params.sumsPath)) failPublished(`missing published SHA256SUMS at ${params.sumsPath}`);
  const rawSums = readFileSync(params.sumsPath);
  assertDownloadedMatchesApi(SHA256SUMS_ASSET_NAME, rawSums);
  const parsedSums = parseSha256Sums(rawSums);
  if (!parsedSums.ok) failPublished(`invalid published SHA256SUMS: ${parsedSums.error}`);

  for (const name of params.expectedAssets) {
    const manifestDigest = parsedSums.entries.get(name);
    if (!manifestDigest) failPublished(`published SHA256SUMS is missing expected asset ${name}`);
    const publishedDigest = apiDigests.get(name);
    if (!publishedDigest) {
      failPublished(`published GitHub release asset ${name} is missing positive sha256 digest evidence`);
    }
    if (manifestDigest !== publishedDigest) {
      failPublished(`digest mismatch for published asset ${name}: SHA256SUMS=${manifestDigest} github=${publishedDigest}`);
    }
  }

  const sigExists = params.sigPath !== null && existsSync(params.sigPath);
  if (params.requireSigning && !sigExists) {
    failPublished(`published release ${params.tag} is missing required ${SHA256SUMS_SIG_ASSET_NAME}`);
  }
  if (sigExists) {
    const rawSig = readFileSync(params.sigPath!);
    assertDownloadedMatchesApi(SHA256SUMS_SIG_ASSET_NAME, rawSig);
    const hasConfiguredTrust =
      params.keyring.keys.length > 0 || params.keyring.enforcedFromVersion !== null || params.requireSigning;
    if (hasConfiguredTrust) {
      const res = verifyReleaseManifestSignature({
        expectedTag: params.tag,
        rawSha256Sums: rawSums,
        rawSignature: rawSig,
        keyring: params.keyring,
      });
      if (!res.ok) failPublished(`published ML-DSA-65 signature verification failed (${res.reason}): ${res.error}`);
      verifyRotationContinuity(params.tag, params.tagVersion, rawSums, rawSig, params.keyring, failPublished);
      console.log(
        `Verified published ${params.tag}: ${params.expectedAssets.length} asset digests match SHA256SUMS and ML-DSA-65 signature verified (key_id=${res.keyId}).`,
      );
    } else {
      const envParsed = parseSignatureEnvelope(rawSig);
      if (!envParsed.ok) failPublished(`published ${SHA256SUMS_SIG_ASSET_NAME} is malformed: ${envParsed.error}`);
      if (envParsed.envelope.tag !== params.tag) {
        failPublished(`published ${SHA256SUMS_SIG_ASSET_NAME} tag ${envParsed.envelope.tag} does not match ${params.tag}`);
      }
      const actualSha = createHash('sha256').update(rawSums).digest('hex');
      if (envParsed.envelope.sha256sums_sha256 !== actualSha) {
        failPublished(`published ${SHA256SUMS_SIG_ASSET_NAME} covers a stale SHA256SUMS digest`);
      }
      console.log(
        `Verified published ${params.tag}: ${params.expectedAssets.length} asset digests match SHA256SUMS and envelope metadata matches.`,
      );
    }
  } else {
    console.log(
      `Verified published ${params.tag}: ${params.expectedAssets.length} asset digests match SHA256SUMS (unsigned pre-enforcement).`,
    );
  }
}

function main(): void {
  const args = process.argv.slice(2);
  let tag: string | null = null;
  let outDir: string | null = null;
  let keyringPath = resolve(import.meta.dir, '..', 'src', 'core', 'release-mldsa65-keyring.json');
  let keyId: string | null = process.env.GBRAIN_RELEASE_MLDSA65_KEY_ID?.trim() || null;
  let additionalKeyId: string | null = process.env.GBRAIN_RELEASE_MLDSA65_ADDITIONAL_KEY_ID?.trim() || null;
  let privateKeyFile: string | null = null;
  let additionalPrivateKeyFile: string | null = null;
  let privateKeyStdin = false;
  let requireSigningFlag = process.env.GBRAIN_REQUIRE_MLDSA65_SIGNING?.trim().toLowerCase() === 'true';
  let verifyOnly = false;
  let verifyPublished = false;
  let sumsFile: string | null = null;
  let sigFile: string | null = null;
  let digestsJsonPath: string | null = null;
  let expectedAssetsCsv: string | null = null;
  let githubOutput: string | null = null;
  const files: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--tag') tag = args[++i] ?? null;
    else if (a === '--out-dir') outDir = args[++i] ?? null;
    else if (a === '--keyring') keyringPath = resolve(args[++i] ?? '');
    else if (a === '--key-id') keyId = (args[++i] ?? '').trim() || null;
    else if (a === '--additional-key-id') additionalKeyId = (args[++i] ?? '').trim() || null;
    else if (a === '--private-key-file') privateKeyFile = args[++i] ?? null;
    else if (a === '--additional-private-key-file') additionalPrivateKeyFile = args[++i] ?? null;
    else if (a === '--private-key-stdin') privateKeyStdin = true;
    else if (a === '--require-signing') requireSigningFlag = true;
    else if (a === '--verify-only') verifyOnly = true;
    else if (a === '--verify-published') verifyPublished = true;
    else if (a === '--sums') sumsFile = args[++i] ?? null;
    else if (a === '--sig') sigFile = args[++i] ?? null;
    else if (a === '--digests-json') digestsJsonPath = args[++i] ?? null;
    else if (a === '--expected-assets') expectedAssetsCsv = args[++i] ?? null;
    else if (a === '--github-output') githubOutput = args[++i] ?? null;
    else if (a === '--file') {
      const f = args[++i];
      if (!f) fail('--file requires a path');
      files.push(f);
    } else {
      fail(`unknown argument: ${a}`);
    }
  }

  if (!tag || !isValidReleaseTag(tag)) fail(`valid --tag vX.Y.Z(.W) is required (got ${JSON.stringify(tag)})`);
  const keyring = loadKeyring(keyringPath);
  const tagVersion = tag.replace(/^v/, '');
  const hasActiveKey = keyring.keys.some((k) => k.status === 'active');
  // Signer, verifier, completeness check, and client enforce the exact same floor:
  // revoking the last active key while enforcedFromVersion covers this tag fails
  // closed rather than silently publishing unsigned.
  const requireSigning = requireSigningFlag || isSignatureRequiredForVersion(tagVersion, keyring);

  if (verifyPublished) {
    if (!sumsFile) fail('--verify-published requires --sums <path>');
    if (!digestsJsonPath) fail('--verify-published requires --digests-json <path>');
    if (!expectedAssetsCsv || expectedAssetsCsv.trim().length === 0) {
      fail('--verify-published requires --expected-assets <comma-list>');
    }
    const expectedAssets = expectedAssetsCsv
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (expectedAssets.length === 0) fail('--expected-assets must list at least one asset');
    runVerifyPublished({
      tag,
      tagVersion,
      sumsPath: resolve(sumsFile),
      sigPath: sigFile ? resolve(sigFile) : null,
      digestsJsonPath: resolve(digestsJsonPath),
      expectedAssets,
      keyring,
      requireSigning,
    });
    return;
  }

  if (!outDir) fail('--out-dir is required');
  if (files.length === 0) fail('at least one --file <path> is required');

  const entries = files.map((filePath) => ({
    name: basename(filePath),
    sha256: sha256File(filePath),
  }));
  const expectedSums = formatSha256Sums(entries);

  const sumsPath = join(outDir, SHA256SUMS_ASSET_NAME);
  const sigPath = join(outDir, SHA256SUMS_SIG_ASSET_NAME);

  if (verifyOnly) {
    if (!existsSync(sumsPath)) fail(`missing ${sumsPath}`);
    const actualSums = readFileSync(sumsPath);
    if (!actualSums.equals(expectedSums)) {
      fail(`${sumsPath} does not match the hashed release artifacts byte-for-byte`);
    }
    const parsed = parseSha256Sums(actualSums);
    if (!parsed.ok) fail(`invalid ${sumsPath}: ${parsed.error}`);

    const sigExists = existsSync(sigPath);
    if (requireSigning && !sigExists) {
      fail(`missing required ML-DSA-65 signature at ${sigPath}`);
    }
    if (sigExists) {
      if (keyring.keys.length === 0) {
        fail(`found ${sigPath} but keyring has no pinned keys to verify it`);
      }
      const rawSig = readFileSync(sigPath);
      const res = verifyReleaseManifestSignature({
        expectedTag: tag,
        rawSha256Sums: actualSums,
        rawSignature: rawSig,
        keyring,
      });
      if (!res.ok) fail(`ML-DSA-65 verification failed (${res.reason}): ${res.error}`);
      verifyRotationContinuity(tag, tagVersion, actualSums, rawSig, keyring);
      console.log(`Verified ${SHA256SUMS_ASSET_NAME} (${entries.length} files) and ML-DSA-65 signature (key_id=${res.keyId}) for ${tag}.`);
    } else {
      console.log(`Verified unsigned ${SHA256SUMS_ASSET_NAME} (${entries.length} files) for ${tag} (no active key or floor pinned yet).`);
    }
    return;
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(sumsPath, expectedSums, { mode: 0o644 });
  if (existsSync(sigPath)) unlinkSync(sigPath);

  let rawSecret = '';
  if (privateKeyFile) {
    rawSecret = readFileSync(privateKeyFile, 'utf8');
  } else if (privateKeyStdin) {
    rawSecret = readFileSync(0, 'utf8');
  } else {
    rawSecret = process.env.GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY ?? '';
  }

  let rawAdditionalSecret = '';
  if (additionalPrivateKeyFile) {
    rawAdditionalSecret = readFileSync(additionalPrivateKeyFile, 'utf8');
  } else {
    rawAdditionalSecret = process.env.GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY ?? '';
  }

  const hasSecret = rawSecret.trim().length > 0;
  if (!requireSigning) {
    if (hasSecret) {
      console.log(
        '::notice::GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY is set, but no active key or enforcement floor is pinned in src/core/release-mldsa65-keyring.json yet; publishing SHA256SUMS unsigned until the public key is pinned.',
      );
    } else {
      console.log(
        'No active ML-DSA-65 key or enforcement floor pinned in src/core/release-mldsa65-keyring.json and GBRAIN_REQUIRE_MLDSA65_SIGNING is not true; publishing SHA256SUMS unsigned.',
      );
    }
    writeGithubOutput(githubOutput, { signed: 'false' });
    return;
  }

  if (!hasActiveKey) {
    fail(
      'ML-DSA-65 release signing is required (enforcedFromVersion or GBRAIN_REQUIRE_MLDSA65_SIGNING=true), but src/core/release-mldsa65-keyring.json has no active public key pinned (refusing to publish unsigned).',
    );
  }
  if (!hasSecret) {
    fail(
      'ML-DSA-65 release signing is required (active key or enforcement floor pinned, or GBRAIN_REQUIRE_MLDSA65_SIGNING=true), but GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY is unset.',
    );
  }

  const hasAdditional = rawAdditionalSecret.trim().length > 0;
  if (additionalKeyId && !hasAdditional) {
    fail(
      `GBRAIN_RELEASE_MLDSA65_ADDITIONAL_KEY_ID is set (${additionalKeyId}), but GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY is unset (refusing to silently skip co-signing).`,
    );
  }

  const pemBuf = Buffer.from(normalizePrivatePem(rawSecret), 'utf8');
  rawSecret = '';
  const additionalPemBuf = hasAdditional ? Buffer.from(normalizePrivatePem(rawAdditionalSecret), 'utf8') : null;
  rawAdditionalSecret = '';

  try {
    const derived = derivePublicKeyFromPrivate(pemBuf.toString('utf8'));
    const matchedKey = matchSigningKey(keyring, derived.spkiDer, tagVersion, keyId, ['active'], 'primary');

    let additionalSigners: Array<{ privateKeyPem: string; keyId: string }> | undefined;
    let additionalKey: ReleaseMlDsa65Key | null = null;
    if (additionalPemBuf) {
      const addDerived = derivePublicKeyFromPrivate(additionalPemBuf.toString('utf8'));
      additionalKey = matchSigningKey(
        keyring,
        addDerived.spkiDer,
        tagVersion,
        additionalKeyId,
        ['active', 'retiring'],
        'additional co-signer',
      );
      if (additionalKey.key_id === matchedKey.key_id) {
        fail(`additional co-signer key_id ${additionalKey.key_id} must differ from primary key_id`);
      }
      additionalSigners = [{ privateKeyPem: additionalPemBuf.toString('utf8'), keyId: additionalKey.key_id }];
    }

    const envelope = signReleaseManifest({
      tag,
      rawSha256Sums: expectedSums,
      privateKeyPem: pemBuf.toString('utf8'),
      keyId: matchedKey.key_id,
      ...(additionalSigners ? { additionalSigners } : {}),
      ...(keyring.endorsements && keyring.endorsements.length > 0 ? { keyEndorsements: keyring.endorsements } : {}),
    });
    const sigBytes = Buffer.from(JSON.stringify(envelope, null, 2) + '\n', 'utf8');

    const verified = verifyReleaseManifestSignature({
      expectedTag: tag,
      rawSha256Sums: expectedSums,
      rawSignature: sigBytes,
      keyring,
    });
    if (!verified.ok) {
      fail(`CI self-verification of freshly generated signature failed (${verified.reason}): ${verified.error}`);
    }
    if (verified.keyId !== matchedKey.key_id) {
      fail(`CI self-verification matched unexpected key ${verified.keyId} (expected ${matchedKey.key_id})`);
    }
    if (additionalKey) {
      const overlapVerified = verifyReleaseManifestSignature({
        expectedTag: tag,
        rawSha256Sums: expectedSums,
        rawSignature: sigBytes,
        keyring: { enforcedFromVersion: keyring.enforcedFromVersion, keys: [additionalKey] },
      });
      if (!overlapVerified.ok) {
        fail(`CI co-signer self-verification failed for ${additionalKey.key_id} (${overlapVerified.reason}): ${overlapVerified.error}`);
      }
    }
    // Fail closed if any retiring overlap key or non-revoked endorsement issuer
    // cannot verify the freshly signed envelope (either via co-signature or endorsement).
    verifyRotationContinuity(tag, tagVersion, expectedSums, sigBytes, keyring);

    writeFileSync(sigPath, sigBytes, { mode: 0o644 });
    writeGithubOutput(githubOutput, { signed: 'true' });
    console.log(
      `Signed and verified ${SHA256SUMS_ASSET_NAME} (${entries.length} artifacts) for ${tag} with ML-DSA-65 key_id=${matchedKey.key_id}${additionalKey ? ` (+ co-signer ${additionalKey.key_id})` : ''}${keyring.endorsements?.length ? ` (+${keyring.endorsements.length} endorsement(s))` : ''}.`,
    );
  } finally {
    pemBuf.fill(0);
    if (additionalPemBuf) additionalPemBuf.fill(0);
  }
}

main();
