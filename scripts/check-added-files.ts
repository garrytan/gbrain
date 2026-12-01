#!/usr/bin/env bun
/**
 * Refuse a change that adds large files to git (docs/receipt-archives.md).
 *
 * Every byte committed here stays in every clone forever, and CI and every agent machine download it. Compressed
 * receipts already make up most of the repository, and one results pull request added 174 MiB. So CI refuses a change
 * that adds a file over 5 MiB, or more than 25 MiB of new file content in all, unless each large file is listed by
 * path and blob id in scripts/added-file-allowlist.json. A file moved or copied from a blob the base already has adds
 * nothing and is not counted; a file rewritten in place counts with its new size, because git stores the new blob
 * whole. A file a branch commit adds counts even when a later commit removes it, because a branch that lands as a
 * merge commit keeps that blob in history. Put a large receipt archive in a GitHub Release with
 * eval/runner/receipt-artifacts.ts instead.
 *
 *   bun scripts/check-added-files.ts [--base <rev>] [--head <rev>]     defaults: HEAD^1 and HEAD
 *
 * In CI a pull request checks out GitHub's merge of the branch into main, so HEAD^1 is main's tip and HEAD^1..HEAD is
 * the pull request's own commits; a push to main passes --base <the previous main tip>, so every pushed commit counts.
 * The job clones every commit without file contents (filter: blob:none), and the new blobs are fetched in one request
 * to read their sizes.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blobSizes } from '../eval/runner/git-blobs.ts';

export const MIB = 1024 * 1024;
export const LIMITS = { file: 5 * MIB, total: 25 * MIB };
export const ALLOWLIST = join(import.meta.dir, 'added-file-allowlist.json');

export interface Change { path: string; blob: string; bytes: number; status: 'A' | 'M' }
export interface AllowEntry { blob: string; reason: string }
export interface Verdict { ok: boolean; total: number; counted: Change[]; allowed: Change[]; tooLarge: Change[]; overTotal: boolean }

/** The verdict on a set of new blobs: allowlisted files (path and blob both match) are exempt from both limits. */
export function judge(changes: Change[], allow: Record<string, AllowEntry>, limits = LIMITS): Verdict {
  const allowed = changes.filter(c => allow[c.path]?.blob === c.blob);
  const counted = changes.filter(c => !allowed.includes(c));
  const total = counted.reduce((s, c) => s + c.bytes, 0);
  const tooLarge = counted.filter(c => c.bytes > limits.file);
  const overTotal = total > limits.total;
  return { ok: !tooLarge.length && !overTotal, total, counted, allowed, tooLarge, overTotal };
}

/** The allowlist file's entries; throws on a malformed one, so a typo can't silently allow nothing or everything. */
export function readAllowlist(path = ALLOWLIST): Record<string, AllowEntry> {
  const files = (JSON.parse(readFileSync(path, 'utf8')) as { files?: unknown }).files;
  if (files === null || typeof files !== 'object' || Array.isArray(files)) throw new Error(`${path}: "files" must be an object keyed by path`);
  for (const [p, e] of Object.entries(files as Record<string, AllowEntry>)) {
    if (!e || typeof e.blob !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(e.blob)) throw new Error(`${path}: ${p} needs "blob", its git blob id (git hash-object <file>)`);
    if (typeof e.reason !== 'string' || e.reason.trim().length < 10) throw new Error(`${path}: ${p} needs a "reason" saying why it must live in git`);
  }
  return files as Record<string, AllowEntry>;
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/**
 * The file blobs `head` adds relative to `base` that `base`'s tree doesn't already hold, with their sizes: the net
 * change, and every blob each commit in base..head added along the way, since a file added in one commit and removed in
 * a later one still stays in history when the branch lands as a merge commit. A merge commit counts the files it
 * resolved differently from all its parents (`git log -c`), so merging main in adds nothing. One blob written at several
 * paths counts once, at the first.
 */
export function newBlobs(cwd: string, base: string, head: string): Change[] {
  const known = new Set(git(cwd, ['ls-tree', '-r', '-z', '--full-tree', base]).split('\0').filter(Boolean).map(line => line.split(/\s/)[2]));
  const raw = [
    ...git(cwd, ['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--raw', base, head]).split('\0'),
    ...git(cwd, ['log', '-z', '-c', '--raw', '--no-abbrev', '--no-renames', '--format=', `${base}..${head}`]).split('\0'),
  ];
  const found = new Map<string, Omit<Change, 'bytes'>>();
  for (let i = 0; i + 1 < raw.length; i++) {
    const meta = raw[i]!.trimStart();
    const parents = /^:+/.exec(meta)?.[0].length;
    if (!parents) continue;
    const path = raw[++i]!;
    const fields = meta.slice(parents).split(' ');
    const mode = fields[parents]!, blob = fields[2 * parents + 1]!;
    if (!/^100[67][0-9]{2}$/.test(mode) || known.has(blob) || found.has(blob)) continue;
    found.set(blob, { path, blob, status: fields.slice(parents + 1, 2 * parents + 1).every(o => /^0+$/.test(o)) ? 'A' : 'M' });
  }
  const sizes = blobSizes(cwd, [...found.keys()]);
  return [...found.values()].map(f => ({ ...f, bytes: sizes.get(f.blob)! }));
}

const mib = (n: number) => `${(n / MIB).toFixed(2)} MiB`;

export function report(v: Verdict, limits = LIMITS): string[] {
  const lines = [`ADDED_FILES: ${v.counted.length} new file blob(s), ${mib(v.total)} in all (limit ${mib(limits.total)}); ${v.allowed.length} allowlisted`];
  for (const c of v.allowed) lines.push(`  allowlisted ${c.path} ${mib(c.bytes)}`);
  for (const c of v.tooLarge) lines.push(`  TOO LARGE ${c.path} ${mib(c.bytes)} (limit ${mib(limits.file)} per file)`);
  if (v.overTotal) {
    lines.push(`  OVER TOTAL: ${mib(v.total)} of new file content is more than ${mib(limits.total)}; the largest:`);
    for (const c of [...v.counted].sort((a, b) => b.bytes - a.bytes).slice(0, 10)) lines.push(`    ${c.path} ${mib(c.bytes)}`);
  }
  if (!v.ok) {
    lines.push('Publish large receipt archives as release assets with eval/runner/receipt-artifacts.ts publish (docs/receipt-archives.md),');
    lines.push('or, when a file must live in git, list its path, blob id (git hash-object <file>) and reason in scripts/added-file-allowlist.json.');
  }
  return lines;
}

if (import.meta.main) {
  const arg = (name: string, fallback: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] ?? fallback : fallback;
  };
  try {
    const cwd = join(import.meta.dir, '..');
    const verdict = judge(newBlobs(cwd, arg('base', 'HEAD^1'), arg('head', 'HEAD')), readAllowlist());
    for (const line of report(verdict)) (verdict.ok ? console.log : console.error)(line);
    process.exit(verdict.ok ? 0 : 1);
  } catch (e) {
    console.error(`check-added-files: ${(e as Error).message}`);
    process.exit(2);
  }
}
