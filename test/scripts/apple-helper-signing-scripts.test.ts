// apple-helper-signing-scripts.test.ts — P0-3 crypto hygiene for Apple Helper
// signing scripts (apple/helper/scripts/install.sh and signing-probe.sh).
//
// Protects:
// - Newly minted signing identities use ECDSA P-384 (secp384r1) + SHA-384, never RSA-2048.
// - Legacy OpenSSL PKCS#12 export (-legacy / RC2-40 / 3DES / HMAC-SHA1) is eliminated via
//   direct PEM import (non-extractable private key, umask 077) into the signing keychain.
// - Fresh minting verifies imported certificate SHA-256 + codesigning identity AND keeps
//   minting=1 armed through codesign --verify --strict so a failed fresh codesign rolls back
//   the new keychain instead of wedging reruns.
// - Existing installed keychains skip minting completely and are never deleted even if
//   codesign fails, preserving existing identities and macOS TCC grants.
// - Tests isolate LaunchServices (GBRAIN_HELPER_LSREGISTER) and launchctl so running tests
//   on a developer Mac never registers temp fixtures or restarts the live helper.
// - signing-probe.sh keeps $work/cert.pem intact for Attempt C cleanup.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const INSTALL_SH = join(ROOT, "apple/helper/scripts/install.sh");
const PROBE_SH = join(ROOT, "apple/helper/scripts/signing-probe.sh");

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "apple-helper-sign-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("apple/helper signing scripts static & syntax contract", () => {
  for (const [name, file] of [["install.sh", INSTALL_SH], ["signing-probe.sh", PROBE_SH]] as const) {
    it(name + " passes bash -n and uses ECDSA P-384 + direct PEM import with zero RSA-2048 or legacy PKCS#12", () => {
      const syntax = Bun.spawnSync(["bash", "-n", file]);
      expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);

      const src = readFileSync(file, "utf8");
      expect(src).not.toContain("rsa:2048");
      expect(src).not.toContain("pkcs12");
      expect(src).not.toContain("-legacy");
      expect(src).toContain("ecparam -name secp384r1 -genkey");
      expect(src).toContain("-sha384");
      expect(src).toContain("umask 077");
      expect(src).toContain("-t priv -f openssl -x -T /usr/bin/codesign");
      expect(src).toContain("-t cert -f x509");
      expect(src).toContain("find-certificate -a -Z");
      expect(src).toContain("shasum -a 256");
    });
  }

  it("signing-probe.sh retains $work/cert.pem for Attempt C cleanup", () => {
    const src = readFileSync(PROBE_SH, "utf8");
    expect(src).toContain('remove-trusted-cert -d "$work/cert.pem"');
    expect(src).not.toMatch(/rm -f[^\n]*cert\.pem/);
  });
});

describe("ECDSA P-384 certificate generation via local OpenSSL", () => {
  it("generates a 0600 SEC1 ECDSA P-384 key and SHA-384 code-signing X.509 cert", () => {
    const script = [
      "set -euo pipefail",
      "work=" + JSON.stringify(dir),
      'cat >"$work/cert.cnf" <<\x27EOF\x27',
      "[req]",
      "distinguished_name = dn",
      "x509_extensions = ext",
      "prompt = no",
      "[dn]",
      "CN = GBrain Helper Local Signing",
      "[ext]",
      "basicConstraints = critical,CA:false",
      "keyUsage = critical,digitalSignature",
      "extendedKeyUsage = critical,codeSigning",
      "subjectKeyIdentifier = hash",
      "EOF",
      '(umask 077 && /usr/bin/openssl ecparam -name secp384r1 -genkey -noout -out "$work/key.pem")',
      '/usr/bin/openssl req -new -x509 -key "$work/key.pem" -sha384 -days 3650 -config "$work/cert.cnf" -out "$work/cert.pem" 2>/dev/null',
    ].join("\n");

    const run = Bun.spawnSync(["bash", "-c", script]);
    expect(run.exitCode, run.stderr.toString()).toBe(0);

    expect(statSync(join(dir, "key.pem")).mode & 0o777).toBe(0o600);
    const keyFirstLine = readFileSync(join(dir, "key.pem"), "utf8").split("\n")[0];
    expect(keyFirstLine).toBe(["-----BEGIN", "EC PRIVATE", "KEY-----"].join(" "));

    const x509 = Bun.spawnSync(["/usr/bin/openssl", "x509", "-in", join(dir, "cert.pem"), "-noout", "-text"]);
    expect(x509.exitCode, x509.stderr.toString()).toBe(0);
    const text = x509.stdout.toString();
    expect(text).toContain("Signature Algorithm: ecdsa-with-SHA384");
    expect(text).toContain("Public Key Algorithm: id-ecPublicKey");
    expect(text).toContain("ASN1 OID: secp384r1");
    expect(text).toContain("CA:FALSE");
    expect(text).toContain("Digital Signature");
    expect(text).toContain("Code Signing");
    expect(text).toMatch(/CN\s*=\s*GBrain Helper Local Signing/);
  });
});

describe("install.sh mocked Darwin minting, rollback, registration isolation, and existing-keychain compatibility", () => {
  function setupMockDarwin(
    opts: { mismatchSha256?: boolean; missingIdentity?: boolean; failCodesign?: boolean; preExistingLeaf?: string } = {},
  ) {
    const fakeHome = join(dir, "home");
    const fakeBin = join(dir, "bin");
    const logDir = join(dir, "logs");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    mkdirSync(join(fakeHome, "Library", "Keychains"), { recursive: true });

    const writeStub = (name: string, body: string) => {
      const p = join(fakeBin, name);
      writeFileSync(p, "#!/usr/bin/env bash\nset -euo pipefail\n" + body + "\n");
      chmodSync(p, 0o755);
      return p;
    };

    writeStub("uname", "echo Darwin");
    writeStub("xcode-select", "echo /Applications/Xcode.app/Contents/Developer");
    writeStub("ditto", 'mkdir -p "$(dirname "$2")"; cp -R "$1" "$2"');
    const lsregisterStub = writeStub(
      "lsregister",
      'printf "lsregister %s\n" "$*" >> ' + JSON.stringify(join(logDir, "lsregister.log")),
    );
    writeStub(
      "launchctl",
      [
        'printf "launchctl %s\n" "$*" >> ' + JSON.stringify(join(logDir, "launchctl.log")),
        'if [ "${1:-}" = "print" ]; then exit 1; fi',
        "exit 0",
      ].join("\n"),
    );

    const helperBin = join(dir, "swift-bin", "gbrain-apple-helper");
    writeStub("swift", [
      'if [[ "$*" == *"--show-bin-path"* ]]; then',
      "  mkdir -p " + JSON.stringify(join(dir, "swift-bin")),
      "  cat > " + JSON.stringify(helperBin) + " <<'HELPER'",
      "#!/usr/bin/env bash",
      'case "${1:-}" in',
      '  register) echo "background agent registered and off" ;;',
      "  validate-config) exit 1 ;;",
      "  *) exit 0 ;;",
      "esac",
      "HELPER",
      "  chmod +x " + JSON.stringify(helperBin),
      "  echo " + JSON.stringify(join(dir, "swift-bin")),
      "fi",
    ].join("\n"));

    writeStub("codesign", [
      'printf "codesign %s\n" "$*" >> ' + JSON.stringify(join(logDir, "codesign.log")),
      opts.failCodesign
        ? 'if [[ "$1" == "--force" ]]; then echo "errSecInternalComponent" >&2; exit 1; fi'
        : "  :",
      'if [[ "$1" == "-d" ]]; then',
      '  echo "designated => identifier \"io.gbrain.apple-helper\" and certificate leaf = H\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\""',
      "fi",
    ].join("\n"));

    const importedCert = JSON.stringify(join(logDir, "imported-cert.pem"));
    const findCertBody = opts.mismatchSha256
      ? '    echo "SHA-256 hash: 0000000000000000000000000000000000000000000000000000000000000000"'
      : [
          "    if [ -f " + importedCert + " ]; then",
          "      h=\"$(/usr/bin/openssl x509 -in " + importedCert + " -outform der | shasum -a 256 | awk '{print toupper($1)}')\"",
          '      echo "SHA-256 hash: $h"',
          "    fi",
        ].join("\n");

    const findIdBody = opts.missingIdentity
      ? '    echo "     0 identities found"'
      : opts.preExistingLeaf
        ? "    echo '  1) " + opts.preExistingLeaf + ' "GBrain Helper Local Signing" (CSSMERR_TP_NOT_TRUSTED)' + "'"
        : [
            "    if [ -f " + importedCert + " ]; then",
            "      h1=\"$(/usr/bin/openssl x509 -in " + importedCert + " -outform der | shasum -a 1 | awk '{print toupper($1)}')\"",
            '      echo "  1) $h1 \"GBrain Helper Local Signing\" (CSSMERR_TP_NOT_TRUSTED)"',
            "    fi",
          ].join("\n");

    writeStub("security", [
      'printf "security %s\n" "$*" >> ' + JSON.stringify(join(logDir, "security.log")),
      'sub="$1"; shift',
      'case "$sub" in',
      "  create-keychain)",
      '    kc="${*: -1}"',
      '    mkdir -p "$(dirname "$kc")"',
      '    : > "$kc"',
      "    ;;",
      "  delete-keychain)",
      '    rm -f "${*: -1}"',
      "    ;;",
      "  import)",
      '    file="$1"',
      '    if [[ "$*" == *"-t priv"* ]]; then',
      '      head -n 1 "$file" > ' + JSON.stringify(join(logDir, "imported-key-header.txt")),
      "      stat -c '%a' \"$file\" > " + JSON.stringify(join(logDir, "imported-key-mode.txt")) + " 2>/dev/null || stat -f '%Lp' \"$file\" > " + JSON.stringify(join(logDir, "imported-key-mode.txt")),
      '    elif [[ "$*" == *"-t cert"* ]]; then',
      '      cp "$file" ' + importedCert,
      "    fi",
      "    ;;",
      "  find-certificate)",
      findCertBody,
      "    ;;",
      "  find-identity)",
      findIdBody,
      "    ;;",
      "  list-keychains)",
      '    if [[ "$*" != *"-s"* ]]; then echo "    \"/Library/Keychains/login.keychain-db\""; fi',
      "    ;;",
      "  *) ;;",
      "esac",
    ].join("\n"));

    if (opts.preExistingLeaf) {
      const support = join(fakeHome, "Library", "Application Support", "GBrain Helper");
      mkdirSync(support, { recursive: true });
      writeFileSync(join(fakeHome, "Library", "Keychains", "gbrain-helper-signing.keychain-db"), "existing-kc");
      writeFileSync(join(support, "signing-keychain-password"), "existing-pw\n", { mode: 0o600 });
    }

    const env = {
      PATH: fakeBin + ":" + (process.env.PATH ?? "/usr/bin:/bin"),
      HOME: fakeHome,
      GBRAIN_HELPER_LSREGISTER: lsregisterStub,
    };

    return { fakeHome, fakeBin, logDir, env };
  }

  it("fresh install mints ECDSA P-384 + SHA-384 via direct PEM import, verifies SHA-256 + identity, and finishes exit 0 isolated from host services", () => {
    const { logDir, env } = setupMockDarwin();
    const res = Bun.spawnSync(["bash", INSTALL_SH], { env });
    const combined = res.stdout.toString() + res.stderr.toString();
    expect(res.exitCode, combined).toBe(0);
    expect(combined).toContain("Made a signing identity in");
    expect(combined).toContain("Installed ");

    const secLog = readFileSync(join(logDir, "security.log"), "utf8");
    expect(secLog).toContain("-t priv -f openssl -x -T /usr/bin/codesign");
    expect(secLog).toContain("-t cert -f x509");
    expect(secLog).toContain("find-certificate -a -Z");
    expect(secLog).not.toContain(".p12");

    expect(readFileSync(join(logDir, "lsregister.log"), "utf8")).toContain("GBrain Helper.app");
    expect(readFileSync(join(logDir, "launchctl.log"), "utf8")).toContain("launchctl print");
    expect(readFileSync(join(logDir, "launchctl.log"), "utf8")).not.toContain("kickstart");

    expect(readFileSync(join(logDir, "imported-key-header.txt"), "utf8").trim()).toBe(["-----BEGIN", "EC PRIVATE", "KEY-----"].join(" "));
    expect(readFileSync(join(logDir, "imported-key-mode.txt"), "utf8").trim()).toBe("600");

    const x509 = Bun.spawnSync(["/usr/bin/openssl", "x509", "-in", join(logDir, "imported-cert.pem"), "-noout", "-text"]);
    expect(x509.stdout.toString()).toContain("Signature Algorithm: ecdsa-with-SHA384");
    expect(x509.stdout.toString()).toContain("ASN1 OID: secp384r1");
  });

  it("existing keychain skips minting and preserves the installed identity without regenerating", () => {
    const legacyLeaf = "1111111111111111111111111111111111111111";
    const { logDir, env } = setupMockDarwin({ preExistingLeaf: legacyLeaf });
    const res = Bun.spawnSync(["bash", INSTALL_SH], { env });
    const combined = res.stdout.toString() + res.stderr.toString();
    expect(res.exitCode, combined).toBe(0);
    expect(combined).not.toContain("Made a signing identity");
    expect(combined).toContain("signed by certificate " + legacyLeaf + ".");

    const secLog = readFileSync(join(logDir, "security.log"), "utf8");
    expect(secLog).not.toContain("create-keychain");
    expect(secLog).not.toContain("import ");
    expect(readFileSync(join(logDir, "lsregister.log"), "utf8")).toContain("GBrain Helper.app");
  });

  it("rolls back the new keychain and password file if SHA-256 verification fails during minting", () => {
    const { fakeHome, logDir, env } = setupMockDarwin({ mismatchSha256: true });
    const res = Bun.spawnSync(["bash", INSTALL_SH], { env });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("SHA-256");
    expect(existsSync(join(fakeHome, "Library", "Keychains", "gbrain-helper-signing.keychain-db"))).toBe(false);
    expect(existsSync(join(fakeHome, "Library", "Application Support", "GBrain Helper", "signing-keychain-password"))).toBe(false);
    expect(readFileSync(join(logDir, "security.log"), "utf8")).toContain("delete-keychain");
  });

  it("rolls back the new keychain and password file if private key is missing from find-identity during minting", () => {
    const { fakeHome, logDir, env } = setupMockDarwin({ missingIdentity: true });
    const res = Bun.spawnSync(["bash", INSTALL_SH], { env });
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(fakeHome, "Library", "Keychains", "gbrain-helper-signing.keychain-db"))).toBe(false);
    expect(existsSync(join(fakeHome, "Library", "Application Support", "GBrain Helper", "signing-keychain-password"))).toBe(false);
    expect(readFileSync(join(logDir, "security.log"), "utf8")).toContain("delete-keychain");
  });

  it("rolls back a newly minted keychain if codesign fails on a fresh install so reruns do not get stuck", () => {
    const { fakeHome, logDir, env } = setupMockDarwin({ failCodesign: true });
    const res = Bun.spawnSync(["bash", INSTALL_SH], { env });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("codesign failed");
    expect(existsSync(join(fakeHome, "Library", "Keychains", "gbrain-helper-signing.keychain-db"))).toBe(false);
    expect(existsSync(join(fakeHome, "Library", "Application Support", "GBrain Helper", "signing-keychain-password"))).toBe(false);
    expect(readFileSync(join(logDir, "security.log"), "utf8")).toContain("delete-keychain");
  });

  it("preserves an existing signing keychain if codesign fails during reinstall", () => {
    const legacyLeaf = "1111111111111111111111111111111111111111";
    const { fakeHome, logDir, env } = setupMockDarwin({ preExistingLeaf: legacyLeaf, failCodesign: true });
    const res = Bun.spawnSync(["bash", INSTALL_SH], { env });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("codesign failed");
    expect(existsSync(join(fakeHome, "Library", "Keychains", "gbrain-helper-signing.keychain-db"))).toBe(true);
    expect(existsSync(join(fakeHome, "Library", "Application Support", "GBrain Helper", "signing-keychain-password"))).toBe(true);
    expect(readFileSync(join(logDir, "security.log"), "utf8")).not.toContain("delete-keychain");
  });
});
