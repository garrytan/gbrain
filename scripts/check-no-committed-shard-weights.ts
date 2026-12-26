#!/usr/bin/env bun
/**
 * CI guard: forbid committing generated CI shard-weight JSON files to git.
 *
 * Shard weights live in GitHub Actions cache + per-run frozen artifacts
 * (.context/shard-weights locally, gitignored) and fall back deterministically
 * on a cold cache. Committing weight JSON into scripts/ caused recurring bot
 * churn in git history and merge conflicts across branches.
 *
 * Seam: GBRAIN_GUARD_ROOT overrides the scanned root (for guard-self-test.sh).
 */
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shownLine } from "./lib/check-shown.ts";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const FORBIDDEN_WEIGHT_FILE_RE =
  /^scripts\/(?:.*[-/])?(?:weights|iteration-weights)(?:\.(?:metadata|history))?\.json$|^scripts\/postgres-arm-weights(?:-postgres-only)?(?:\.(?:metadata|history))?\.json$/;

export function findCommittedShardWeights(root: string): string[] {
  const scriptsDir = join(root, "scripts");
  if (!existsSync(scriptsDir)) return [];
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = relative(root, full).replace(/\\/g, "/");
        if (FORBIDDEN_WEIGHT_FILE_RE.test(rel)) hits.push(rel);
      }
    }
  };
  walk(scriptsDir);
  return hits;
}

if (import.meta.main) {
  const root = process.env.GBRAIN_GUARD_ROOT ? resolve(process.env.GBRAIN_GUARD_ROOT) : DEFAULT_ROOT;
  const hits = findCommittedShardWeights(root);
  if (hits.length > 0) {
    console.error("FAIL: generated CI shard-weight JSON files must not be committed under scripts/:");
    for (const hit of hits) console.error(`  - ${hit}`);
    console.error("  Why: shard weights belong in CI cache / .context/shard-weights (gitignored), not git history.");
    console.error("  Fix: delete these files from git; CI refreshes weights automatically on green master runs.");
    console.error("  Docs: docs/TESTING.md#keeping-ci-partitions-balanced");
    console.error(shownLine("git rm --cached <each file above>, then bun run check:no-committed-shard-weights"));
    process.exit(1);
  }
  console.log("ok: no committed shard-weight JSON files under scripts/");
}
