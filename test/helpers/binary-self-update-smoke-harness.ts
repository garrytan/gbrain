/**
 * Standalone entrypoint for the WS2 + PQ Wave 1.2 compiled-binary integrity smoke test.
 *
 * The unit tests inject seams, which HIDES the one risk that actually matters for
 * a compiled binary: do `node:crypto` (SHA-256 + FIPS 204 ML-DSA-65 keygen/sign/verify),
 * JSON keyring imports, base64 decode, and JSON parse survive
 * `bun build --compile --bytecode --format=esm --no-compile-autoload-bunfig`?
 *
 * This harness runs BOTH the SLSA attestation path AND the offline ML-DSA-65 release
 * signature path (valid verify, tampered SHA256SUMS, tag mismatch, revoked key) fully
 * OFFLINE inside the compiled binary, and prints a sentinel.
 *
 * Compiled + executed by test/binary-self-update-compiled.serial.test.ts.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultComputeDigest,
  EXPECTED_BUILDER_IDS,
  parseAttestationBundle,
  verifyIntegrity,
  verifyReleaseManifestSignature,
  type ParsedAttestation,
} from '../../src/core/binary-self-update.ts';
import {
  computeSpkiFingerprint,
  formatSha256Sums,
  signReleaseManifest,
  type ReleaseMlDsa65KeyringConfig,
} from '../../src/core/release-mldsa65.ts';

// Derived from the source constant so a workflow rename can't silently split
// the harness from the real verify. (test/binary-self-update.test.ts keeps its
// own literal deliberately, as a regression pin.)
const BUILDER = EXPECTED_BUILDER_IDS[0]!;

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-smoke-'));
  try {
    const bin = join(dir, 'gbrain-linux-x64');
    writeFileSync(bin, 'PRETEND BINARY BYTES\n');

    // Real crypto: sha256 of the file.
    const digest = defaultComputeDigest(bin);
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`bad digest: ${digest}`);

    // Real base64 + JSON: build a bundle exactly like the GitHub API returns,
    // then round-trip it through parseAttestationBundle.
    const stmt = {
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: 'gbrain-linux-x64', digest: { sha256: digest } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: { runDetails: { builder: { id: BUILDER } } },
    };
    const bundle = { dsseEnvelope: { payload: Buffer.from(JSON.stringify(stmt)).toString('base64') } };
    const parsed = parseAttestationBundle(bundle);
    if (!parsed) throw new Error('parseAttestationBundle returned null on a valid bundle');

    const fetchOk = async (): Promise<ParsedAttestation[]> => [parsed];
    const fetchNone = async (): Promise<ParsedAttestation[] | null> => null;

    const okReason = await verifyIntegrity(bin, 'gbrain-linux-x64', defaultComputeDigest, fetchOk);
    if (okReason !== null) throw new Error(`expected verified, got ${okReason}`);

    const failReason = await verifyIntegrity(bin, 'gbrain-linux-x64', defaultComputeDigest, fetchNone);
    if (failReason !== 'integrity_unavailable') throw new Error(`expected integrity_unavailable, got ${failReason}`);

    // Real offline FIPS 204 ML-DSA-65 keygen + sign + verify inside the compiled binary.
    const kp = generateKeyPairSync('ml-dsa-65', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const fp = computeSpkiFingerprint(kp.publicKey);
    const sums = formatSha256Sums([{ name: 'gbrain-linux-x64', sha256: digest }]);
    const env = signReleaseManifest({
      tag: 'v0.60.810.0',
      rawSha256Sums: sums,
      privateKeyPem: kp.privateKey,
      keyId: fp.defaultKeyId,
    });
    const rawSig = Buffer.from(JSON.stringify(env, null, 2) + '\n', 'utf8');
    const keyring: ReleaseMlDsa65KeyringConfig = {
      enforcedFromVersion: '0.60.810.0',
      keys: [
        {
          key_id: fp.defaultKeyId,
          algorithm: 'ML-DSA-65',
          spkiPem: kp.publicKey,
          status: 'active',
          notBeforeVersion: '0.60.810.0',
          notAfterVersion: null,
        },
      ],
    };

    const pqOk = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring,
    });
    if (!pqOk.ok || pqOk.manifest.get('gbrain-linux-x64') !== digest) {
      throw new Error(`expected ML-DSA-65 verify ok, got ${JSON.stringify(pqOk)}`);
    }

    const tamperedSums = formatSha256Sums([{ name: 'gbrain-linux-x64', sha256: '0'.repeat(64) }]);
    const pqTampered = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: tamperedSums,
      rawSignature: rawSig,
      keyring,
    });
    if (pqTampered.ok || pqTampered.reason !== 'pq_signature_invalid') {
      throw new Error(`expected pq_signature_invalid on tampered sums, got ${JSON.stringify(pqTampered)}`);
    }

    const pqWrongTag = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.811.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring,
    });
    if (pqWrongTag.ok || pqWrongTag.reason !== 'pq_signature_tag_mismatch') {
      throw new Error(`expected pq_signature_tag_mismatch, got ${JSON.stringify(pqWrongTag)}`);
    }

    const pqRevoked = verifyReleaseManifestSignature({
      expectedTag: 'v0.60.810.0',
      rawSha256Sums: sums,
      rawSignature: rawSig,
      keyring: {
        enforcedFromVersion: '0.60.810.0',
        keys: [{ ...keyring.keys[0]!, status: 'revoked' }],
      },
    });
    if (pqRevoked.ok || pqRevoked.reason !== 'pq_key_revoked') {
      throw new Error(`expected pq_key_revoked, got ${JSON.stringify(pqRevoked)}`);
    }

    console.log('SMOKE_OK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.log(`SMOKE_FAIL: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
