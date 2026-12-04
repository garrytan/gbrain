// ubi-runner-ssh-crypto.test.ts — scripts/ubicloud/ubi-runner.sh PQ SSH KEX and
// 256-bit AEAD cipher pinning with OpenSSH client capability probing.
//
// Protects:
// - Modern OpenSSH (9.9+/10.x) pins mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com
//   and aes256-gcm@openssh.com,chacha20-poly1305@openssh.com.
// - OpenSSH 8.5-9.8 (Ubuntu 24.04 OpenSSH 9.6p1) omits unsupported mlkem768x25519-sha256
//   and pins sntrup761x25519-sha512@openssh.com + 256-bit AEAD ciphers.
// - Older OpenSSH (<8.5) or failing ssh -Q probes omit unsupported options cleanly
//   without breaking set -Eeuo pipefail or passing empty option values.
// - ssh -Q probes read from /dev/null so piped stdin reaches the remote command.
// - Real host OpenSSH accepts the emitted flags via ssh -G localhost.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const RUNNER = join(ROOT, "scripts/ubicloud/ubi-runner.sh");

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ubi-ssh-crypto-"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "state", "vm-a"), { recursive: true });
  writeFileSync(
    join(dir, "state", "vm-a", "env"),
    "NAME=vm-a\nLOCATION=eu-central-h1\nSIZE=standard-16\nIP=192.0.2.1\nCREATED=yes\nCREATE_AT=0\nCREATE_PID=1\n",
  );
  writeFileSync(join(dir, "state", "vm-a", "key"), "");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function installStubSsh(opts: { kex?: string[]; cipher?: string[]; failQuery?: boolean; drainStdinOnQuery?: boolean }) {
  const kexLines = (opts.kex ?? []).join("\n");
  const cipherLines = (opts.cipher ?? []).join("\n");
  const script = [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "-Q" ]; then',
    opts.drainStdinOnQuery ? '  cat >> "${UBI_TEST_ROOT:?}/q-stdin.log"' : "  :",
    opts.failQuery ? "  exit 1" : "  :",
    '  case "${2:-}" in',
    "    kex) printf '%b' " + JSON.stringify(kexLines ? kexLines + "\n" : "") + " ;;",
    "    cipher) printf '%b' " + JSON.stringify(cipherLines ? cipherLines + "\n" : "") + " ;;",
    "  esac",
    "  exit 0",
    "fi",
    'printf "%s\n" "$*" >> "${UBI_TEST_ROOT:?}/ssh-argv.log"',
    'if [ -n "${UBI_CAPTURE_STDIN:-}" ]; then cat > "${UBI_TEST_ROOT:?}/remote-stdin.log"; fi',
    "exit 0",
  ].join("\n");
  const stub = join(dir, "bin", "ssh");
  writeFileSync(stub, script);
  chmodSync(stub, 0o755);
}

async function runRunner(args: string[], extraEnv: Record<string, string> = {}, stdin?: string) {
  const proc = Bun.spawn(["bash", RUNNER, ...args], {
    env: {
      PATH: join(dir, "bin") + ":" + (process.env.PATH ?? "/usr/bin:/bin"),
      HOME: dir,
      UBI_TEST_ROOT: dir,
      UBICLOUD_API_KEY: "test-token",
      UBI_RUNNER_STATE: join(dir, "state"),
      UBI_OWNER: "t1",
      UBI_HEARTBEAT: "0",
      ...extraEnv,
    },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

describe("ubi-runner.sh SSH PQ KEX and AEAD cipher pinning", () => {
  it("pins mlkem768x25519-sha256 + sntrup761x25519-sha512@openssh.com and 256-bit AEAD ciphers on OpenSSH 9.9+/10.x", async () => {
    installStubSsh({
      kex: [
        "curve25519-sha256",
        "sntrup761x25519-sha512",
        "sntrup761x25519-sha512@openssh.com",
        "mlkem768x25519-sha256",
      ],
      cipher: [
        "aes128-ctr",
        "aes128-gcm@openssh.com",
        "aes256-gcm@openssh.com",
        "chacha20-poly1305@openssh.com",
      ],
    });
    const r = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const argv = readFileSync(join(dir, "ssh-argv.log"), "utf8");
    expect(argv).toContain("-o KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com");
    expect(argv).toContain("-o Ciphers=aes256-gcm@openssh.com,chacha20-poly1305@openssh.com");
  });

  it("omits unsupported mlkem768x25519-sha256 on OpenSSH 9.6 (Ubuntu 24.04) and pins sntrup761x25519-sha512@openssh.com", async () => {
    installStubSsh({
      kex: ["curve25519-sha256", "sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes128-gcm@openssh.com", "aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"],
    });
    const r = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const argv = readFileSync(join(dir, "ssh-argv.log"), "utf8");
    expect(argv).toContain("-o KexAlgorithms=sntrup761x25519-sha512@openssh.com");
    expect(argv).not.toContain("mlkem768x25519-sha256");
    expect(argv).toContain("-o Ciphers=aes256-gcm@openssh.com,chacha20-poly1305@openssh.com");
  });

  it("omits KexAlgorithms cleanly on pre-8.5 classical-only OpenSSH while still pinning supported 256-bit AEAD cipher", async () => {
    installStubSsh({
      kex: ["curve25519-sha256", "diffie-hellman-group14-sha256"],
      cipher: ["aes128-ctr", "aes256-gcm@openssh.com"],
    });
    const r = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const argv = readFileSync(join(dir, "ssh-argv.log"), "utf8");
    expect(argv).not.toContain("KexAlgorithms");
    expect(argv).toContain("-o Ciphers=aes256-gcm@openssh.com");
  });

  it("handles failing ssh -Q probes cleanly without losing base ssh options or emitting empty flags", async () => {
    installStubSsh({ failQuery: true });
    const r = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const argv = readFileSync(join(dir, "ssh-argv.log"), "utf8");
    expect(argv).toContain("-i " + join(dir, "state", "vm-a", "key"));
    expect(argv).not.toContain("KexAlgorithms=");
    expect(argv).not.toContain("Ciphers=");
  });

  it("does not let ssh -Q probes consume piped stdin intended for the remote command", async () => {
    installStubSsh({
      kex: ["sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com"],
      drainStdinOnQuery: true,
    });
    const r = await runRunner(["ssh", "vm-a", "cat"], { UBI_CAPTURE_STDIN: "1" }, "important-tarball-payload\n");
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(readFileSync(join(dir, "q-stdin.log"), "utf8")).toBe("");
    expect(readFileSync(join(dir, "remote-stdin.log"), "utf8")).toBe("important-tarball-payload\n");
  });

  it("emits flags accepted by the host OpenSSH binary (ssh -G localhost)", async () => {
    const realSsh = Bun.which("ssh");
    expect(realSsh).toBeTruthy();
    const wrapper = [
      "#!/usr/bin/env bash",
      'if [ "${1:-}" = "-Q" ]; then exec ' + JSON.stringify(realSsh) + ' "$@"; fi',
      'printf "%s\n" "$@" > "${UBI_TEST_ROOT:?}/real-args.log"',
      "exit 0",
    ].join("\n");
    writeFileSync(join(dir, "bin", "ssh"), wrapper);
    chmodSync(join(dir, "bin", "ssh"), 0o755);

    const r = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const args = readFileSync(join(dir, "real-args.log"), "utf8").trim().split("\n");
    const optArgs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-o" && (args[i + 1]?.startsWith("KexAlgorithms=") || args[i + 1]?.startsWith("Ciphers="))) {
        optArgs.push("-o", args[i + 1]!);
      }
    }
    expect(optArgs.some((a) => a.startsWith("KexAlgorithms="))).toBe(true);
    expect(optArgs.some((a) => a.startsWith("Ciphers="))).toBe(true);

    const check = Bun.spawnSync([realSsh!, ...optArgs, "-G", "localhost"], { timeout: 10_000 });
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    const out = check.stdout.toString();
    expect(out).toMatch(/^kexalgorithms .*(mlkem768x25519-sha256|sntrup761x25519-sha512@openssh\.com)/m);
    expect(out).toMatch(/^ciphers aes256-gcm@openssh\.com,chacha20-poly1305@openssh\.com$/m);
  });
});
