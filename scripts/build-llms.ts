#!/usr/bin/env bun
/**
 * build-llms — generate llms.txt + llms-full.txt from scripts/llms-config.ts.
 *
 * Run: `bun run build:llms` (or `bun run scripts/build-llms.ts`).
 *
 * Outputs:
 *   - llms.txt       — llmstxt.org-spec index (H1 / blockquote / H2 sections).
 *   - llms-full.txt  — concatenated full content of non-optional entries.
 *
 * Deterministic: no timestamps, sorted within categories by config order.
 * Warns (does not fail) if llms-full.txt exceeds FULL_SIZE_BUDGET.
 *
 * `--check` writes nothing and exits 1 when a committed file is stale; verify
 * shows that without stopping (scripts/lib/check-shown.ts).
 *
 * Fork override: set LLMS_REPO_BASE to regenerate with a different URL base.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FULL_SIZE_BUDGET,
  INLINE_TIPS,
  PROJECT,
  SECTIONS,
  type DocEntry,
  type DocSection,
} from "./llms-config";
import { shownLine } from "./lib/check-shown.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function urlFor(entry: DocEntry): string {
  return `${PROJECT.rawBaseUrl}/${entry.path}`;
}

export const INTERNAL_ARTIFACT_PREFIXES = [
  "internal/",
  "docs/eval/",
  "docs/designs/",
  "docs/research/",
  "docs/test-audit/",
  "docs/fix-wave-notes/",
  "docs/plans/",
  "docs/superpowers/",
  "docs/incidents/",
  "docs/issues/",
  "docs/proposals/",
  "docs/v0.38-smoke-test-report.md",
] as const;

export function isInternalArtifactPath(path: string): boolean {
  return INTERNAL_ARTIFACT_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(prefix),
  );
}

function isDirectoryPath(path: string): boolean {
  return path.endsWith("/");
}

function renderLlmsTxt(): string {
  const lines: string[] = [];
  lines.push(`# ${PROJECT.name}`);
  lines.push("");
  lines.push(`> ${PROJECT.summary}`);
  lines.push("");
  lines.push(`Repo: ${PROJECT.repoUrl}`);
  lines.push("");

  for (const section of SECTIONS) {
    lines.push(`## ${section.heading}`);
    lines.push("");
    for (const entry of section.entries) {
      lines.push(
        `- [${entry.title}](${urlFor(entry)}): ${entry.description}`,
      );
    }
    lines.push("");
  }

  lines.push("## Operational tips");
  lines.push("");
  for (const tip of INLINE_TIPS) {
    lines.push(`- ${tip}`);
  }
  lines.push("");

  return lines.join("\n");
}

function renderLlmsFullTxt(): { content: string; sizes: Array<{ path: string; bytes: number }> } {
  const lines: string[] = [];
  const sizes: Array<{ path: string; bytes: number }> = [];

  lines.push(`# ${PROJECT.name} — Full Context`);
  lines.push("");
  lines.push(`> ${PROJECT.summary}`);
  lines.push("");
  lines.push(
    `This file concatenates core GBrain documentation for single-fetch ingestion.`,
  );
  lines.push(
    `For the link-only index, see \`llms.txt\`. Source of truth: ${PROJECT.repoUrl}.`,
  );
  lines.push("");

  for (const section of SECTIONS) {
    if (section.optional) continue;
    lines.push(`# ${section.heading}`);
    lines.push("");
    for (const entry of section.entries) {
      if (entry.includeInFull === false) continue;
      if (isDirectoryPath(entry.path)) continue;
      if (isInternalArtifactPath(entry.path)) continue;

      const absPath = join(repoRoot, entry.path);
      if (!existsSync(absPath)) {
        // build-llms won't silently skip — surface the problem. Test case 1
        // catches this too, but fail fast for manual runs.
        throw new Error(
          `llms-config references missing file: ${entry.path}`,
        );
      }

      const body = readFileSync(absPath, "utf8");
      const bytes = Buffer.byteLength(body, "utf8");
      sizes.push({ path: entry.path, bytes });

      lines.push(`## ${entry.path}`);
      lines.push("");
      lines.push(`Source: ${urlFor(entry)}`);
      lines.push("");
      lines.push(body.trimEnd());
      lines.push("");
      lines.push("---");
      lines.push("");
    }
  }

  return { content: lines.join("\n"), sizes };
}

function validateConfig(): void {
  for (const section of SECTIONS) {
    for (const entry of section.entries) {
      if (isInternalArtifactPath(entry.path)) {
        throw new Error(
          `llms-config must not include internal artifact path: ${entry.path}`,
        );
      }
      const absPath = join(repoRoot, entry.path);
      if (!existsSync(absPath)) {
        throw new Error(
          `llms-config references missing path: ${entry.path}`,
        );
      }
      const st = statSync(absPath);
      if (isDirectoryPath(entry.path) && !st.isDirectory()) {
        throw new Error(
          `llms-config path ends with '/' but is a file: ${entry.path}`,
        );
      }
      if (!isDirectoryPath(entry.path) && !st.isFile()) {
        throw new Error(
          `llms-config path is a directory but missing trailing '/': ${entry.path}`,
        );
      }
    }
  }
}

export function buildLlmsFiles(): {
  llmsTxt: string;
  llmsFullTxt: string;
  sizes: Array<{ path: string; bytes: number }>;
} {
  validateConfig();
  const llmsTxt = renderLlmsTxt();
  const { content: llmsFullTxt, sizes } = renderLlmsFullTxt();
  return { llmsTxt, llmsFullTxt, sizes };
}

/** Internal pages linked from or inlined in the two public files, one line each. */
export function internalContent(llmsTxt: string, llmsFullTxt: string): string[] {
  const headings = llmsFullTxt.split(/[\n\r\u2028\u2029]/).flatMap((line) => {
    const mark = /^ {0,3}#{1,6}[ \t]+/.exec(line);
    return mark ? [line.slice(mark[0].length)] : [];
  });
  return INTERNAL_ARTIFACT_PREFIXES.flatMap((prefix) => [
    ...(llmsTxt.split(prefix).slice(0, -1).some((before, i) => !/[\w.-]$/.test(i ? prefix + before : before)) ? [`llms.txt links an internal page (${prefix})`] : []),
    ...(headings.some((heading) => heading.startsWith(prefix)) ? [`llms-full.txt inlines an internal page (${prefix})`] : []),
  ]);
}

function main(): void {
  const { llmsTxt, llmsFullTxt, sizes } = buildLlmsFiles();

  const llmsPath = join(repoRoot, "llms.txt");
  const llmsFullPath = join(repoRoot, "llms-full.txt");

  if (process.argv.includes("--check")) {
    const committed = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    const committedTxt = committed(llmsPath);
    const committedFull = committed(llmsFullPath);
    const internal = internalContent(committedTxt, committedFull);
    if (internal.length > 0) {
      for (const line of internal) console.error(`FAIL: ${line}`);
      console.error("Why:  these files are public; internal pages are never published through them.");
      console.error("Fix:  bun run build:llms, then commit both files.");
      process.exit(1);
    }
    if (committedTxt === llmsTxt && committedFull === llmsFullTxt) {
      console.log("llms.txt + llms-full.txt: up to date");
      return;
    }
    console.error("FAIL: llms.txt or llms-full.txt is stale or missing.");
    console.error("Fix:  bun run build:llms, then commit both files.");
    console.error(shownLine("bun run build:llms"));
    process.exit(1);
  }

  writeFileSync(llmsPath, llmsTxt);
  writeFileSync(llmsFullPath, llmsFullTxt);

  const fullBytes = Buffer.byteLength(llmsFullTxt, "utf8");
  console.log(`wrote ${llmsPath} (${Buffer.byteLength(llmsTxt, "utf8")} bytes)`);
  console.log(`wrote ${llmsFullPath} (${fullBytes} bytes)`);

  if (fullBytes > FULL_SIZE_BUDGET) {
    console.warn("");
    console.warn(
      `WARN: llms-full.txt (${fullBytes} bytes) exceeds FULL_SIZE_BUDGET (${FULL_SIZE_BUDGET} bytes).`,
    );
    console.warn(
      "Add `includeInFull: false` to the biggest entries in scripts/llms-config.ts:",
    );
    const sorted = [...sizes].sort((a, b) => b.bytes - a.bytes);
    for (const entry of sorted.slice(0, 5)) {
      console.warn(`  ${entry.bytes} bytes  ${entry.path}`);
    }
  }
}

const isMainModule = fileURLToPath(import.meta.url) === process.argv[1];
if (isMainModule) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
