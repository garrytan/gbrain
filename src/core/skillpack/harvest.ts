/**
 * skillpack/harvest.ts — `gbrain skillpack harvest <slug> --from <host-repo-root>`.
 *
 * Inverse of scaffold: lifts a skill from a host agent repo into
 * gbrain's tree so other clients can scaffold it via the normal path.
 *
 * Source contract (D11): `--from` points at the host repo root.
 * `<from>/skills/<slug>/` is the skill dir. Paired source files
 * declared in the host skill's frontmatter `sources:` array land at
 * the mirror path inside gbrain.
 *
 * Security (D13): every harvested file goes through canonical-path
 * validation and symlink rejection. `realpath(file).startsWith
 * (realpath(host-skill-dir))`. Mirrors `validateUploadPath` from
 * `src/core/operations.ts`. Without this gate, a malicious or careless
 * symlink could leak secrets into gbrain's source tree.
 *
 * Privacy (D4, T7): after copying but before declaring success, the
 * harvested files are scanned against a regex allowlist of "private
 * patterns" (defaults + user-maintained `~/.gbrain/harvest-private-patterns.txt`).
 * Any match → rollback (delete harvested files) and exit non-zero.
 * `--no-lint` bypasses the linter (used by the editorial workflow
 * skill after a manual scrub).
 */

import { assertLegacySkillFilesystemWrite } from './writer-guard.ts';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { dirname, join, relative, sep } from 'path';
import { resolvedPrefixContained } from '../path-confine.ts';

import { copyArtifacts, walkSourceDir } from './copy.ts';
import { loadSkillSources } from './bundle.ts';
import { runPrivacyLint, PrivacyLintError } from './harvest-lint.ts';

export interface HarvestOptions {
  /** Slug of the skill to harvest (e.g. "my-fork-skill"). */
  slug: string;
  /** Absolute path to the host agent repo root. */
  hostRepoRoot: string;
  /** Absolute path to gbrain repo root (destination). */
  gbrainRoot: string;
  /** Skip the privacy linter. */
  noLint?: boolean;
  /** Dry-run: preview, no writes. */
  dryRun?: boolean;
  /** Custom private-patterns file (defaults to ~/.gbrain/harvest-private-patterns.txt). */
  privatePatternsPath?: string;
  /** Allow overwriting an existing gbrain/skills/<slug>/ tree. */
  overwriteLocal?: boolean;
}

export type HarvestStatus = 'harvested' | 'host_skill_missing' | 'slug_collision' | 'lint_failed';

export interface HarvestResult {
  status: HarvestStatus;
  slug: string;
  hostSkillDir: string;
  /** Files written under gbrain/. */
  filesCopied: string[];
  /** Paired source files (from frontmatter) included. */
  pairedSources: string[];
  /** Privacy-lint hits, when status === 'lint_failed'. */
  lintHits: string[];
  /** True when the manifest was updated (only on success, non-dry-run). */
  manifestUpdated: boolean;
  dryRun: boolean;
}

export class HarvestError extends Error {
  constructor(
    message: string,
    public code:
      | 'host_skill_missing'
      | 'host_skill_malformed'
      | 'slug_collision'
      | 'path_traversal'
      | 'symlink_rejected',
  ) {
    super(message);
    this.name = 'HarvestError';
  }
}

const PLUGIN_JSON = 'openclaw.plugin.json';
const DEFAULT_PRIVATE_PATTERNS_PATH = join(
  homedir(),
  '.gbrain',
  'harvest-private-patterns.txt',
);

export function runHarvest(opts: HarvestOptions): HarvestResult {
  const dryRun = opts.dryRun ?? false;
  if (!dryRun) assertLegacySkillFilesystemWrite(opts.gbrainRoot);
  const hostSkillDir = join(opts.hostRepoRoot, 'skills', opts.slug);
  const hostSkillMd = join(hostSkillDir, 'SKILL.md');

  if (!existsSync(hostSkillMd)) {
    throw new HarvestError(
      `Host skill not found: ${hostSkillMd}. Pass --from <host-repo-root> pointing at a repo whose skills/<slug>/ exists.`,
      'host_skill_missing',
    );
  }

  const gbrainSkillDir = join(opts.gbrainRoot, 'skills', opts.slug);
  const skillDirExisted = existsSync(gbrainSkillDir);
  if (skillDirExisted && !opts.overwriteLocal) {
    throw new HarvestError(
      `Slug collision: gbrain already has skills/${opts.slug}/. Pass --overwrite-local to replace.`,
      'slug_collision',
    );
  }

  // Read frontmatter sources from the host SKILL.md. Reuse the bundler's
  // validation — but skip its existence check on the destination since
  // we're reading from a different root.
  const pairedSources = readHostSkillSources(opts.hostRepoRoot, opts.slug);

  // Build items list:
  //   - skill dir → gbrain/skills/<slug>/
  //   - paired sources → gbrain/<source-path>
  const items: Array<{ source: string; target: string }> = [];
  for (const item of walkSourceDir(hostSkillDir, gbrainSkillDir)) {
    items.push(item);
  }
  for (const src of pairedSources) {
    items.push({
      source: join(opts.hostRepoRoot, src),
      target: join(opts.gbrainRoot, src),
    });
  }

  // Copy with D13 confinement + symlink reject. Skill-dir sources must
  // canonicalize inside the HOST skill dir; paired sources must
  // canonicalize inside the host repo, so a linked folder cannot pull in
  // a file from outside it.
  // "Inside" is separator-aware: a sibling folder that starts with the
  // slug (skills/foo-extra/ next to skills/foo/) is a paired source.
  const inSkillDir = (p: string) => resolvedPrefixContained(p, hostSkillDir, sep);
  const skillItems = items.filter(i => inSkillDir(i.source));
  const pairedItems = items.filter(i => !inSkillDir(i.source));

  let filesCopied: string[] = [];
  try {
    // Validate both batches before writing either, so a refused paired
    // source cannot leave a half-copied skill dir behind. The real copies
    // below re-run the same gates.
    const planned = [
      ...copyArtifacts(skillItems, {
        rejectSymlinks: true,
        confineRealpath: hostSkillDir,
        dryRun: true,
      }).files,
      ...copyArtifacts(pairedItems, {
        rejectSymlinks: true,
        confineRealpath: opts.hostRepoRoot,
        dryRun: true,
      }).files,
    ];
    const copied = dryRun ? planned : [
      ...copyArtifacts(skillItems, {
        rejectSymlinks: true,
        confineRealpath: hostSkillDir,
      }).files,
      ...copyArtifacts(pairedItems, {
        rejectSymlinks: true,
        confineRealpath: opts.hostRepoRoot,
      }).files,
    ];
    // An existing target is never overwritten (copyArtifacts skips it), so
    // only the files this run writes are harvested, linted and rolled back.
    filesCopied = copied.filter(f => f.outcome === 'wrote_new').map(f => f.target);
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code === 'symlink_rejected') {
      throw new HarvestError(e.message, 'symlink_rejected');
    }
    if (e.code === 'path_traversal') {
      throw new HarvestError(e.message, 'path_traversal');
    }
    throw err;
  }

  // Privacy lint AFTER copy (lint scans the harvested files). On match,
  // rollback (delete) and report.
  const lintHits: string[] = [];
  if (!opts.noLint && !dryRun) {
    try {
      runPrivacyLint(
        filesCopied,
        opts.privatePatternsPath ?? DEFAULT_PRIVATE_PATTERNS_PATH,
      );
    } catch (err) {
      if (err instanceof PrivacyLintError) {
        // Rollback: remove every file we just wrote.
        rollbackHarvest(skillDirExisted ? null : gbrainSkillDir, filesCopied);
        return {
          status: 'lint_failed',
          slug: opts.slug,
          hostSkillDir,
          filesCopied: [],
          pairedSources,
          lintHits: err.hits,
          manifestUpdated: false,
          dryRun: false,
        };
      }
      throw err;
    }
  }

  // Update openclaw.plugin.json — add slug to "skills" array if missing.
  let manifestUpdated = false;
  if (!dryRun) {
    manifestUpdated = addToBundleManifest(opts.gbrainRoot, opts.slug);
  }

  return {
    status: 'harvested',
    slug: opts.slug,
    hostSkillDir,
    filesCopied,
    pairedSources,
    lintHits,
    manifestUpdated,
    dryRun,
  };
}

/**
 * Read a host skill's frontmatter `sources:` without using the bundler
 * (the bundler resolves paths against gbrainRoot, not the host). Mirrors
 * `loadSkillSources`'s validation but resolves against the host root.
 */
function readHostSkillSources(hostRoot: string, slug: string): string[] {
  // Lean on bundle.ts's loadSkillSources but pass the host as the root.
  // Its validation (no abs paths, no `..`, must exist) applies to the
  // host's tree, which is what we want.
  const result = loadSkillSources(hostRoot, `skills/${slug}`);
  return result.sources;
}

/** Delete everything we just wrote: the files, and the skill dir when this run created it. Files that were already there stay. */
function rollbackHarvest(createdSkillDir: string | null, written: string[]): void {
  for (const target of [...(createdSkillDir ? [createdSkillDir] : []), ...written]) assertLegacySkillFilesystemWrite(target);
  for (const p of written) {
    try {
      if (existsSync(p)) rmSync(p, { force: true });
    } catch {}
  }
  if (createdSkillDir) {
    try {
      if (existsSync(createdSkillDir)) rmSync(createdSkillDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Add `slugs/<slug>` to `openclaw.plugin.json#skills` if missing.
 * Preserves JSON formatting via 2-space indent. Idempotent.
 *
 * Returns true if the manifest was modified.
 */
export function addToBundleManifest(gbrainRoot: string, slug: string): boolean {
  const manifestPath = join(gbrainRoot, PLUGIN_JSON);
  if (!existsSync(manifestPath)) return false;
  const raw = readFileSync(manifestPath, 'utf-8');
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!Array.isArray(manifest.skills)) return false;
  const skillRel = `skills/${slug}`;
  if (manifest.skills.includes(skillRel)) return false;
  manifest.skills.push(skillRel);
  manifest.skills.sort();
  assertLegacySkillFilesystemWrite(manifestPath);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return true;
}
