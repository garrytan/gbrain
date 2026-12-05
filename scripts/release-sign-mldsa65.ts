#!/usr/bin/env bun
/**
 * Generate canonical SHA256SUMS, optionally sign with FIPS 204 ML-DSA-65, and
 * verify offline against the repository's pinned keyring (GST-5003).
 *
 * Rollout & rotation contract:
 * - While src/core/release-mldsa65-keyring.json has NO active keys,
 *   enforcedFromVersion === null, AND GBRAIN_REQUIRE_MLDSA65_SIGNING !== 'true',
 *   writes SHA256SUMS unsigned (signed=false) so existing releases never break
 *   before key pinning — even if the private secret was pre-staged first.
 * - Once at least one active key is pinned, enforcedFromVersion covers the tag,
 *   or GBRAIN_REQUIRE_MLDSA65_SIGNING=true, fails closed if the private key is
 *   missing, if no active key remains (e.g. emergency revocation), if the key
 *   mismatches the pinned public key, or if offline verification fails.
 * - Optional dual-signing during key rotation: set GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY
 *   (or --additional-private-key-file) to co-sign with a retiring/active overlap key
 *   so clients pinned only to the previous key can verify and self-update cleanly.
 */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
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
  signReleaseManifest,
  validateKeyringConfig,
  verifyReleaseManifestSignature,
  versionInKeyRange,
  type ReleaseMlDsa65Key,
  type ReleaseMlDsa65KeyringConfig,
} from '../src/core/release-mldsa65.ts';

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function sha256File(path: string): string {
  const st = lstatSync(path);
  if (!st.isFile()) fail(`not a regular file: ${path}`);
  return createHash('sha256').update(readFileSync(path)).digest('hex');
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
  if (!outDir) fail('--out-dir is required');
  if (files.length === 0) fail('at least one --file <path> is required');

  const keyring = loadKeyring(keyringPath);
  const tagVersion = tag.replace(/^v/, '');
  const hasActiveKey = keyring.keys.some((k) => k.status === 'active');
  // Signer, verifier, and client enforce the exact same floor: revoking the last
  // active key while enforcedFromVersion covers this tag fails closed rather than
  // silently publishing an unsigned release.
  const requireSigning = requireSigningFlag || hasActiveKey || isSignatureRequiredForVersion(tagVersion, keyring);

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
      const res = verifyReleaseManifestSignature({
        expectedTag: tag,
        rawSha256Sums: actualSums,
        rawSignature: readFileSync(sigPath),
        keyring,
      });
      if (!res.ok) fail(`ML-DSA-65 verification failed (${res.reason}): ${res.error}`);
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

  const pemBuf = Buffer.from(normalizePrivatePem(rawSecret), 'utf8');
  rawSecret = '';
  const hasAdditional = rawAdditionalSecret.trim().length > 0;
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

    writeFileSync(sigPath, sigBytes, { mode: 0o644 });
    writeGithubOutput(githubOutput, { signed: 'true' });
    console.log(
      `Signed and verified ${SHA256SUMS_ASSET_NAME} (${entries.length} artifacts) for ${tag} with ML-DSA-65 key_id=${matchedKey.key_id}${additionalKey ? ` (+ co-signer ${additionalKey.key_id})` : ''}.`,
    );
  } finally {
    pemBuf.fill(0);
    if (additionalPemBuf) additionalPemBuf.fill(0);
  }
}

main();
