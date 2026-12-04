// ubi-runner-ssh-crypto.test.ts — scripts/ubicloud/ubi-runner.sh PQ SSH KEX and
// 256-bit AEAD cipher pinning with OpenSSH client capability probing.
//
// Protects:
// - Modern OpenSSH (9.9+/10.x) pins mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com
//   and aes256-gcm@openssh.com,chacha20-poly1305@openssh.com.
// - OpenSSH 8.5-9.8 (Ubuntu 24.04 OpenSSH 9.6p1) omits unsupported mlkem768x25519-sha256
//   and pins sntrup761x25519-sha512@openssh.com + 256-bit AEAD ciphers.
// - Older OpenSSH (<8.5) omits KexAlgorithms while pinning supported 256-bit AEAD ciphers.
// - A failing ssh -Q probe fails closed before invoking transport SSH instead of downgrading.
// - Policy-scoped ControlPath prevents pinned sessions from attaching to unpinned or legacy
//   ControlMaster sockets on kept VMs.
// - UBI_SSH_ALLOW_CLASSICAL_KEX=1 appends curve25519-sha256 after PQ hybrids on a distinct socket.
// - Readiness loop surfaces KEX/cipher negotiation errors immediately instead of waiting 5 minutes.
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

  it("does not invoke transport SSH when the capability query fails (fail closed)", async () => {
    installStubSsh({ failQuery: true });
    const r = await runRunner(["ssh", "vm-a", "true"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("ssh -Q");
    expect(existsSync(join(dir, "ssh-argv.log"))).toBe(false);
  });

  it("selects distinct policy-scoped ControlPath sockets for pinned, classical-fallback, and unpinned sessions on the same VM", async () => {
    installStubSsh({
      kex: ["curve25519-sha256", "sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"],
    });
    const rPinned = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: rPinned.code, stderr: rPinned.stderr }).toEqual({ code: 0, stderr: "" });

    const rFallback = await runRunner(["ssh", "vm-a", "true"], { UBI_SSH_ALLOW_CLASSICAL_KEX: "1" });
    expect({ code: rFallback.code, stderr: rFallback.stderr }).toEqual({ code: 0, stderr: "" });

    installStubSsh({ kex: [], cipher: [] });
    const rUnpinned = await runRunner(["ssh", "vm-a", "true"]);
    expect({ code: rUnpinned.code, stderr: rUnpinned.stderr }).toEqual({ code: 0, stderr: "" });

    const lines = readFileSync(join(dir, "ssh-argv.log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    const [pinnedLine, fallbackLine, unpinnedLine] = lines;

    expect(fallbackLine).toContain("-o KexAlgorithms=sntrup761x25519-sha512@openssh.com,curve25519-sha256");

    const pinnedCtl = extractControlPath(pinnedLine!);
    const fallbackCtl = extractControlPath(fallbackLine!);
    const unpinnedCtl = extractControlPath(unpinnedLine!);
    const legacyCtl = join(dir, "state", "vm-a", "ctl");

    expect(pinnedCtl).not.toBe(legacyCtl);
    expect(fallbackCtl).not.toBe(legacyCtl);
    expect(unpinnedCtl).toBe(join(dir, "state", "vm-a", "ctl-unpinned"));
    expect(pinnedCtl).not.toBe(unpinnedCtl);
    expect(pinnedCtl).not.toBe(fallbackCtl);
    expect(fallbackCtl).not.toBe(unpinnedCtl);
  });

  it("fails fast in cmd_up when a legacy image rejects PQ KEX instead of timing out for 5 minutes", async () => {
    mock = startMockUbicloud({ running: true, destroyDelayMs: 50 });
    installStubSsh({
      kex: ["curve25519-sha256", "sntrup761x25519-sha512@openssh.com"],
      cipher: ["aes256-gcm@openssh.com"],
      transportStderr: "Unable to negotiate with 192.0.2.1 port 22: no matching key exchange method found. Their offer: curve25519-sha256",
      transportExitCode: 255,
    });
    const r = await runRunner(["up", "-n", "ubirun-t1-1700000000-ab12-t2"], {
      UBICLOUD_API_URL: mock.url,
      UBI_POLL_SECONDS: "1",
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("no matching key exchange method");
    expect(r.stderr).toContain("UBI_SSH_ALLOW_CLASSICAL_KEX=1");
    const attempts = readFileSync(join(dir, "ssh-argv.log"), "utf8").trim().split("\n");
    expect(attempts).toHaveLength(1);
    expect(mock.vms.size).toBe(0);
    expect(mock.events).toContain("removed ubirun-t1-1700000000-ab12-t2");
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
    const expectedKex = ["mlkem768x25519-sha256", "sntrup761x25519-sha512@openssh.com"].filter((a) => hostKex.has(a));
    const expectedCiphers = ["aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"].filter((a) => hostCiphers.has(a));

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

    if (expectedKex.length > 0) {
      expect(optArgs).toContain("KexAlgorithms=" + expectedKex.join(","));
    } else {
      expect(optArgs.some((a) => a.startsWith("KexAlgorithms="))).toBe(false);
    }
    if (expectedCiphers.length > 0) {
      expect(optArgs).toContain("Ciphers=" + expectedCiphers.join(","));
    } else {
      expect(optArgs.some((a) => a.startsWith("Ciphers="))).toBe(false);
    }

    const check = Bun.spawnSync([realSsh!, ...optArgs, "-G", "localhost"], { timeout: 10_000 });
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    const out = check.stdout.toString();
    if (expectedKex.length > 0) {
      expect(out).toContain("kexalgorithms " + expectedKex.join(","));
    }
    if (expectedCiphers.length > 0) {
      expect(out).toContain("ciphers " + expectedCiphers.join(","));
    }
  });
});
