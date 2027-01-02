// ubicloud-reap-expired.test.ts — scripts/ubicloud/reap-expired.ts, the
// operator-side leak guard for ci:ubicloud VMs.
//
// Protects: only VMs whose name carries a TTL, in gstack's grammar
// (ubirun-<owner>-<epoch>-<suffix>-t<H>, from any owner or tool) or the older
// ubirun-<owner>-<epoch>-x<expiry>-<suffix>, and whose expiry plus the grace
// has passed are ever selected; legacy untagged names, owner-tagged names without
// an expiry and names ubi-runner did not make are never selected, whoever
// owns them. Dry run is the default and destroys nothing; --apply destroys
// through ubi-runner.sh down; more expired VMs than --max refuse the whole run;
// an owner on the keep list with a future `until` is left alone, and a missing or
// unreadable keep list destroys nothing (exit 4).
// Fails when: a selection rule loosens, the dry run sends a destroy, the plan
// or owner notice stops naming owner, age, expiry and action, or the gate's
// name helper makes a name the reaper cannot read back.
// Network: none. The end-to-end cases use the in-process mock Ubicloud API.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expiringVmName, ownerNotices, parseVmName, planReap, renderPlan } from "../../scripts/ubicloud/reap-expired.ts";
import { startMockUbicloud, type MockUbicloud } from "../helpers/mock-ubicloud-api.ts";

const SCRIPT = resolve(import.meta.dir, "..", "..", "scripts/ubicloud/reap-expired.ts");
const NOW = 1_792_000_000;
const H = 3600;
const LOC = "eu-central-h1";

const expired = `ubirun-gbra135-${NOW - 5 * H}-x${NOW - 3 * H}-ci01a1b2`;
const inGrace = `ubirun-gbra130-${NOW - 3 * H}-x${NOW - 5 * 60}-ci02c3d4`;
const live = `ubirun-gbra130-${NOW - 600}-x${NOW + 2 * H}-9f8e7d6c`;
const noExpiry = `ubirun-gbra9-${NOW - 50 * H}-aaaaaaaa`;
const legacy = `ubirun-${NOW - 300 * H}-e9af21ce`;
const backwards = `ubirun-gbra7-${NOW - 2 * H}-x${NOW - 3 * H}-bbbbbbbb`;
const FIXTURE = [expired, inGrace, live, noExpiry, legacy, backwards, "prod-db", `ubirun-x${NOW - 9 * H}-x${NOW - 8 * H}`].map((name) => ({ location: LOC, name }));

describe("parseVmName", () => {
  it("reads the expiring format, owner-tagged names without expiry, legacy names and foreign names", () => {
    expect(parseVmName(expired)).toEqual({ kind: "expiring", owner: "gbra135", createdAt: NOW - 5 * H, expiresAt: NOW - 3 * H });
    expect(parseVmName(noExpiry)).toEqual({ kind: "no-expiry", owner: "gbra9", createdAt: NOW - 50 * H });
    expect(parseVmName(legacy)).toEqual({ kind: "legacy", createdAt: NOW - 300 * H });
    expect(parseVmName("prod-db")).toEqual({ kind: "foreign" });
    expect(parseVmName(`ubirun-x${NOW - 9 * H}-x${NOW - 8 * H}`)).toEqual({ kind: "foreign" });
    expect(parseVmName(`${expired}-extra!`)).toEqual({ kind: "foreign" });
  });

  it("reads gstack's -t<H> grammar as expiring H hours after creation, for any owner or suffix", () => {
    expect(parseVmName(`ubirun-gbra135-${NOW}-ci01a1b2-t2`)).toEqual({ kind: "expiring", owner: "gbra135", createdAt: NOW, expiresAt: NOW + 2 * H });
    expect(parseVmName(`ubirun-trut4-${NOW}-e54c3f57-t4`)).toEqual({ kind: "expiring", owner: "trut4", createdAt: NOW, expiresAt: NOW + 4 * H });
    expect(parseVmName(`ubirun-gsta30-${NOW}-a-b-c-t999`)).toEqual({ kind: "expiring", owner: "gsta30", createdAt: NOW, expiresAt: NOW + 999 * H });
    expect(parseVmName(`ubirun-gbra1-${NOW}-aaaa-t1000`)).toEqual({ kind: "foreign" });
  });

  // #8050 item 4: every name gstack's vm_rows reads as a TTL, this reaper reads the same way.
  it("matches gstack's reap on hand-built TTL names: -t0, -t000, -t02, no suffix and untagged; a backwards -x expiry still skips", () => {
    const names = [`ubirun-gbra1-${NOW - 2 * H}-aaaa-t0`, `ubirun-gbra1-${NOW - 2 * H}-bbbb-t000`, `ubirun-gbra1-${NOW - 3 * H}-cccc-t02`, `ubirun-gbra1-${NOW - 6 * H}-t5`, `ubirun-${NOW - 3 * H}-dddd-t2`];
    expect(names.map(parseVmName)).toEqual([
      { kind: "expiring", owner: "gbra1", createdAt: NOW - 2 * H, expiresAt: NOW - 2 * H },
      { kind: "expiring", owner: "gbra1", createdAt: NOW - 2 * H, expiresAt: NOW - 2 * H },
      { kind: "expiring", owner: "gbra1", createdAt: NOW - 3 * H, expiresAt: NOW - H },
      { kind: "expiring", owner: "gbra1", createdAt: NOW - 6 * H, expiresAt: NOW - H },
      { kind: "expiring", owner: "(untagged)", createdAt: NOW - 3 * H, expiresAt: NOW - H },
    ]);
    const plan = planReap([...names, backwards].map((name) => ({ location: LOC, name })), { now: NOW, graceSeconds: 15 * 60 });
    expect(plan.map((row) => row.action)).toEqual(["destroy", "destroy", "destroy", "destroy", "destroy", "skip"]);
    expect(plan.at(-1)!.reason).toBe("expiry before creation");
  });

  it("the gate's name helper writes -t<H> names of at most 63 characters that read back with their expiry", () => {
    const name = expiringVmName({ owner: "abcdefghijkl", createdAt: NOW, ttlHours: 2, suffix: "ci10ffff" });
    expect(name).toBe(`ubirun-abcdefghijkl-${NOW}-ci10ffff-t2`);
    expect(name.length).toBeLessThanOrEqual(63);
    expect(parseVmName(name)).toEqual({ kind: "expiring", owner: "abcdefghijkl", createdAt: NOW, expiresAt: NOW + 2 * H });
    expect(expiringVmName({ owner: "abcdefghijkl", createdAt: NOW, ttlHours: 999, suffix: "a".repeat(24) }).length).toBeLessThanOrEqual(63);
    expect(() => expiringVmName({ owner: "t1", createdAt: NOW, ttlHours: 0, suffix: "ci01abcd" })).toThrow();
    expect(() => expiringVmName({ owner: "t1", createdAt: NOW, ttlHours: 1000, suffix: "ci01abcd" })).toThrow();
    expect(() => expiringVmName({ owner: "t1", createdAt: NOW, ttlHours: 2, suffix: "ci-01" })).toThrow();
    expect(() => expiringVmName({ owner: "t1", createdAt: NOW, ttlHours: 1.5, suffix: "ci01abcd" })).toThrow();
    expect(() => expiringVmName({ owner: "T-1", createdAt: NOW, ttlHours: 1, suffix: "ci01abcd" })).toThrow();
  });
});

describe("planReap", () => {
  it("selects only expiring names past expiry plus grace, and never legacy, untagged-expiry or foreign names", () => {
    const plan = planReap(FIXTURE, { now: NOW, graceSeconds: 15 * 60 });
    const action = Object.fromEntries(plan.map((row) => [row.name, row.action]));
    expect(action).toEqual({
      [expired]: "destroy",
      [inGrace]: "keep",
      [live]: "keep",
      [noExpiry]: "skip",
      [legacy]: "skip",
      [backwards]: "skip",
      "prod-db": "skip",
      [`ubirun-x${NOW - 9 * H}-x${NOW - 8 * H}`]: "skip",
    });
    expect(plan.find((row) => row.name === backwards)?.reason).toContain("expiry before creation");
    expect(plan.filter((row) => row.action === "destroy").map((row) => row.name)).toEqual([expired]);
    expect(planReap(FIXTURE, { now: NOW, graceSeconds: 0 }).filter((row) => row.action === "destroy").map((row) => row.name).sort()).toEqual([expired, inGrace].sort());
  });

  it("the plan names owner, age, expiry and action per VM; the notice groups expired VMs by owner with the thread code", () => {
    const plan = planReap(FIXTURE, { now: NOW, graceSeconds: 15 * 60 });
    const text = renderPlan(plan, { now: NOW, apply: false, graceSeconds: 15 * 60 });
    expect(text).toContain("dry run");
    expect(text).toMatch(new RegExp(`gbra135\\s+would destroy\\s+5h00m\\s+expired 3h00m ago\\s+${LOC}/${expired}`));
    expect(text).toMatch(new RegExp(`gbra130\\s+keep\\s+0h10m\\s+expires in 2h00m\\s+${LOC}/${live}`));
    expect(text).toMatch(new RegExp(`gbra9\\s+skip: no expiry\\s+50h00m\\s+-\\s+${LOC}/${noExpiry}`));
    expect(text).toMatch(new RegExp(`\\(untagged\\)\\s+skip: legacy name\\s+300h00m`));
    expect(text).toContain("2 VM(s) not named by ubi-runner: skipped");
    expect(text).not.toContain("prod-db");
    const notice = ownerNotices(plan, { now: NOW, apply: false });
    expect(notice).toContain("owner gbra135 (thread GBRA-135): 1 expired VM(s)");
    expect(notice).toContain(`${LOC}/${expired} expired 3h00m ago`);
    expect(notice).toContain("Dry run: nothing was destroyed");
    expect(notice).not.toContain("gbra130");
    expect(ownerNotices(planReap([{ location: LOC, name: live }], { now: NOW, graceSeconds: 0 }), { now: NOW, apply: false })).toContain("no expired VMs");
  });
});

describe("planReap over both grammars", () => {
  const ttlExpired = `ubirun-trut4-${NOW - 5 * H}-e54c3f57-t4`;
  const ttlGate = `ubirun-gbra135-${NOW - 3 * H}-ci01a1b2-t2`;
  const ttlLive = `ubirun-gsta30-${NOW - 6 * H}-154fa95a-t14`;
  const ttlLong = `ubirun-gbra240-${NOW - 50 * H}-0654ca-t999`;
  const ttlZero = `ubirun-gbra1-${NOW - H}-aaaaaaaa-t0`;
  const rows = [ttlExpired, ttlGate, ttlLive, ttlLong, ttlZero, expired, live, noExpiry].map((name) => ({ location: LOC, name }));

  it("destroys expired -t<H> names of every owner (a -t0 one too, as gstack does) and expired -x<expiry> names, and keeps live and TTL-less ones", () => {
    const action = Object.fromEntries(planReap(rows, { now: NOW, graceSeconds: 15 * 60 }).map((row) => [row.name, row.action]));
    expect(action).toEqual({
      [ttlExpired]: "destroy",
      [ttlGate]: "destroy",
      [ttlLive]: "keep",
      [ttlLong]: "keep",
      [ttlZero]: "destroy",
      [expired]: "destroy",
      [live]: "keep",
      [noExpiry]: "skip",
    });
  });

  it("--apply destroys the expired -t<H> and -x<expiry> VMs through ubi-runner.sh down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reap-expired-ttl-"));
    const mock = startMockUbicloud({ seed: rows });
    try {
      const keepList = join(dir, "keep.md");
      writeFileSync(keepList, "## Entries\n");
      const proc = Bun.spawn(["bun", SCRIPT, "--apply", "--now", String(NOW), "--keep-list", keepList], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, UBICLOUD_API_TOKEN: "test-token", UBICLOUD_API_URL: mock.url, UBI_RUNNER_STATE: join(dir, "state"), UBI_POLL_SECONDS: "0.2" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(mock.events.filter((e) => e.startsWith("destroy ")).sort()).toEqual([ttlExpired, ttlGate, ttlZero, expired].map((n) => `destroy ${n}`).sort());
      expect([...mock.vms.keys()].sort()).toEqual([ttlLive, ttlLong, live, noExpiry].sort());
    } finally {
      mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reap-expired CLI against the mock Ubicloud API", () => {
  let mock: MockUbicloud | null = null;
  let dir = "";
  afterEach(() => {
    mock?.stop();
    mock = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  const iso = (epoch: number) => `${new Date(epoch * 1000).toISOString().slice(0, 16)}Z`;
  const entry = (owner: string, until: string) => `- owner=${owner} | thread=GBRA-1 | until=${until} | added=2026-10-01 | reason=long measurement | with a pipe`;
  const keepFile = (...entries: string[]) => `# Keep list\n\n- owner=<tag> | thread=<code> | until=<YYYY-MM-DDTHH:MMZ> | added=<YYYY-MM-DD> | reason=<text>\n\n## Entries\n${entries.join("\n")}\n`;

  async function cli(args: string[], keep: string | null = keepFile()) {
    dir ||= mkdtempSync(join(tmpdir(), "reap-expired-"));
    const keepList = join(dir, "keep.md");
    rmSync(keepList, { force: true });
    if (keep !== null) writeFileSync(keepList, keep);
    const proc = Bun.spawn(["bun", SCRIPT, ...args, "--now", String(NOW), "--keep-list", keepList], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, UBICLOUD_API_TOKEN: "test-token", UBICLOUD_API_URL: mock!.url, UBI_RUNNER_STATE: join(dir, "state"), UBI_POLL_SECONDS: "0.2" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  }

  it("dry run by default: prints the plan and notice and sends no destroy", async () => {
    mock = startMockUbicloud({ seed: FIXTURE });
    const r = await cli([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`would destroy`);
    expect(r.stdout).toContain("=== owner notices ===");
    expect(mock.events.filter((e) => e.startsWith("destroy "))).toEqual([]);
    expect(mock.vms.size).toBe(FIXTURE.length);
  });

  it("--apply destroys only the expired VM through ubi-runner.sh down", async () => {
    mock = startMockUbicloud({ seed: FIXTURE });
    const r = await cli(["--apply"]);
    expect({ code: r.code, stderr: r.stderr.includes("FAILED") }).toEqual({ code: 0, stderr: false });
    expect(mock.events).toEqual([`destroy ${expired}`, `removed ${expired}`]);
    expect(r.stdout).toMatch(new RegExp(`gbra135\\s+destroyed\\s+5h00m`));
    expect(r.stdout).toContain("Destroyed by the operator reaper");
    expect([...mock.vms.keys()].sort()).toEqual(FIXTURE.map((v) => v.name).filter((n) => n !== expired).sort());
  });

  it("more expired VMs than --max refuses the whole run with exit 3 and destroys nothing", async () => {
    mock = startMockUbicloud({ seed: FIXTURE });
    const r = await cli(["--apply", "--grace-minutes", "0", "--max", "1"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("2 expired VMs exceed --max 1");
    expect(mock.events.filter((e) => e.startsWith("destroy "))).toEqual([]);
  });

  it("leaves the VMs of an owner with a future `until` on the keep list alone, in the dry run and with --apply", async () => {
    mock = startMockUbicloud({ seed: FIXTURE });
    const keep = keepFile(entry("gbra135", iso(NOW - H)), entry("gbra135", iso(NOW + H)));
    for (const args of [[], ["--apply", "--max", "0"]]) {
      const r = await cli(args, keep);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`gbra135\\s+kept until ${iso(NOW + H)}\\s+5h00m\\s+expired 3h00m ago\\s+${LOC}/${expired}`));
      expect(r.stdout).toContain("1 kept by the keep list");
      expect(r.stdout).toContain("no expired VMs");
    }
    expect(mock.events).toEqual([]);
  });

  it("an `until` in the past, and an entry for another owner, keep nothing", async () => {
    mock = startMockUbicloud({ seed: FIXTURE });
    const r = await cli(["--apply"], keepFile(entry("gbra135", iso(NOW)), entry("gbra13", iso(NOW + H))));
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("kept until");
    expect(mock.events).toEqual([`destroy ${expired}`, `removed ${expired}`]);
  });

  it.each([
    ["a missing file", null],
    ["a file without an Entries section", "# Keep list\n"],
    ["an entry with an unreadable time", keepFile(entry("gbra135", "tomorrow"))],
    ["an entry with a date that does not exist", keepFile(entry("gbra135", "2026-02-30T00:00Z"))],
    ["an entry whose owner is a thread code", keepFile(entry("GBRA-135", iso(NOW + H)))],
    ["a line that is not an entry", keepFile("owner=gbra135 until further notice")],
  ])("%s destroys nothing, says so on stderr and exits 4, dry run too", async (_label, keep) => {
    mock = startMockUbicloud({ seed: FIXTURE });
    for (const args of [[], ["--apply"]]) {
      const r = await cli(args, keep);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain("keep list");
      expect(r.stderr).toContain("nothing was destroyed");
      expect(r.stdout).toMatch(new RegExp(`gbra135\\s+held: keep list unreadable\\s+.*${LOC}/${expired}`));
      expect(r.stdout).not.toContain("would destroy ");
      expect(r.stdout).toContain("1 held");
    }
    expect(mock.events).toEqual([]);
  });
});
