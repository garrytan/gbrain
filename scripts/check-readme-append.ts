#!/usr/bin/env bun
/**
 * check:readme-append — feature PRs must not append lines to README.md.
 *
 *   bun scripts/check-readme-append.ts
 *
 * Compares the working tree's README.md against the merge base with the base ref
 * ($GBRAIN_README_BASE_REF, default origin/master; a shallow clone is deepened
 * only when README.md differs from the base ref). Refuses any net line increase
 * (headLines > baseLines) unless the PR carries an explicit opt-in:
 *   a branch-added or branch-modified changelog.d/<slug>.md fragment carrying
 *   `<!-- readme-edit: <reason> -->` (works consistently locally, on pull_request,
 *   and on workflow_dispatch / full-ci runs).
 *
 * In-place fixes and trims (net line change <= 0) pass with no override.
 * When the base ref or merge base is unavailable, fails under CI=true and skips
 * locally with GBRAIN_CHECK_SKIPPED.
 * Exit: 0 ok or skipped, 1 refused.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMergeBase } from './lib/git-merge-base.ts';
import { shownLine } from './lib/check-shown.ts';

export const README_FILE = 'README.md';
export const CHANGELOG_FRAGMENT_DIR = 'changelog.d';
export const README_EDIT_MARKER = /<!--\s*readme-edit:(?:(?!-->).)*[\p{L}\p{N}](?:(?!-->).)*-->/u;

export function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

export function main(
  opts: { cwd?: string; env?: Record<string, string | undefined>; log?: (line: string) => void } = {},
): number {
  const root = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.log(line));

  const readmePath = join(root, README_FILE);
  if (!existsSync(readmePath)) {
    log(`FAIL: ${README_FILE} is missing.`);
    log(`Fix:  restore ${README_FILE} from the base branch, then rerun bun run check:readme-append.`);
    return 1;
  }

  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
  };

  const ref = env.GBRAIN_README_BASE_REF || 'origin/master';
  if (!git('rev-parse', '--verify', '-q', `${ref}^{commit}`).ok) {
    if (env.CI === 'true') {
      log(`FAIL: check-readme-append: base ref ${ref} is not available.`);
      log('Fix:  fetch it in the workflow (git fetch --no-tags --depth=1 origin +refs/heads/master:refs/remotes/origin/master)');
      return 1;
    }
    log(`skip: check-readme-append: ${ref} is not available`);
    log(`GBRAIN_CHECK_SKIPPED: base ref ${ref} unavailable`);
    return 0;
  }

  const headReadme = readFileSync(readmePath, 'utf8');

  // Fast path: when working tree README.md matches the base ref tip byte-for-byte,
  // no merge-base computation or shallow-clone deepening is needed.
  const refReadme = git('show', `${ref}:${README_FILE}`);
  if (refReadme.ok && refReadme.out === headReadme) {
    log(`check-readme-append: ok (${README_FILE} matches ${ref})`);
    return 0;
  }

  const timeoutSeconds = Number(env.GBRAIN_README_FETCH_TIMEOUT_S) || 30;
  const mb = resolveMergeBase({ root, ref, timeoutSeconds });
  if (!mb.ok) {
    if (env.CI === 'true') {
      const why = mb.deepened === 'timeout'
        ? `because the fetch that deepens the clone timed out after ${mb.timeoutSeconds} s`
        : 'even after deepening the clone';
      log(`FAIL: check-readme-append: no merge base between HEAD and ${ref}, ${why}.`);
      if (mb.fetchError) log(`git: ${mb.fetchError}`);
      log('Fix:  fetch more history in the workflow (actions/checkout fetch-depth: 0)');
      return 1;
    }
    log(`skip: check-readme-append: no merge base between HEAD and ${ref}`);
    log(`GBRAIN_CHECK_SKIPPED: no merge base between HEAD and ${ref}`);
    return 0;
  }

  const base = mb.base;
  const baseReadme = git('show', `${base}:${README_FILE}`);
  if (!baseReadme.ok) {
    if (env.CI === 'true') {
      log(`FAIL: check-readme-append: cannot read ${base.slice(0, 12)}:${README_FILE}.`);
      return 1;
    }
    log(`GBRAIN_CHECK_SKIPPED: ${README_FILE} absent at merge base ${base.slice(0, 12)}`);
    return 0;
  }

  if (headReadme === baseReadme.out) {
    log(`check-readme-append: ok (${README_FILE} unchanged since merge base)`);
    return 0;
  }

  const baseLines = lineCount(baseReadme.out);
  const headLines = lineCount(headReadme);
  const delta = headLines - baseLines;

  if (delta <= 0) {
    log(`check-readme-append: ok (${README_FILE} ${baseLines} -> ${headLines} lines, net ${delta})`);
    return 0;
  }

  // Opt-in: a branch-added or branch-modified changelog.d fragment with a non-empty readme-edit marker.
  const fragmentDir = join(root, CHANGELOG_FRAGMENT_DIR);
  if (existsSync(fragmentDir)) {
    const fragments = readdirSync(fragmentDir)
      .filter((f) => f.endsWith('.md') && f !== README_FILE)
      .sort();
    for (const file of fragments) {
      const content = readFileSync(join(fragmentDir, file), 'utf8');
      if (!README_EDIT_MARKER.test(content)) continue;
      const fragRelPath = `${CHANGELOG_FRAGMENT_DIR}/${file}`;
      const baseTree = git('ls-tree', '--name-only', base, '--', fragRelPath);
      if (!baseTree.ok) {
        log(`FAIL: check-readme-append: cannot inspect ${base.slice(0, 12)}:${fragRelPath}.`);
        if (baseTree.err) log(`git: ${baseTree.err}`);
        return 1;
      }
      if (baseTree.out.trim().length > 0) {
        const baseFrag = git('show', `${base}:${fragRelPath}`);
        if (!baseFrag.ok) {
          if (env.CI === 'true') {
            log(`FAIL: check-readme-append: cannot read ${base.slice(0, 12)}:${fragRelPath}.`);
            if (baseFrag.err) log(`git: ${baseFrag.err}`);
            return 1;
          }
          continue;
        }
        if (README_EDIT_MARKER.test(baseFrag.out)) continue;
      }
      log(`check-readme-append: ok (${README_FILE} +${delta} line(s), ${baseLines} -> ${headLines}, allowed by ${fragRelPath})`);
      return 0;
    }
  }

  log(`FAIL: ${README_FILE} grew by +${delta} line(s) (${baseLines} -> ${headLines} vs merge base with ${ref}).`);
  log('Why:  feature PRs must not append lines to README.md; keep feature documentation in docs/ and release notes in changelog.d/.');
  log(`Fix:  remove the added lines from ${README_FILE} (or trim existing lines so net line growth is <= 0). For an intentional README edit, add \`<!-- readme-edit: <reason> -->\` to your ${CHANGELOG_FRAGMENT_DIR}/<slug>.md fragment, then rerun bun run check:readme-append.`);
  log(`See:  ${CHANGELOG_FRAGMENT_DIR}/README.md`);
  log(shownLine('move the added README.md lines to docs/, then bun run check:readme-append'));
  return 1;
}

if (import.meta.main) process.exit(main());
