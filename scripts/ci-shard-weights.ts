#!/usr/bin/env bun
/**
 * scripts/ci-shard-weights.ts — maintain rolling CI shard weights outside git.
 *
 * Reads timing outputs uploaded by CI shard jobs, folds them into a bounded
 * sliding-window history (<lane>.history.json, default 5 runs), writes the
 * per-file median weight map into the lane's weight JSON under
 * .context/shard-weights (or --out-dir), and prunes deleted/untracked files.
 *
 * Weights live in GitHub Actions cache + per-run frozen artifacts — never
 * committed to git. On a cold cache, every lane falls back cleanly to
 * deterministic uniform sharding until the next non-reused master run warms it.
 *
 * Usage:
 *   bun scripts/ci-shard-weights.ts update \
 *     --lane unit|serial|e2e|pg-arms|stress \
 *     --from-dir <dir> \
 *     [--out-dir <dir>] \
 *     [--window 5] \
 *     [--sha <commit>] \
 *     [--run-id <id>] \
 *     [--e2e-profile selected|full]
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { medianWeights, mineWeights, serializeWeights } from "./mine-shard-weights.ts";
import { defaultWeightsPath, loadWeights, type WeightLane } from "./sharding.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type CacheWeightLane = Exclude<WeightLane, "pg-arms-postgres-only">;
export const CACHE_WEIGHT_LANES: readonly CacheWeightLane[] = ["unit", "serial", "e2e", "pg-arms", "stress"];
export const DEFAULT_HISTORY_WINDOW = 5;

export interface HistorySample {
  runId: string;
  sha: string;
  recordedAt: string;
  weights: Record<string, number>;
}

export interface WeightHistory {
  lane: CacheWeightLane;
  unit: "seconds" | "milliseconds";
  window: number;
  samples: HistorySample[];
}

export interface UpdateResult {
  lane: CacheWeightLane;
  updated: boolean;
  measuredFiles: number;
  totalFiles: number;
  samplesKept: number;
  outPath: string;
  reason?: string;
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (cur: string) => {
    for (const entry of readdirSync(cur).sort()) {
      const full = join(cur, entry);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else if (st.isFile()) out.push(full);
    }
  };
  visit(dir);
  return out;
}

function readJsonSafe(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function addSample(target: Map<string, number[]>, file: string, value: number): void {
  if (!file || !Number.isFinite(value) || value <= 0) return;
  const list = target.get(file);
  if (list) list.push(value);
  else target.set(file, [value]);
}

function collapseMedians(samples: Map<string, number[]>, round: (n: number) => number): Map<string, number> {
  const out = new Map<string, number>();
  for (const [file, values] of samples) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const med = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    out.set(file, round(med));
  }
  return out;
}

/**
 * Collect per-file timing measurements from a downloaded artifact directory.
 * Returns an empty map if no complete timing artifacts are present (fail-soft).
 */
export function collectLaneTimings(
  lane: CacheWeightLane,
  fromDir: string,
  opts: { e2eProfile?: "selected" | "full" } = {},
): Map<string, number> {
  const files = walkFiles(fromDir);
  if (files.length === 0) return new Map();

  if (lane === "unit") {
    const logs = files.filter((f) => basename(f) === "unit.log" || f.endsWith(".log"));
    if (logs.length === 0) return new Map();
    const merged = new Map<string, number>();
    for (const logPath of logs) {
      const raw = readFileSync(logPath, "utf8");
      try {
        const mined = mineWeights(raw, "unit", { requireCapture: true });
        for (const [k, v] of mined) merged.set(k, v);
      } catch {
        // Incomplete or failed shard capture — skip so one bad shard does not poison others.
      }
    }
    return merged;
  }

  if (lane === "serial") {
    const out = new Map<string, number>();
    const dirsWithTimingsJson = new Set(
      files.filter((f) => basename(f) === "serial-timings.json" || basename(f).endsWith("-serial-timings.json")).map((f) => dirname(f)),
    );
    for (const f of files) {
      const name = basename(f);
      if (name === "serial-timings.json" || name.endsWith("-serial-timings.json")) {
        const parsed = readJsonSafe(f) as { complete?: boolean; files?: Array<{ file?: string; status?: string; durationMs?: number }> } | undefined;
        if (!parsed || parsed.complete !== true || !Array.isArray(parsed.files)) continue;
        for (const row of parsed.files) {
          if (typeof row.file === "string" && row.status === "pass" && typeof row.durationMs === "number" && Number.isFinite(row.durationMs) && row.durationMs > 0) {
            out.set(row.file, Math.max(0.01, Math.round((row.durationMs / 1000) * 100) / 100));
          }
        }
      } else if (name === "serial-durations.txt" && !dirsWithTimingsJson.has(dirname(f))) {
        for (const line of readFileSync(f, "utf8").split("\n")) {
          const m = /^(\d+(?:\.\d+)?)\s+((?:test|evals)\/\S+\.test\.ts)\s*$/.exec(line.trim());
          if (m) {
            const secs = Number(m[1]);
            if (Number.isFinite(secs) && secs > 0) out.set(m[2]!, Math.max(0.01, Math.round(secs * 100) / 100));
          }
        }
      }
    }
    return out;
  }

  if (lane === "e2e") {
    const samples = new Map<string, number[]>();
    for (const f of files) {
      const name = basename(f);
      if (name === "e2e-timings.json" || (name.startsWith("e2e-timings-") && name.endsWith(".json"))) {
        const parsed = readJsonSafe(f);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "number" && Number.isFinite(v) && v > 0) addSample(samples, k, v);
          }
        }
      } else if (name === "e2e.log" || f.endsWith(".log")) {
        const raw = readFileSync(f, "utf8");
        try {
          const mined = mineWeights(raw, "e2e", { e2eProfile: opts.e2eProfile ?? "selected", requireCapture: true });
          for (const [k, v] of mined) addSample(samples, k, v);
        } catch {
          // Empty or incomplete shard log — skip cleanly.
        }
      }
    }
    return collapseMedians(samples, (n) => Math.round(n));
  }

  if (lane === "pg-arms") {
    const samples = new Map<string, number[]>();
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const parsed = readJsonSafe(f);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (/^test\/[\w./-]+\.test\.ts$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0) {
            addSample(samples, k, v);
          }
        }
      }
    }
    return collapseMedians(samples, (n) => Math.round(n));
  }

  // lane === "stress": manifest JSONs written by scripts/stress/run.ts
  const samples = new Map<string, number[]>();
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const parsed = readJsonSafe(f) as { files?: Array<{ file?: string; iterations?: Array<{ exit?: number; timedOut?: boolean; durationMs?: number }> }> } | undefined;
    if (!parsed || !Array.isArray(parsed.files)) continue;
    for (const entry of parsed.files) {
      if (typeof entry.file !== "string" || !Array.isArray(entry.iterations)) continue;
      for (const iter of entry.iterations) {
        if (iter.timedOut === true) continue;
        if (typeof iter.exit === "number" && iter.exit !== 0) continue;
        if (typeof iter.durationMs === "number" && Number.isFinite(iter.durationMs) && iter.durationMs > 0) {
          addSample(samples, entry.file, iter.durationMs);
        }
      }
    }
  }
  return collapseMedians(samples, (n) => Math.round(n));
}

export function trackedRepoFiles(root: string): Set<string> | null {
  const r = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) return null;
  return new Set(r.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, content, "utf8");
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function updateLaneWeights(opts: {
  lane: CacheWeightLane;
  fromDir: string;
  outDir?: string;
  root?: string;
  window?: number;
  sha?: string;
  runId?: string;
  e2eProfile?: "selected" | "full";
  tracked?: Set<string> | null;
}): UpdateResult {
  const root = opts.root ?? REPO_ROOT;
  const windowSize = Math.max(1, opts.window ?? DEFAULT_HISTORY_WINDOW);
  const outPath = opts.outDir
    ? join(resolve(opts.outDir), basename(defaultWeightsPath(opts.lane, root)))
    : defaultWeightsPath(opts.lane, root);
  const historyPath = outPath.replace(/\.json$/, ".history.json");
  const metadataPath = outPath.replace(/\.json$/, ".metadata.json");
  const unit: "seconds" | "milliseconds" = opts.lane === "serial" ? "seconds" : "milliseconds";

  const measured = collectLaneTimings(opts.lane, opts.fromDir, { e2eProfile: opts.e2eProfile });
  if (measured.size === 0) {
    return {
      lane: opts.lane,
      updated: false,
      measuredFiles: 0,
      totalFiles: 0,
      samplesKept: 0,
      outPath,
      reason: `no complete ${opts.lane} timings found in ${opts.fromDir}`,
    };
  }

  const tracked = opts.tracked === undefined ? trackedRepoFiles(root) : opts.tracked;
  const keep = (file: string) => (tracked ? tracked.has(file) : true);

  const filteredMeasured = new Map([...measured].filter(([file]) => keep(file)));
  if (filteredMeasured.size === 0) {
    return {
      lane: opts.lane,
      updated: false,
      measuredFiles: 0,
      totalFiles: 0,
      samplesKept: 0,
      outPath,
      reason: `no tracked ${opts.lane} files matched in ${opts.fromDir}`,
    };
  }

  let priorWeights = new Map<string, number>();
  if (existsSync(outPath)) {
    try {
      priorWeights = new Map([...loadWeights(outPath)].filter(([file]) => keep(file)));
    } catch {
      priorWeights = new Map();
    }
  }

  const priorHistoryRaw = existsSync(historyPath) ? (readJsonSafe(historyPath) as Partial<WeightHistory> | undefined) : undefined;
  const priorSamples: HistorySample[] = Array.isArray(priorHistoryRaw?.samples)
    ? priorHistoryRaw.samples.filter(
        (s): s is HistorySample =>
          Boolean(s && typeof s.runId === "string" && typeof s.sha === "string" && s.weights && typeof s.weights === "object"),
      )
    : [];

  const runId = opts.runId || `local-${Date.now()}`;
  const sha = opts.sha || "unknown";
  const newSample: HistorySample = {
    runId,
    sha,
    recordedAt: new Date().toISOString(),
    weights: Object.fromEntries([...filteredMeasured].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const deduped = priorSamples.filter((s) => s.runId !== runId);
  const keptSamples = [...deduped, newSample].slice(-windowSize);

  const windowMedian = medianWeights(
    keptSamples.map(
      (s) =>
        new Map(
          Object.entries(s.weights).filter(([file, val]) => keep(file) && typeof val === "number" && Number.isFinite(val) && val > 0),
        ),
    ),
  );

  // Preserve prior weights for tracked files not measured in the current sliding window (e.g., partial selected E2E or stress runs).
  const merged = new Map<string, number>(priorWeights);
  for (const [file, value] of windowMedian) {
    merged.set(file, opts.lane === "serial" ? Math.max(0.01, Math.round(value * 100) / 100) : Math.round(value));
  }

  const history: WeightHistory = {
    lane: opts.lane,
    unit,
    window: windowSize,
    samples: keptSamples,
  };
  const metadata = {
    lane: opts.lane,
    unit,
    runId,
    sha,
    window: windowSize,
    samplesKept: keptSamples.length,
    measuredFiles: filteredMeasured.size,
    totalFiles: merged.size,
    updatedAt: newSample.recordedAt,
  };

  atomicWrite(outPath, serializeWeights(merged));
  atomicWrite(historyPath, `${JSON.stringify(history, null, 2)}\n`);
  atomicWrite(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);

  return {
    lane: opts.lane,
    updated: true,
    measuredFiles: filteredMeasured.size,
    totalFiles: merged.size,
    samplesKept: keptSamples.length,
    outPath,
  };
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (command !== "update") {
    console.error(
      "usage: bun scripts/ci-shard-weights.ts update --lane unit|serial|e2e|pg-arms|stress --from-dir <dir> [--out-dir <dir>] [--window 5] [--sha <sha>] [--run-id <id>] [--e2e-profile selected|full]",
    );
    return 2;
  }
  let lane: CacheWeightLane | undefined;
  let fromDir = "";
  let outDir: string | undefined;
  let windowSize = DEFAULT_HISTORY_WINDOW;
  let sha = process.env.GITHUB_SHA ?? "unknown";
  let runId = process.env.GITHUB_RUN_ID ?? "";
  let e2eProfile: "selected" | "full" = "selected";
  let githubOutputKey = "";

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const next = () => {
      const v = rest[++i];
      if (!v) throw new Error(`${arg} requires a value`);
      return v;
    };
    if (arg === "--lane") {
      const v = next();
      if (!(CACHE_WEIGHT_LANES as readonly string[]).includes(v)) throw new Error(`invalid lane: ${v}`);
      lane = v as CacheWeightLane;
    } else if (arg === "--from-dir") fromDir = next();
    else if (arg === "--out-dir") outDir = next();
    else if (arg === "--window") {
      windowSize = Number(next());
      if (!Number.isInteger(windowSize) || windowSize < 1 || windowSize > 20) throw new Error("--window must be an integer 1..20");
    } else if (arg === "--sha") sha = next();
    else if (arg === "--run-id") runId = next();
    else if (arg === "--e2e-profile") {
      const v = next();
      if (v !== "selected" && v !== "full") throw new Error(`invalid --e2e-profile: ${v}`);
      e2eProfile = v;
    } else if (arg === "--github-output-key") {
      githubOutputKey = next();
    } else {
      throw new Error(`unknown flag: ${arg}`);
    }
  }
  if (!lane || !fromDir) {
    console.error("error: --lane and --from-dir are required");
    return 2;
  }

  const result = updateLaneWeights({ lane, fromDir, outDir, window: windowSize, sha, runId, e2eProfile });
  if (githubOutputKey && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${githubOutputKey}=${result.updated ? "true" : "false"}\n`, "utf8");
  }
  if (!result.updated) {
    console.error(`[ci-shard-weights] ${lane}: skipped (${result.reason})`);
    return 0;
  }
  console.log(
    `[ci-shard-weights] ${lane}: updated ${result.outPath} (${result.measuredFiles} measured, ${result.totalFiles} total, ${result.samplesKept}-run median)`,
  );
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`ci-shard-weights: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
