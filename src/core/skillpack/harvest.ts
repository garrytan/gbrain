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
 * Privacy (D4, T7): the host files are copied to a private temp folder and
 * scanned there, before anything is written to gbrain, against a regex
 * allowlist of "private patterns" (defaults + user-maintained
 * `~/.gbrain/harvest-private-patterns.txt`). Any match → exit non-zero with
 * gbrain unchanged. Harvest never deletes a file in gbrain (#12694). Files
 * gbrain already has for this skill are scanned too, unless scaffold hands them
 * out already. A write that fails part-way leaves only files that were scanned.
 * `--no-lint` bypasses the linter (used by the editorial workflow
 * skill after a manual scrub).
 */

import { assertLegacySkillFilesystemWrite } from './writer-guard.ts';
import { assertNotLossyRewrite } from '../lossy-rewrite.ts';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join, sep } from 'path';
import { resolvedPrefixContained } from '../path-confine.ts';

import { copyArtifacts, walkSourceDir } from './copy.ts';
import { enumerateScaffoldEntries, loadBundleManifest, loadSkillSources } from './bundle.ts';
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
  /** Files this run wrote under gbrain/ (would write, on a dry run); existing files are skipped, not listed. */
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
  if (!dryRun) {
    assertLegacySkillFilesystemWrite(opts.gbrainRoot);
    const plugin = join(opts.gbrainRoot, PLUGIN_JSON); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- fixed file name in the folder the local operator passes
    if (existsSync(plugin)) assertNotLossyRewrite(plugin, readFileSync(plugin, 'utf-8'));
  }
  const hostSkillDir = join(opts.hostRepoRoot, 'skills', opts.slug);
  const hostSkillMd = join(hostSkillDir, 'SKILL.md');

  if (!existsSync(hostSkillMd)) {
    throw new HarvestError(
      `Host skill not found: ${hostSkillMd}. Pass --from <host-repo-root> pointing at a repo whose skills/<slug>/ exists.`,
      'host_skill_missing',
    );
  }

  const gbrainSkillDir = join(opts.gbrainRoot, 'skills', opts.slug);
  if (existsSync(gbrainSkillDir) && !opts.overwriteLocal) {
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

  const stage = mkdtempSync(join(tmpdir(), 'gbrain-harvest-'));
  const staged = new Map(items.map((item, i) => [item, `${stage}${sep}${i}`]));
  const toStage = (batch: typeof items) => batch.map(i => ({ source: i.source, target: staged.get(i)! }));
  let filesCopied: string[];
  let manifestUpdated = false;
  try {
    // A dry run validates every source and copies nothing.
    copyArtifacts(toStage(skillItems), { rejectSymlinks: true, confineRealpath: hostSkillDir, dryRun });
    copyArtifacts(toStage(pairedItems), { rejectSymlinks: true, confineRealpath: opts.hostRepoRoot, dryRun });

    const missing = [...new Map(items.map(i => [i.target, i])).values()].filter(i => !existsSync(i.target));
    for (const { target } of missing) refuseDanglingLink(target);
    if (!opts.noLint && !dryRun) {
      const existingSkill = existsSync(gbrainSkillDir) ? [`skills/${opts.slug}`] : [];
      runPrivacyLint(
        [...missing.map(i => staged.get(i)!), ...existingFilesToScan(opts.gbrainRoot, existingSkill, items.map(i => i.target))],
        opts.privatePatternsPath ?? DEFAULT_PRIVATE_PATTERNS_PATH,
      );
    }

    // Checked before the first write, and again before the skill is listed.
    refuseUnscanned(missing.find(i => existsSync(i.target)));
    const copied = copyArtifacts(missing.map(i => ({ source: dryRun ? i.source : staged.get(i)!, target: i.target })), { dryRun });
    refuseUnscanned(copied.files.find(f => f.outcome === 'skipped_existing'));
    filesCopied = copied.files.map(f => f.target);

    // Update openclaw.plugin.json — add slug to "skills" array if missing.
    if (!dryRun) manifestUpdated = addToBundleManifest(opts.gbrainRoot, opts.slug);
  } catch (err) {
    if (err instanceof PrivacyLintError) {
      return {
        status: 'lint_failed',
        slug: opts.slug,
        hostSkillDir,
        filesCopied: [],
        pairedSources,
        lintHits: err.hits.map(hit => {
          const from = items.find(i => hit.startsWith(`${staged.get(i)}:`));
          return from ? hit.replace(staged.get(from)!, () => from.source) : hit;
        }),
        manifestUpdated: false,
        dryRun: false,
      };
    }
    const e = err as Error & { code?: string };
    if (e.code === 'symlink_rejected') {
      throw new HarvestError(e.message, 'symlink_rejected');
    }
    if (e.code === 'path_traversal') {
      throw new HarvestError(e.message, 'path_traversal');
    }
    throw err;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  return {
    status: 'harvested',
    slug: opts.slug,
    hostSkillDir,
    filesCopied,
    pairedSources,
    lintHits: [],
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

/** A write through a dangling link would land wherever the link points, or fail half-way. */
function refuseDanglingLink(target: string): void {
  for (let path = target; !existsSync(path); path = dirname(path)) {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      throw new HarvestError(`${path} is a dangling link. Repair or remove it, then retry.`, 'symlink_rejected');
    }
  }
}

/** A file another writer saved after harvest looked is kept, but it was never scanned. */
function refuseUnscanned(late: { target: string } | undefined): void {
  if (!late) return;
  throw new HarvestError(
    `${late.target} was saved while harvest ran, so it was not scanned and the skill was not added. Rerun with --overwrite-local to scan it.`,
    'slug_collision',
  );
}

/**
 * The files gbrain already has that this harvest may make scaffold hand out:
 * the harvest's own existing targets, the existing skill folder and the sources
 * its SKILL.md declares, minus what the bundle hands out today.
 */
function existingFilesToScan(gbrainRoot: string, existingSkill: string[], targets: string[]): string[] {
  let handedOut = new Set<string>();
  try {
    handedOut = new Set(enumerateScaffoldEntries({ gbrainRoot, manifest: loadBundleManifest(gbrainRoot) }).map(e => e.source));
    // silent-read-ok: with an unreadable bundle every existing file is scanned
  } catch {}
  const skill = { name: '', version: '', skills: existingSkill, shared_deps: [] };
  const inSkill = enumerateScaffoldEntries({ gbrainRoot, manifest: skill, incoming: new Set(targets) }).map(e => e.source);
  return [...new Set([...targets, ...inSkill])].filter(file => existsSync(file) && !handedOut.has(file));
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
