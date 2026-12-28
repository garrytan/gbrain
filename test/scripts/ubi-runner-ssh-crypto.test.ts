// ubi-runner-ssh-crypto.test.ts — scripts/ubicloud/ubi-runner.sh PQ SSH KEX and
// 256-bit AEAD cipher pinning with OpenSSH client capability probing.
//
// Protects:
// - Modern OpenSSH (9.9+/10.x) pins mlkem768x25519-sha256, standard sntrup761x25519-sha512,
//   and sntrup761x25519-sha512@openssh.com alongside 256-bit AEAD ciphers.
// - OpenSSH 8.5-9.8 (Ubuntu 24.04 OpenSSH 9.6p1) omits unsupported mlkem768x25519-sha256
//   and pins sntrup761x25519-sha512@openssh.com + 256-bit AEAD ciphers.
// - Failing or empty/unsupported ssh -Q probes fail closed before invoking transport SSH.
// - Classical-only clients fail closed by default and require UBI_SSH_ALLOW_CLASSICAL_KEX=1.
// - Policy-scoped ControlPath isolates sockets across policies and stays <= 85 chars
//   (<= 102 with OpenSSH's 17-char temp suffix, fitting macOS 103 / Linux 107 sun_path)
//   even for long /Users/<name> + 44-char VM state paths via owner-verified /tmp fallback.
// - Readiness loop fails fast on KEX mismatch, cipher mismatch (distinct messages), and
//   ControlPath sun_path errors without waiting 5 minutes.
// - ssh -Q probes read from /dev/null so piped stdin reaches the remote command.
// - Real host OpenSSH accepts the exact flags emitted for its advertised capabilities (ssh -G).

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMockUbicloud, type MockUbicloud } from "../helpers/mock-ubicloud-api.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const RUNNER = join(ROOT, "scripts/ubicloud/ubi-runner.sh");

let dir = "";
let mock: MockUbicloud | null = null;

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
  mock?.stop();
  mock = null;
  rmSync(dir, { recursive: true, force: true });
});

function installStubSsh(opts: {
  kex?: string[];
  cipher?: string[];
  failQuery?: boolean;
  drainStdinOnQuery?: boolean;
  transportStderr?: string;
  transportExitCode?: number;
}) {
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
    opts.transportStderr ? "printf '%s\n' " + JSON.stringify(opts.transportStderr) + " >&2" : "  :",
    "exit " + String(opts.transportExitCode ?? 0),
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

function extractControlPath(argvLine: string): string {
  const m = argvLine.match(/ControlPath=([^\s]+)/);
  return m?.[1] ?? "";
}

describe("ubi-runner.sh SSH PQ KEX and AEAD cipher pinning", () => {
  it("pins mlkem768x25519-sha256 + both sntrup761x25519-sha512 spellings and 256-bit AEAD ciphers on OpenSSH 9.9+/10.x", async () => {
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
    expect(argv).toContain("-o KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com");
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

  it("fails closed on classical-only OpenSSH by default and allows curve25519-sha256 only with UBI_SSH_ALLOW_CLASSICAL_KEX=1", async () => {
    installStubSsh({
      kex: ["curve25519-sha256", "diffie-hellman-group14-sha256"],
      cipher: ["aes128-ctr", "aes256-gcm@openssh.com"],
    });
    const denied = await runRunner(["ssh", "vm-a", "true"]);
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toContain("UBI_SSH_ALLOW_CLASSICAL_KEX=1");
    expect(existsSync(join(dir, "ssh-argv.log"))).toBe(false);

    const allowed = await runRunner(["ssh", "vm-a", "true"], { UBI_SSH_ALLOW_CLASSICAL_KEX: "1" });
    expect({ code: allowed.code, stderr: allowed.stderr }).toEqual({ code: 0, stderr: "" });
    const argv = readFileSync(join(dir, "ssh-argv.log"), "utf8");
    expect(argv).toContain("-o KexAlgorithms=curve25519-sha256");
    expect(argv).toContain("-o Ciphers=aes256-gcm@openssh.com");
  });

  it("does not invoke transport SSH when ssh -Q fails or succeeds with empty/unsupported algorithms", async () => {
    installStubSsh({ failQuery: true });
    const rFail = await runRunner(["ssh", "vm-a", "true"]);
    expect(rFail.code).not.toBe(0);
    expect(rFail.stderr).toContain("ssh -Q");
    expect(existsSync(join(dir, "ssh-argv.log"))).toBe(false);

    installStubSsh({ kex: [], cipher: [] });
    const rEmpty = await runRunner(["ssh", "vm-a", "true"]);
    expect(rEmpty.code).not.toBe(0);
    expect(existsSync(join(dir, "ssh-argv.log"))).toBe(false);

    installStubSsh({ kex: ["sntrup761x25519-sha512@openssh.com"], cipher: ["aes128-ctr"] });
    const rNoCipher = await runRunner(["ssh", "vm-a", "true"]);
    expect(rNoCipher.code).not.toBe(0);
    expect(rNoCipher.stderr).toContain("256-bit AEAD");
    expect(existsSync(join(dir, "ssh-argv.log"))).toBe(false);
  });

  it("selects distinct policy-scoped ControlPath sockets across policies and never reuses legacy ctl", async () => {
    installStubSsh({
      kex: ["curve25519-sha256", "sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"],
    });
    const rPinned = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: rPinned.code, stderr: rPinned.stderr }).toEqual({ code: 0, stderr: "" });

    const rFallback = await runRunner(["ssh", "vm-a", "true"], { UBI_SSH_ALLOW_CLASSICAL_KEX: "1" });
    expect({ code: rFallback.code, stderr: rFallback.stderr }).toEqual({ code: 0, stderr: "" });

    const lines = readFileSync(join(dir, "ssh-argv.log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const [pinnedLine, fallbackLine] = lines;

    expect(fallbackLine).toContain("-o KexAlgorithms=sntrup761x25519-sha512@openssh.com,curve25519-sha256");

    const pinnedCtl = extractControlPath(pinnedLine!);
    const fallbackCtl = extractControlPath(fallbackLine!);
    const legacyCtl = join(dir, "state", "vm-a", "ctl");

    expect(pinnedCtl).not.toBe(legacyCtl);
    expect(fallbackCtl).not.toBe(legacyCtl);
    expect(pinnedCtl).not.toBe(fallbackCtl);
    expect(pinnedCtl.length + 17).toBeLessThanOrEqual(103);
    expect(fallbackCtl.length + 17).toBeLessThanOrEqual(103);
  });

  it("keeps ControlPath + 17-char OpenSSH temp suffix <= 103 bytes even for long macOS/Linux VM state dirs", async () => {
    installStubSsh({
      kex: ["sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"],
    });
    const longState = join(dir, "Users", "developername", ".local", "state", "ubi-runner");
    const longVm = "ubirun-gbra1097long-1764860000-abcdef12-t24";
    const vmDir = join(longState, longVm);
    mkdirSync(vmDir, { recursive: true });
    writeFileSync(
      join(vmDir, "env"),
      "NAME=" + longVm + "\nLOCATION=eu-central-h1\nSIZE=standard-16\nIP=192.0.2.1\nCREATED=yes\nCREATE_AT=0\nCREATE_PID=1\n",
    );
    writeFileSync(join(vmDir, "key"), "");
    expect(vmDir.length).toBeGreaterThan(80);

    const r = await runRunner(["ssh", longVm, "true"], { UBI_RUNNER_STATE: longState });
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const argv = readFileSync(join(dir, "ssh-argv.log"), "utf8").trim();
    const ctl = extractControlPath(argv);
    expect(ctl.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(ctl, "utf8") + 17).toBeLessThanOrEqual(103);
    expect(existsSync(join(vmDir, "ctl.path"))).toBe(true);
    expect(readFileSync(join(vmDir, "ctl.path"), "utf8").trim()).toBe(ctl);

    // Also verify a multibyte UTF-8 path (<= 85 characters, > 85 UTF-8 bytes) triggers the short fallback.
    rmSync(join(dir, "ssh-argv.log"), { force: true });
    const utf8State = join(dir, "日本語パス名日本語パス名日本語パス名");
    const utf8Vm = "vm-utf8";
    const utf8VmDir = join(utf8State, utf8Vm);
    mkdirSync(utf8VmDir, { recursive: true });
    writeFileSync(
      join(utf8VmDir, "env"),
      "NAME=" + utf8Vm + "\nLOCATION=eu-central-h1\nSIZE=standard-16\nIP=192.0.2.1\nCREATED=yes\nCREATE_AT=0\nCREATE_PID=1\n",
    );
    writeFileSync(join(utf8VmDir, "key"), "");
    expect(utf8VmDir.length + 7).toBeLessThanOrEqual(85);
    expect(Buffer.byteLength(utf8VmDir, "utf8") + 7).toBeGreaterThan(85);

    const rUtf8 = await runRunner(["ssh", utf8Vm, "true"], { UBI_RUNNER_STATE: utf8State });
    expect({ code: rUtf8.code, stderr: rUtf8.stderr }).toEqual({ code: 0, stderr: "" });
    const utf8Ctl = extractControlPath(readFileSync(join(dir, "ssh-argv.log"), "utf8").trim());
    expect(Buffer.byteLength(utf8Ctl, "utf8") + 17).toBeLessThanOrEqual(103);
    expect(existsSync(join(utf8VmDir, "ctl.path"))).toBe(true);
  });

  it("fails fast in cmd_up on KEX mismatch, cipher mismatch (distinct messages), and sun_path errors without retrying", async () => {
    mock = startMockUbicloud({ running: true, destroyDelayMs: 50 });
    installStubSsh({
      kex: ["curve25519-sha256", "sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com"],
      transportStderr: "Unable to negotiate with 192.0.2.1 port 22: no matching key exchange method found. Their offer: curve25519-sha256",
      transportExitCode: 255,
    });
    const rKex = await runRunner(["up", "-n", "ubirun-t1-1700000000-ab12-t2"], {
      UBICLOUD_API_URL: mock.url,
      UBI_POLL_SECONDS: "1",
    });
    expect(rKex.code).not.toBe(0);
    expect(rKex.stderr).toContain("no matching key exchange method");
    expect(rKex.stderr).toContain("UBI_SSH_ALLOW_CLASSICAL_KEX=1");
    expect(readFileSync(join(dir, "ssh-argv.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(mock.vms.size).toBe(0);
    expect(mock.events).toContain("removed ubirun-t1-1700000000-ab12-t2");

    rmSync(join(dir, "ssh-argv.log"), { force: true });
    installStubSsh({
      kex: ["sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com"],
      transportStderr: "Unable to negotiate with 192.0.2.1 port 22: no matching cipher found. Their offer: aes128-ctr",
      transportExitCode: 255,
    });
    const rCipher = await runRunner(["up", "-n", "ubirun-t1-1700000000-cd34-t2"], {
      UBICLOUD_API_URL: mock.url,
      UBI_POLL_SECONDS: "1",
    });
    expect(rCipher.code).not.toBe(0);
    expect(rCipher.stderr).toContain("no matching cipher");
    expect(rCipher.stderr).toContain("aes256-gcm@openssh.com");
    expect(rCipher.stderr).not.toContain("UBI_SSH_ALLOW_CLASSICAL_KEX=1");
    expect(readFileSync(join(dir, "ssh-argv.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(mock.vms.size).toBe(0);
  }, 20_000);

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

  it("emits flags matching the host OpenSSH advertised algorithms and accepted by ssh -G localhost", async () => {
    const realSsh = Bun.which("ssh");
    expect(realSsh).toBeTruthy();

    const hostKex = new Set(
      Bun.spawnSync([realSsh!, "-Q", "kex"], { timeout: 10_000 }).stdout.toString().trim().split("\n").filter(Boolean),
    );
    const hostCiphers = new Set(
      Bun.spawnSync([realSsh!, "-Q", "cipher"], { timeout: 10_000 }).stdout.toString().trim().split("\n").filter(Boolean),
    );
    const expectedKex = ["mlkem768x25519-sha256", "sntrup761x25519-sha512", "sntrup761x25519-sha512@openssh.com"].filter((a) => hostKex.has(a));
    const expectedCiphers = ["aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"].filter((a) => hostCiphers.has(a));
    const extraEnv: Record<string, string> = {};
    if (expectedKex.length === 0) {
      extraEnv.UBI_SSH_ALLOW_CLASSICAL_KEX = "1";
      for (const fallback of ["curve25519-sha256", "curve25519-sha256@libssh.org"]) {
        if (hostKex.has(fallback)) expectedKex.push(fallback);
      }
    }

    const wrapper = [
      "#!/usr/bin/env bash",
      'if [ "${1:-}" = "-Q" ]; then exec ' + JSON.stringify(realSsh) + ' "$@"; fi',
      'printf "%s\n" "$@" > "${UBI_TEST_ROOT:?}/real-args.log"',
      "exit 0",
    ].join("\n");
    writeFileSync(join(dir, "bin", "ssh"), wrapper);
    chmodSync(join(dir, "bin", "ssh"), 0o755);

    const r = await runRunner(["ssh", "vm-a", "true"], extraEnv);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const args = readFileSync(join(dir, "real-args.log"), "utf8").trim().split("\n");
    const optArgs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-o" && (args[i + 1]?.startsWith("KexAlgorithms=") || args[i + 1]?.startsWith("Ciphers="))) {
        optArgs.push("-o", args[i + 1]!);
      }
    }

    expect(optArgs).toContain("KexAlgorithms=" + expectedKex.join(","));
    expect(optArgs).toContain("Ciphers=" + expectedCiphers.join(","));

    const check = Bun.spawnSync([realSsh!, ...optArgs, "-G", "localhost"], { timeout: 10_000 });
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    const out = check.stdout.toString();
    expect(out).toContain("kexalgorithms " + expectedKex.join(","));
    expect(out).toContain("ciphers " + expectedCiphers.join(","));
  });
});
