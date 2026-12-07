#!/usr/bin/env bun
/**
 * Generate a fresh FIPS 204 ML-DSA-65 release signing keypair (GST-5003).
 *
 * Security invariants:
 * - Writes PKCS8 private key PEM ONLY to --out-private using atomic O_EXCL + 0600 mode.
 * - Refuses to overwrite an existing file or write to stdout/stderr/device paths.
 * - NEVER prints private key bytes to stdout or stderr; prints only SPKI public PEM,
 *   key_id, SPKI DER SHA-256 fingerprint, optional offline rotation endorsement, and
 *   a keyring entry snippet.
 */
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  MLDSA65_ALGORITHM,
  computeSpkiFingerprint,
  isValidKeyId,
  signKeyEndorsement,
  type ReleaseMlDsa65Key,
  type ReleaseMlDsa65KeyEndorsement,
} from '../src/core/release-mldsa65.ts';
import { parseSemver } from '../src/core/semver.ts';

function usage(msg?: string): never {
  if (msg) console.error(`error: ${msg}`);
  console.error(
    'Usage: bun scripts/release-keygen-mldsa65.ts --out-private <path> [--key-id <id>] [--not-before <version>] [--endorse-with <issuer-private-pem> --endorse-issuer-key-id <id> --endorse-not-before <version> [--endorse-not-after <version>]] [--json]',
  );
  process.exit(1);
}

function main(): void {
  const args = process.argv.slice(2);
  let outPrivate: string | null = null;
  let customKeyId: string | null = null;
  let notBefore: string | null = null;
  let endorseWith: string | null = null;
  let endorseIssuerKeyId: string | null = null;
  let endorseNotBefore: string | null = null;
  let endorseNotAfter: string | null = null;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--out-private') {
      outPrivate = args[++i] ?? null;
    } else if (a === '--key-id') {
      customKeyId = args[++i] ?? null;
    } else if (a === '--not-before') {
      notBefore = args[++i] ?? null;
    } else if (a === '--endorse-with') {
      endorseWith = args[++i] ?? null;
    } else if (a === '--endorse-issuer-key-id') {
      endorseIssuerKeyId = args[++i] ?? null;
    } else if (a === '--endorse-not-before') {
      endorseNotBefore = args[++i] ?? null;
    } else if (a === '--endorse-not-after') {
      endorseNotAfter = args[++i] ?? null;
    } else if (a === '--json') {
      asJson = true;
    } else if (a === '-h' || a === '--help') {
      usage();
    } else {
      usage(`unknown argument: ${a}`);
    }
  }

  if (process.platform === 'win32') {
    usage('refusing to generate release signing private key on Windows where POSIX 0600 does not restrict inherited NTFS ACLs; run on macOS or Linux');
  }
  if (!outPrivate || outPrivate.trim().length === 0) {
    usage('--out-private <path> is required (private keys are never printed to stdout)');
  }
  const trimmedPath = outPrivate.trim();
  if (
    trimmedPath === '-' ||
    trimmedPath === '/dev/stdout' ||
    trimmedPath === '/dev/stderr' ||
    trimmedPath === '/dev/fd/1' ||
    trimmedPath === '/dev/fd/2'
  ) {
    usage('refusing to write private key to stdout/stderr');
  }
  if (customKeyId !== null && !isValidKeyId(customKeyId)) {
    usage(`invalid --key-id: ${customKeyId}`);
  }
  if (notBefore !== null && !parseSemver(notBefore)) {
    usage(`invalid --not-before version: ${notBefore}`);
  }
  if (endorseWith !== null) {
    if (!endorseIssuerKeyId || !isValidKeyId(endorseIssuerKeyId)) {
      usage('--endorse-issuer-key-id <valid-id> is required with --endorse-with');
    }
    const effectiveEndorseNb = endorseNotBefore ?? notBefore;
    if (!effectiveEndorseNb || !parseSemver(effectiveEndorseNb)) {
      usage('--endorse-not-before <version> (or --not-before) is required with --endorse-with');
    }
    if (endorseNotAfter !== null && !parseSemver(endorseNotAfter)) {
      usage(`invalid --endorse-not-after version: ${endorseNotAfter}`);
    }
  }

  const resolvedPrivate = resolve(trimmedPath);
  mkdirSync(dirname(resolvedPrivate), { recursive: true, mode: 0o700 });

  const kp = generateKeyPairSync('ml-dsa-65', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const privBuf = Buffer.from(kp.privateKey, 'utf8');
  try {
    const fd = openSync(resolvedPrivate, 'wx', 0o600);
    try {
      writeFileSync(fd, privBuf);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(resolvedPrivate, 0o600);
  } finally {
    privBuf.fill(0);
  }

  const fp = computeSpkiFingerprint(kp.publicKey);
  const keyId = customKeyId ?? fp.defaultKeyId;
  const normalizedNotBefore = notBefore ? notBefore.replace(/^v/, '') : null;
  const entry: ReleaseMlDsa65Key = {
    key_id: keyId,
    algorithm: MLDSA65_ALGORITHM,
    spkiPem: kp.publicKey,
    status: 'active',
    notBeforeVersion: normalizedNotBefore,
    notAfterVersion: null,
  };

  let endorsement: ReleaseMlDsa65KeyEndorsement | null = null;
  if (endorseWith !== null) {
    const issuerPrivBuf = readFileSync(resolve(endorseWith));
    try {
      endorsement = signKeyEndorsement({
        issuerPrivateKeyPem: issuerPrivBuf.toString('utf8'),
        issuerKeyId: endorseIssuerKeyId!,
        endorsedSpkiPem: kp.publicKey,
        endorsedKeyId: keyId,
        notBeforeVersion: (endorseNotBefore ?? notBefore)!.replace(/^v/, ''),
        notAfterVersion: endorseNotAfter ? endorseNotAfter.replace(/^v/, '') : null,
      });
    } finally {
      issuerPrivBuf.fill(0);
    }
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          key_id: keyId,
          algorithm: MLDSA65_ALGORITHM,
          spki_sha256: fp.sha256,
          spki_pem: kp.publicKey,
          private_key_path: resolvedPrivate,
          keyring_entry: entry,
          ...(endorsement ? { key_endorsement: endorsement } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log('Generated ML-DSA-65 release signing keypair');
  console.log(`  private key saved (0600): ${resolvedPrivate}`);
  console.log(`  key_id:                   ${keyId}`);
  console.log(`  spki_sha256:              ${fp.sha256}`);
  console.log('');
  console.log('SPKI Public Key PEM:');
  console.log(kp.publicKey.trimEnd());
  console.log('');
  console.log('Keyring entry for src/core/release-mldsa65-keyring.json (also set "enforcedFromVersion"):');
  console.log(JSON.stringify(entry, null, 2));
  if (endorsement) {
    console.log('');
    console.log('Signed key_endorsement for src/core/release-mldsa65-keyring.json ("endorsements" array):');
    console.log(JSON.stringify(endorsement, null, 2));
  }
}

main();
