#!/usr/bin/env bun
/**
 * scripts/ci-doc-deletion-guard.ts — CI guard behind .github/workflows/doc-deletion-guard.yml.
 *
 * Fails a pull request that deletes a large share of CHANGELOG.md or any
 * tracked markdown doc (root *.md and docs/ markdown files) unless the PR carries the
 * explicit `allow-large-doc-deletion` label.
 *
 * Uses `git diff --numstat -z -M` so pure renames (`git mv`, e.g. moving files
 * from docs/ to internal/docs/) are recognized cleanly while real deletions and
 * truncations are caught. Imports only node:* built-ins so the workflow runs
 * with zero package installs.
 *
 * Usage:
 *   bun scripts/ci-doc-deletion-guard.ts [--base <ref>] [--head <ref>] [--label <name>]... [--json]
 *
 * Environment:
 *   PR_LABELS         JSON array (toJSON(github.event.pull_request.labels.*.name))
 *                     or comma/newline-separated label names. Falls back to
 *                     GITHUB_EVENT_PATH when unset.
 *   PR_BASE_SHA       PR base commit SHA (fallback when HEAD is not the PR merge commit).
 *   PR_HEAD_SHA       PR head commit SHA (used to detect GitHub's synthetic merge commit).
 *   PR_BASE_REF       PR base branch name (fallback when PR_BASE_SHA is unset).
 *   GITHUB_EVENT_PATH GitHub Actions event JSON path (optional label/SHA fallback).
 *   GITHUB_STEP_SUMMARY Markdown summary file path written in GitHub Actions.
 *
 * Exit codes:
 *   0  no guarded threshold exceeded, or waived via `allow-large-doc-deletion`
 *   1  guarded threshold exceeded without waiver, or git diff could not be computed
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

export const WAIVER_LABEL = 'allow-large-doc-deletion';

export type DocCategory = 'changelog' | 'root-doc' | 'docs';

export interface Thresholds {
  /** Raw deleted lines in CHANGELOG.md that fail regardless of file size. */
  changelogMinDeletedLines: number;
  /** Deleted share (0..1) of CHANGELOG.md that fails once changelogShareMinLines are deleted. */
  changelogMaxDeletedShare: number;
  /** Minimum raw deleted lines before the CHANGELOG.md share threshold applies. */
  changelogShareMinLines: number;
  /** Minimum net deleted lines in a single root *.md or docs/ markdown file before per-file share applies. */
  docMinNetDeletedLines: number;
  /** Minimum net share deleted (0..1) in a single root *.md or docs/ markdown file to fail. */
  docMaxNetDeletedShare: number;
  /** Minimum aggregate net deleted lines across heavily shrunk (>= totalDocsMaxNetDeletedShare) docs in a PR. */
  totalDocsMinNetDeletedLines: number;
  /** Per-file net deletion share (0..1) that includes a doc in the heavily shrunk aggregate pool. */
  totalDocsMaxNetDeletedShare: number;
  /** Unconditional aggregate net deleted lines across all shrunk non-changelog docs (prevents giant-doc truncation blind spots). */
  totalDocsAbsoluteNetDeletedLines: number;
}

export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = {
  changelogMinDeletedLines: 100,
  changelogMaxDeletedShare: 0.25,
  changelogShareMinLines: 20,
  docMinNetDeletedLines: 100,
  docMaxNetDeletedShare: 0.5,
  totalDocsMinNetDeletedLines: 500,
  totalDocsMaxNetDeletedShare: 0.3,
  totalDocsAbsoluteNetDeletedLines: 1000,
};

export interface NumstatEntry {
  added: number;
  deleted: number;
  binary: boolean;
  oldPath: string;
  newPath: string;
  renamed: boolean;
}

export interface GuardedFileStat {
  category: DocCategory;
  oldPath: string;
  newPath: string;
  renamed: boolean;
  oldLines: number;
  added: number;
  deleted: number;
  netDeleted: number;
  deletedShare: number;
  netDeletedShare: number;
  binaryReplacement: boolean;
}

export interface Violation {
  kind: 'changelog-moved' | 'changelog-deletion' | 'doc-deletion' | 'total-doc-deletion';
  path: string;
  newPath?: string;
  oldLines: number;
  added: number;
  deleted: number;
  netDeleted: number;
  share: number;
  reason: string;
}

export interface EvaluationResult {
  passed: boolean;
  waived: boolean;
  waiverLabel: string;
  labels: string[];
  files: GuardedFileStat[];
  violations: Violation[];
  totalShrunkDocsOldLines: number;
  totalShrunkDocsNetDeleted: number;
  totalShrunkDocsShare: number;
}

export interface DiffRange {
  base: string;
  head: string;
  source: 'pr-merge-commit' | 'explicit' | 'merge-base';
}

interface EventPayload {
  pull_request?: {
    labels?: Array<{ name?: string }>;
    base?: { sha?: string; ref?: string };
    head?: { sha?: string };
  };
}

export function classifyGuardedPath(rawPath: string): DocCategory | null {
  const path = rawPath.replace(/^\.\//, '');
  if (path.toUpperCase() === 'CHANGELOG.MD') return 'changelog';
  if (/^[^/]+\.md$/i.test(path)) return 'root-doc';
  if (/^docs\/[\s\S]*\.md$/i.test(path)) return 'docs';
  return null;
}

export function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

export function parseNumstatZ(raw: string): NumstatEntry[] {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const entries: NumstatEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const record = tokens[i++];
    if (!record) continue;
    const t1 = record.indexOf('\t');
    const t2 = t1 === -1 ? -1 : record.indexOf('\t', t1 + 1);
    if (t1 === -1 || t2 === -1) {
      throw new Error(`Malformed git diff --numstat -z record: ${JSON.stringify(record)}`);
    }
    const addStr = record.slice(0, t1);
    const delStr = record.slice(t1 + 1, t2);
    const pathPart = record.slice(t2 + 1);
    const binary = addStr === '-' || delStr === '-';
    const added = binary ? 0 : Number.parseInt(addStr, 10);
    const deleted = binary ? 0 : Number.parseInt(delStr, 10);
    if (!binary && (Number.isNaN(added) || Number.isNaN(deleted))) {
      throw new Error(`Invalid line counts in git diff --numstat -z record: ${JSON.stringify(record)}`);
    }
    if (pathPart === '') {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!oldPath || !newPath) {
        throw new Error(`Truncated rename record in git diff --numstat -z after ${JSON.stringify(record)}`);
      }
      entries.push({ added, deleted, binary, oldPath, newPath, renamed: true });
    } else {
      entries.push({ added, deleted, binary, oldPath: pathPart, newPath: pathPart, renamed: false });
    }
  }
  return entries;
}

function readEventPayload(env: Record<string, string | undefined>): EventPayload | null {
  const eventPath = env.GITHUB_EVENT_PATH?.trim();
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    return JSON.parse(readFileSync(eventPath, 'utf8')) as EventPayload;
  } catch {
    return null;
  }
}

export function parseLabels(
  env: Record<string, string | undefined>,
  cliLabels: string[] = [],
  eventPayload?: EventPayload | null,
): string[] {
  const out: string[] = [];
  const raw = env.PR_LABELS;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === 'string' && item.trim()) out.push(item.trim());
              else if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
                const name = ((item as { name: string }).name).trim();
                if (name) out.push(name);
              }
            }
          }
        } catch {
          for (const part of trimmed.split(/[,\n]/)) {
            if (part.trim()) out.push(part.trim());
          }
        }
      } else {
        for (const part of trimmed.split(/[,\n]/)) {
          if (part.trim()) out.push(part.trim());
        }
      }
    }
  } else {
    const payload = eventPayload === undefined ? readEventPayload(env) : eventPayload;
    for (const label of payload?.pull_request?.labels ?? []) {
      if (label?.name?.trim()) out.push(label.name.trim());
    }
  }
  for (const label of cliLabels) {
    if (label.trim()) out.push(label.trim());
  }
  return [...new Set(out)];
}

export function hasWaiverLabel(labels: readonly string[]): boolean {
  return labels.some((label) => label.toLowerCase() === WAIVER_LABEL);
}

function formatPct(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

export function evaluateStats(
  files: readonly GuardedFileStat[],
  labels: readonly string[],
  thresholds: Readonly<Thresholds> = DEFAULT_THRESHOLDS,
): EvaluationResult {
  const violations: Violation[] = [];
  const flaggedDocPaths = new Set<string>();

  for (const file of files) {
    if (file.category === 'changelog') {
      if (file.renamed && file.newPath.toUpperCase() !== 'CHANGELOG.MD') {
        violations.push({
          kind: 'changelog-moved',
          path: file.oldPath,
          newPath: file.newPath,
          oldLines: file.oldLines,
          added: file.added,
          deleted: file.deleted,
          netDeleted: file.netDeleted,
          share: 1,
          reason: `${file.oldPath} was moved to ${file.newPath} (${file.oldLines} lines)`,
        });
        continue;
      }
      const hitsAbs = file.deleted >= thresholds.changelogMinDeletedLines;
      const hitsShare =
        file.deleted >= thresholds.changelogShareMinLines &&
        file.oldLines > 0 &&
        file.deletedShare >= thresholds.changelogMaxDeletedShare;
      if (hitsAbs || hitsShare) {
        const limitPct = Math.round(thresholds.changelogMaxDeletedShare * 100);
        const binaryNote = file.binaryReplacement ? ' (replaced with binary content)' : '';
        violations.push({
          kind: 'changelog-deletion',
          path: file.oldPath,
          oldLines: file.oldLines,
          added: file.added,
          deleted: file.deleted,
          netDeleted: file.netDeleted,
          share: file.deletedShare,
          reason: `deleted ${file.deleted} of ${file.oldLines} lines (${formatPct(file.deletedShare)})${binaryNote}; threshold: >=${thresholds.changelogMinDeletedLines} lines or >=${limitPct}% (>=${thresholds.changelogShareMinLines} lines)`,
        });
      }
      continue;
    }

    if (
      file.netDeleted >= thresholds.docMinNetDeletedLines &&
      file.netDeletedShare >= thresholds.docMaxNetDeletedShare
    ) {
      flaggedDocPaths.add(file.oldPath);
      const limitPct = Math.round(thresholds.docMaxNetDeletedShare * 100);
      const binaryNote = file.binaryReplacement ? ' (replaced with binary content)' : '';
      violations.push({
        kind: 'doc-deletion',
        path: file.oldPath,
        newPath: file.renamed ? file.newPath : undefined,
        oldLines: file.oldLines,
        added: file.added,
        deleted: file.deleted,
        netDeleted: file.netDeleted,
        share: file.netDeletedShare,
        reason: `net deleted ${file.netDeleted} of ${file.oldLines} lines (${formatPct(file.netDeletedShare)})${binaryNote}; threshold: >=${thresholds.docMinNetDeletedLines} net lines and >=${limitPct}%`,
      });
    }
  }

  const shrunkDocs = files.filter((file) => file.category !== 'changelog' && file.netDeleted > 0);
  const totalShrunkDocsOldLines = shrunkDocs.reduce((sum, file) => sum + file.oldLines, 0);
  const totalShrunkDocsNetDeleted = shrunkDocs.reduce((sum, file) => sum + file.netDeleted, 0);
  const totalShrunkDocsShare =
    totalShrunkDocsOldLines > 0 ? totalShrunkDocsNetDeleted / totalShrunkDocsOldLines : 0;

  // Evaluate the share-gated aggregate over docs whose own share meets the floor so removing
  // 1 line from a huge doc can never dilute the denominator, plus an unconditional total cap.
  const heavilyShrunk = shrunkDocs.filter(
    (file) => file.netDeletedShare >= thresholds.totalDocsMaxNetDeletedShare,
  );
  const heavilyOldLines = heavilyShrunk.reduce((sum, file) => sum + file.oldLines, 0);
  const heavilyNetDeleted = heavilyShrunk.reduce((sum, file) => sum + file.netDeleted, 0);
  const heavilyShare = heavilyOldLines > 0 ? heavilyNetDeleted / heavilyOldLines : 0;

  const hitsHeavySharePool = heavilyNetDeleted >= thresholds.totalDocsMinNetDeletedLines;
  const hitsAbsoluteCap = totalShrunkDocsNetDeleted >= thresholds.totalDocsAbsoluteNetDeletedLines;
  const heavySingleAlreadyFlagged =
    hitsHeavySharePool &&
    heavilyShrunk.length === 1 &&
    flaggedDocPaths.has(heavilyShrunk[0]!.oldPath);
  const useHeavyPool = hitsHeavySharePool && !heavySingleAlreadyFlagged;

  if (useHeavyPool || hitsAbsoluteCap) {
    const pool = useHeavyPool ? heavilyShrunk : shrunkDocs;
    const poolOldLines = useHeavyPool ? heavilyOldLines : totalShrunkDocsOldLines;
    const poolNetDeleted = useHeavyPool ? heavilyNetDeleted : totalShrunkDocsNetDeleted;
    const poolShare = useHeavyPool ? heavilyShare : totalShrunkDocsShare;
    const alreadySingleFlagged = pool.length === 1 && flaggedDocPaths.has(pool[0]!.oldPath);

    if (!alreadySingleFlagged) {
      const limitPct = Math.round(thresholds.totalDocsMaxNetDeletedShare * 100);
      const totalAdded = pool.reduce((sum, file) => sum + file.added, 0);
      const totalDeleted = pool.reduce((sum, file) => sum + file.deleted, 0);
      const pathsPreview = pool
        .slice(0, 5)
        .map((file) => file.oldPath)
        .join(', ');
      const more = pool.length > 5 ? `, +${pool.length - 5} more` : '';
      const ruleDetail = useHeavyPool
        ? `>=${thresholds.totalDocsMinNetDeletedLines} net lines across docs losing >=${limitPct}% each`
        : `>=${thresholds.totalDocsAbsoluteNetDeletedLines} total net doc lines deleted`;
      violations.push({
        kind: 'total-doc-deletion',
        path: `PR doc total [${pool.length} docs: ${pathsPreview}${more}]`,
        oldLines: poolOldLines,
        added: totalAdded,
        deleted: totalDeleted,
        netDeleted: poolNetDeleted,
        share: poolShare,
        reason: `aggregate net deleted ${poolNetDeleted} of ${poolOldLines} lines (${formatPct(poolShare)}) across ${pool.length} doc(s); threshold: ${ruleDetail}`,
      });
    }
  }

  const waived = violations.length > 0 && hasWaiverLabel(labels);
  return {
    passed: violations.length === 0 || waived,
    waived,
    waiverLabel: WAIVER_LABEL,
    labels: [...labels],
    files: [...files],
    violations,
    totalShrunkDocsOldLines,
    totalShrunkDocsNetDeleted,
    totalShrunkDocsShare,
  };
}

function gitRun(cwd: string, args: string[], maxBuffer = 64 * 1024 * 1024): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer });
  const err = (r.stderr ?? '').trim() || r.error?.message || '';
  return { ok: r.status === 0, out: r.stdout ?? '', err };
}

function isSafeGitRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith('-') && !/[\0\r\n\s]/.test(ref);
}

function resolveRefSha(cwd: string, ref: string): string | null {
  if (!isSafeGitRef(ref)) return null;
  const r = gitRun(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  return r.ok ? r.out.trim() : null;
}

export function resolveDiffRange(
  cwd: string,
  env: Record<string, string | undefined>,
  explicit: { base?: string; head?: string } = {},
  eventPayload?: EventPayload | null,
): { ok: true; range: DiffRange } | { ok: false; error: string } {
  if (explicit.base || explicit.head) {
    const baseInput = explicit.base ?? 'origin/master';
    const headInput = explicit.head ?? 'HEAD';
    const baseSha = resolveRefSha(cwd, baseInput);
    const headSha = resolveRefSha(cwd, headInput);
    if (!baseSha) return { ok: false, error: `Cannot resolve base ref "${baseInput}".` };
    if (!headSha) return { ok: false, error: `Cannot resolve head ref "${headInput}".` };
    const mb = gitRun(cwd, ['merge-base', baseSha, headSha]);
    if (mb.ok && mb.out.trim()) {
      return { ok: true, range: { base: mb.out.trim(), head: headSha, source: 'explicit' } };
    }
    return { ok: true, range: { base: baseSha, head: headSha, source: 'explicit' } };
  }

  const payload = eventPayload === undefined ? readEventPayload(env) : eventPayload;
  const prHeadSha = env.PR_HEAD_SHA?.trim() || payload?.pull_request?.head?.sha?.trim();
  const prBaseSha = env.PR_BASE_SHA?.trim() || payload?.pull_request?.base?.sha?.trim();
  const prBaseRef = env.PR_BASE_REF?.trim() || payload?.pull_request?.base?.ref?.trim();

  // On GitHub Actions pull_request events, actions/checkout with fetch-depth: 2
  // checks out refs/pull/<N>/merge: a synthetic 2-parent merge commit whose
  // HEAD^1 is the base branch tip and HEAD^2 is the PR head commit.
  const headSha = resolveRefSha(cwd, 'HEAD');
  if (!headSha) return { ok: false, error: 'Cannot resolve HEAD commit.' };

  if (prHeadSha) {
    if (!isSafeGitRef(prHeadSha)) {
      return { ok: false, error: `Invalid PR head ref "${prHeadSha}".` };
    }
    const expectedHeadSha = resolveRefSha(cwd, prHeadSha) ?? prHeadSha.toLowerCase();
    const p1 = resolveRefSha(cwd, 'HEAD^1');
    const p2 = resolveRefSha(cwd, 'HEAD^2');
    if (p1 && p2 && headSha !== expectedHeadSha && p2 === expectedHeadSha) {
      return { ok: true, range: { base: p1, head: headSha, source: 'pr-merge-commit' } };
    }
    if (headSha !== expectedHeadSha) {
      return {
        ok: false,
        error: `Checked-out HEAD (${headSha.slice(0, 12)}) does not match PR head SHA (${expectedHeadSha.slice(0, 12)}) or its merge commit.`,
      };
    }
  }

  const baseCandidate = prBaseSha || (prBaseRef ? `origin/${prBaseRef}` : 'origin/master');
  const remoteRef = prBaseSha || prBaseRef || 'master';
  if (!isSafeGitRef(remoteRef)) {
    return { ok: false, error: `Invalid base ref "${remoteRef}".` };
  }
  let baseSha = resolveRefSha(cwd, baseCandidate);
  if (!baseSha) {
    const fetched = gitRun(cwd, ['fetch', '--no-tags', '--depth=1', '--', 'origin', remoteRef]);
    if (!fetched.ok) {
      return {
        ok: false,
        error: `Failed to fetch base ref "${remoteRef}" from origin: ${fetched.err || 'git fetch failed'}.`,
      };
    }
    baseSha = prBaseSha
      ? resolveRefSha(cwd, prBaseSha)
      : (resolveRefSha(cwd, baseCandidate) ?? resolveRefSha(cwd, 'FETCH_HEAD'));
  }
  if (!baseSha) {
    return {
      ok: false,
      error: `Cannot resolve base ref "${baseCandidate}". Fetch the base branch or pass --base <ref> --head <ref>.`,
    };
  }

  let mb = gitRun(cwd, ['merge-base', baseSha, headSha]);
  if (!mb.ok) {
    const isShallow = gitRun(cwd, ['rev-parse', '--is-shallow-repository']);
    if (isShallow.ok && isShallow.out.trim() === 'true') {
      for (let attempt = 0; attempt < 5 && !mb.ok; attempt++) {
        const deepen = gitRun(cwd, ['fetch', '--no-tags', '--deepen=100', '--', 'origin', remoteRef, headSha]);
        if (!deepen.ok) {
          const fallback = gitRun(cwd, ['fetch', '--no-tags', '--deepen=100', 'origin']);
          if (!fallback.ok) break;
        }
        mb = gitRun(cwd, ['merge-base', baseSha, headSha]);
      }
      if (!mb.ok) {
        gitRun(cwd, ['fetch', '--no-tags', '--unshallow', 'origin']);
        mb = gitRun(cwd, ['merge-base', baseSha, headSha]);
      }
    }
  }
  if (mb.ok && mb.out.trim()) {
    return { ok: true, range: { base: mb.out.trim(), head: headSha, source: 'merge-base' } };
  }
  return {
    ok: false,
    error: `Cannot compute merge-base between ${baseSha.slice(0, 12)} and ${headSha.slice(0, 12)} (shallow history may be incomplete).`,
  };
}

export function collectGuardedStats(cwd: string, range: DiffRange): GuardedFileStat[] {
  const diff = gitRun(
    cwd,
    ['-c', 'diff.relative=false', '-c', 'diff.renameLimit=5000', 'diff', '--numstat', '-z', '-M', range.base, range.head],
    128 * 1024 * 1024,
  );
  if (!diff.ok) {
    throw new Error(`git diff --numstat -z -M failed: ${diff.err || 'unknown error'}`);
  }

  const entries = parseNumstatZ(diff.out);
  const stats: GuardedFileStat[] = [];

  for (const entry of entries) {
    const category = classifyGuardedPath(entry.oldPath);
    if (!category) continue;

    const needsOldContent =
      entry.deleted > 0 ||
      entry.binary ||
      (category === 'changelog' && entry.renamed && entry.newPath.toUpperCase() !== 'CHANGELOG.MD');

    let oldLines = 0;
    let binaryReplacement = false;
    let deleted = entry.deleted;
    let added = entry.added;

    if (needsOldContent) {
      const show = gitRun(cwd, ['show', `${range.base}:${entry.oldPath}`], 256 * 1024 * 1024);
      if (show.ok) {
        const wasText = !show.out.includes('\0');
        oldLines = !entry.binary || wasText ? lineCount(show.out) : 0;
        if (entry.binary && wasText && oldLines > 0) {
          binaryReplacement = true;
          deleted = oldLines;
          added = 0;
        }
      } else {
        const existedAtBase =
          entry.deleted > 0 ||
          entry.renamed ||
          (() => {
            const tree = gitRun(cwd, ['ls-tree', '--full-tree', '--name-only', range.base, '--', entry.oldPath]);
            return !tree.ok || tree.out.trim().length > 0;
          })();
        if (existedAtBase) {
          throw new Error(
            `Cannot read base blob ${range.base.slice(0, 12)}:${entry.oldPath} (${show.err || 'git show failed'})`,
          );
        }
      }
    }

    const rawNetDeleted = Math.max(0, deleted - added);
    const netDeleted = oldLines > 0 ? Math.min(rawNetDeleted, oldLines) : rawNetDeleted;
    const deletedShare = oldLines > 0 ? Math.min(deleted, oldLines) / oldLines : 0;
    const netDeletedShare = oldLines > 0 ? netDeleted / oldLines : 0;

    stats.push({
      category,
      oldPath: entry.oldPath,
      newPath: entry.newPath,
      renamed: entry.renamed,
      oldLines,
      added,
      deleted,
      netDeleted,
      deletedShare,
      netDeletedShare,
      binaryReplacement,
    });
  }

  return stats;
}

function formatSummaryMarkdown(result: EvaluationResult, range: DiffRange): string {
  const status = result.violations.length === 0 ? 'pass' : result.waived ? `waived (${WAIVER_LABEL})` : 'fail';
  const bt = '`';
  const lines: string[] = [
    `### Doc deletion guard: ${status}`,
    '',
    `Range: ${bt}${range.base.slice(0, 12)}..${range.head.slice(0, 12)}${bt} (${range.source}) · Guarded docs touched: ${result.files.length}`,
  ];
  if (result.violations.length > 0) {
    lines.push(
      '',
      '| File | Before | Added | Deleted | Net deleted | Share | Rule |',
      '|---|---:|---:|---:|---:|---:|---|',
    );
    for (const v of result.violations) {
      const displayPath = (v.newPath ? `${v.path} -> ${v.newPath}` : v.path)
        .replace(/[\r\n]+/g, ' ')
        .replaceAll('`', "'")
        .replaceAll('|', '\\|');
      lines.push(
        `| ${bt}${displayPath}${bt} | ${v.oldLines} | +${v.added} | -${v.deleted} | -${v.netDeleted} | ${formatPct(v.share)} | ${v.kind} |`,
      );
    }
    if (!result.waived) {
      lines.push(
        '',
        `Restore the deleted lines or apply the ${bt}${WAIVER_LABEL}${bt} label if this deletion is intentional.`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export interface MainOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  argv?: string[];
  thresholds?: Readonly<Thresholds>;
  log?: (line: string) => void;
  writeSummary?: (md: string) => void;
}

export function parseCliArgs(argv: readonly string[]): {
  base?: string;
  head?: string;
  labels: string[];
  json: boolean;
} {
  let base: string | undefined;
  let head: string | undefined;
  const labels: string[] = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--base' && i + 1 < argv.length) {
      base = argv[++i];
    } else if (arg === '--head' && i + 1 < argv.length) {
      head = argv[++i];
    } else if (arg === '--label' && i + 1 < argv.length) {
      labels.push(argv[++i]!);
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return { base, head, labels, json };
}

export function main(opts: MainOptions = {}): number {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const argv = opts.argv ?? process.argv.slice(2);
  const thresholds = opts.thresholds ?? DEFAULT_THRESHOLDS;
  const log = opts.log ?? ((line: string) => console.log(line));
  const writeSummary =
    opts.writeSummary ??
    ((md: string) => {
      const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
      if (summaryPath) appendFileSync(summaryPath, md, 'utf8');
    });

  const escapeWorkflowCommand = (value: string): string =>
    value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

  const failWith = (msg: string, jsonMode: boolean): number => {
    if (jsonMode) log(JSON.stringify({ passed: false, error: msg }, null, 2));
    else log(`::error title=Doc deletion guard::${escapeWorkflowCommand(msg)}`);
    return 1;
  };

  let cli: ReturnType<typeof parseCliArgs>;
  try {
    cli = parseCliArgs(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failWith(msg, argv.includes('--json'));
  }

  const eventPayload = readEventPayload(env);
  const resolved = resolveDiffRange(cwd, env, { base: cli.base, head: cli.head }, eventPayload);
  if (!resolved.ok) return failWith(resolved.error, cli.json);

  let stats: GuardedFileStat[];
  try {
    stats = collectGuardedStats(cwd, resolved.range);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failWith(msg, cli.json);
  }

  const labels = parseLabels(env, cli.labels, eventPayload);
  const result = evaluateStats(stats, labels, thresholds);
  writeSummary(formatSummaryMarkdown(result, resolved.range));

  if (cli.json) {
    log(JSON.stringify({ range: resolved.range, ...result }, null, 2));
    return result.passed ? 0 : 1;
  }

  const rangeLabel = `${resolved.range.base.slice(0, 12)}..${resolved.range.head.slice(0, 12)} [${resolved.range.source}]`;
  if (result.violations.length === 0) {
    log(`doc-deletion-guard: ok (${result.files.length} guarded doc(s) touched, 0 violations; range ${rangeLabel})`);
    return 0;
  }

  if (result.waived) {
    const summaryList = result.violations.map((v) => `${v.path} (${v.reason})`).join('; ');
    log(
      `::notice title=Doc deletion guard waived::${escapeWorkflowCommand(`Label "${WAIVER_LABEL}" waived ${result.violations.length} violation(s): ${summaryList}`)}`,
    );
    log(`doc-deletion-guard: WAIVED by label "${WAIVER_LABEL}" (${result.violations.length} violation(s); range ${rangeLabel})`);
    for (const v of result.violations) {
      log(`  - ${v.path}: ${v.reason}`);
    }
    return 0;
  }

  const offending = result.violations.map((v) => v.path).join(', ');
  log(
    `::error title=Doc deletion guard::${escapeWorkflowCommand(`Large CHANGELOG.md or doc deletion blocked (${offending}). Add label "${WAIVER_LABEL}" if intentional, or restore the deleted lines.`)}`,
  );
  log(`FAIL: doc-deletion-guard blocked ${result.violations.length} large deletion(s) (range ${rangeLabel}):`);
  for (const v of result.violations) {
    log(`  - ${v.path}: ${v.reason}`);
  }
  log('Why:  accidental truncation or bulk deletion of CHANGELOG.md or markdown docs destroys release history and documentation.');
  log(`Fix:  restore the deleted lines (e.g. git show origin/master:CHANGELOG.md > CHANGELOG.md), OR if this deletion is intentional, apply the PR label "${WAIVER_LABEL}" (gh pr edit <PR> --add-label ${WAIVER_LABEL}).`);
  return 1;
}

if (import.meta.main) process.exit(main());
