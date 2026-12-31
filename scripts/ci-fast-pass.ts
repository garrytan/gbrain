#!/usr/bin/env bun
/**
 * scripts/ci-fast-pass.ts — what the fast pass runs before the full suite
 * (docs/ci-event-parity.md#fast-pass-first).
 *
 * A full-profile manual Test run starts with a fast pass: every unit file
 * whose mined weight is under FAST_PASS_CUTOFF_MS runs first, and the
 * expensive lanes (`test`, serial, slow, BrainBench, admin-browser, the
 * PostgreSQL arms) wait for it to succeed. The files come from the same frozen
 * shard weights the unit shards partition with (scripts/sharding.ts, the
 * `shard-weights` artifact): a file the weights do not name is not fast, and
 * missing weights or an empty selection run nothing and let the full suite
 * start.
 *
 *   bun scripts/ci-fast-pass.ts --select [--cutoff-ms 2000] [--summary <file>]
 *     reads the unit lane's file list from stdin (one path per line) and prints
 *     the fast files, one per line. Exit 0 and no output when there is nothing
 *     it can call fast.
 *
 * scripts/test-shard.sh --fast-pass calls this to replace its file list, so the
 * fast pass reuses the unit shard runner, its environment and its partition.
 */
import { appendFileSync } from "node:fs";
import { defaultWeightsPath, loadWeights, type WeightMap } from "./sharding.ts";

/**
 * A file is fast when its mined weight is under this. Two seconds is the cutoff
 * the design note's replay measured: in 58 failed full runs, the unit files
 * under 2 s would have turned 54 of them red using about 2% of all test time.
 */
export const FAST_PASS_CUTOFF_MS = 2000;

/** Fast-pass shards: 16 jobs of one shard each (scripts/sharding.ts partitions them the same way). */
export const FAST_PASS_SHARDS = 16;

export interface FastSelection {
  /** The fast files, in the order the unit lane listed them. */
  files: string[];
  /** Unit files the weights name, and those they do not (never fast). */
  weighted: number;
  unweighted: number;
  /** Weighted unit files at or over the cutoff. */
  slow: number;
  /** No weight at all: nothing can be called fast. */
  weightsMissing: boolean;
  /** Predicted milliseconds of every fast file together. */
  totalMs: number;
}

/** The fast files of `all`: those the weights name with a weight under `cutoffMs`. */
export function selectFastFiles(
  all: readonly string[],
  weights: WeightMap,
  cutoffMs: number = FAST_PASS_CUTOFF_MS,
): FastSelection {
  const files: string[] = [];
  let unweighted = 0;
  let slow = 0;
  let totalMs = 0;
  for (const file of all) {
    const weight = weights.get(file);
    if (weight === undefined) {
      unweighted++;
      continue;
    }
    if (weight < cutoffMs) {
      files.push(file);
      totalMs += weight;
    } else {
      slow++;
    }
  }
  return {
    files,
    weighted: all.length - unweighted,
    unweighted,
    slow,
    weightsMissing: weights.size === 0,
    totalMs,
  };
}

function note(summary: string | undefined, lines: string[]): void {
  if (!summary) return;
  try {
    appendFileSync(summary, `${lines.join("\n")}\n`);
  } catch {
    /* the step summary is advisory: a run that cannot write it still selects files */
  }
}

async function readStdinLines(): Promise<string[]> {
  if (process.stdin.isTTY) return [];
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8").split("\n").map(line => line.trim()).filter(Boolean);
}

function flag(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  const cutoff = flag(argv, "--cutoff-ms");
  const cutoffMs = cutoff === undefined ? FAST_PASS_CUTOFF_MS : Number(cutoff);
  const summary = flag(argv, "--summary");
  if (!argv.includes("--select") || !Number.isFinite(cutoffMs) || cutoffMs <= 0) {
    console.error("usage: bun scripts/ci-fast-pass.ts --select [--cutoff-ms 2000] [--summary <file>]  (reads the unit file list from stdin)");
    return 2;
  }
  const weightsPath = defaultWeightsPath("unit");
  const weights = loadWeights(weightsPath);
  const all = await readStdinLines();
  const selection = selectFastFiles(all, weights, cutoffMs);
  if (selection.weightsMissing) {
    console.error(`fast pass: no shard weights at ${weightsPath} (missing or empty), so no unit file can be called fast; nothing runs and the full suite proceeds`);
    note(summary, [
      "### Fast pass: no files",
      "",
      `The frozen shard weights (${weightsPath}) are missing or empty, so no unit file can be called fast. The fast pass ran nothing; the full suite starts now and runs every file.`,
      "",
    ]);
    return 0;
  }
  if (!selection.files.length) {
    console.error(`fast pass: no unit file has a weight under ${cutoffMs} ms; nothing runs and the full suite proceeds`);
    note(summary, [
      "### Fast pass: no files",
      "",
      `No unit file has a mined weight under ${cutoffMs} ms, so the fast pass ran nothing; the full suite starts now and runs every file.`,
      "",
    ]);
    return 0;
  }
  console.error(
    `fast pass: ${selection.files.length} fast unit files (${selection.weighted} weighted, ${selection.unweighted} unweighted and not fast, ${selection.slow} at or over ${cutoffMs} ms; predicted ${(selection.totalMs / 1000).toFixed(1)}s over ${FAST_PASS_SHARDS} shards)`,
  );
  note(summary, [
    "### Fast pass",
    "",
    `${selection.files.length} of ${all.length} unit files have a mined weight under ${cutoffMs} ms (${(selection.totalMs / 1000).toFixed(1)}s of file time). They run now, ${FAST_PASS_SHARDS} shards at once, before the full suite starts. Every one of them runs again in the unit shards, which still run every file.`,
    "",
  ]);
  for (const file of selection.files) console.log(file);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(`fast-pass: ${(error as Error).message}`);
    process.exitCode = 2;
  });
}
