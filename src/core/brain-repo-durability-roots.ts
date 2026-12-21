import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { SOURCE_ROOT_CONFIG } from './git/commit-push.ts';
import { isHostAbsolutePath, relativeEscapesRoot } from './path-confine.ts';

export const HARDENED_SOURCE_KEY = 'gbrain.durability.source';

export interface HardenedSourceEntry {
  sourceId: string;
  rel: string;
  raw: string;
}

export interface DurabilityRootFs {
  pathExistsRaw(path: string): 'exists' | 'enoent' | 'error';
  isDirectory(path: string): boolean;
  realpath(path: string): string;
  canonicalPath(path: string): string;
  resolveRepoRoot(path: string): string | null;
  readConfigAll(top: string, key: string): string[];
  writeConfigAll(top: string, key: string, values: readonly string[]): void;
}

export interface TeardownTarget {
  top: string;
  topCanon: string;
  ownRel: string;
}

export interface TeardownSourcePlan {
  shared: boolean;
  nextSources: string[];
  nextSourceRoots: string[];
  sourcesChanged: boolean;
  sourceRootsChanged: boolean;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function encodeHardenedSource(sourceId: string, rel: string): string {
  return `${encodeURIComponent(sourceId)}:${encodeURIComponent(rel)}`;
}

export function parseHardenedSource(raw: string): HardenedSourceEntry | null {
  const trimmed = raw.trim();
  const sepIdx = trimmed.indexOf(':');
  if (sepIdx <= 0) return null;
  try {
    const sourceId = decodeURIComponent(trimmed.slice(0, sepIdx));
    const rel = decodeURIComponent(trimmed.slice(sepIdx + 1));
    if (!sourceId || !rel) return null;
    return { sourceId, rel, raw: trimmed };
  } catch { // silent-read-ok: malformed config entry is ignored
    return null;
  }
}

export function normalizeSourceRootValue(
  topCanon: string,
  raw: string,
  canonicalPath?: (path: string) => string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (isHostAbsolutePath(trimmed) || isAbsolute(trimmed)) {
    const target = canonicalPath ? canonicalPath(trimmed) : trimmed;
    candidate = relative(topCanon, target);
  }
  const norm = candidate.split('\\').join('/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (relativeEscapesRoot(norm)) return null;
  return norm === '' || norm === '.' ? '.' : norm;
}

export function planHardenedSourceAdd(opts: {
  existingSources: readonly string[];
  existingSourceRoots: readonly string[];
  topCanon: string;
  sourceId: string;
  ownRel: string;
  alreadyHardenedBefore: boolean;
  canonicalPath?: (path: string) => string;
}): { nextSources: string[]; nextSourceRoots: string[]; sourcesChanged: boolean; sourceRootsChanged: boolean } {
  const parsed = opts.existingSources
    .map(parseHardenedSource)
    .filter((entry): entry is HardenedSourceEntry => entry !== null);
  const nextSources = [...opts.existingSources];
  if (!parsed.some(entry => entry.sourceId === opts.sourceId && entry.rel === opts.ownRel)) {
    nextSources.push(encodeHardenedSource(opts.sourceId, opts.ownRel));
  }

  const normalizedExistingRoots = opts.existingSourceRoots
    .map(raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath))
    .filter((v): v is string => v !== null);
  const nextSourceRoots = [...opts.existingSourceRoots];
  const hasRoot = (value: string) => normalizedExistingRoots.includes(value) || nextSourceRoots.includes(value);

  if (opts.ownRel === '.') {
    if (nextSourceRoots.length > 0 && !hasRoot('.')) nextSourceRoots.push('.');
  } else {
    const hasTrackedToplevel = parsed.some(entry => entry.rel === '.');
    const hasLegacyToplevel = opts.alreadyHardenedBefore && parsed.length === 0 && normalizedExistingRoots.length === 0;
    if ((hasTrackedToplevel || hasLegacyToplevel) && !hasRoot('.')) nextSourceRoots.push('.');
    if (!hasRoot(opts.ownRel)) nextSourceRoots.push(opts.ownRel);
  }

  return {
    nextSources,
    nextSourceRoots,
    sourcesChanged: !arraysEqual(opts.existingSources, nextSources),
    sourceRootsChanged: !arraysEqual(opts.existingSourceRoots, nextSourceRoots),
  };
}

export function ownsDeletedSubdir(opts: {
  existingSources: readonly string[];
  existingSourceRoots: readonly string[];
  topCanon: string;
  sourceId: string;
  ownRel: string;
  canonicalPath?: (path: string) => string;
}): boolean {
  const parsed = opts.existingSources
    .map(parseHardenedSource)
    .filter((entry): entry is HardenedSourceEntry => entry !== null);
  if (parsed.some(entry => entry.sourceId === opts.sourceId && entry.rel === opts.ownRel)) return true;
  if (parsed.some(entry => entry.rel === opts.ownRel)) return false;
  return opts.existingSourceRoots.some(
    raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath) === opts.ownRel,
  );
}

export function planHardenedSourceRemove(opts: {
  existingSources: readonly string[];
  existingSourceRoots: readonly string[];
  topCanon: string;
  sourceId: string;
  ownRel: string;
  canonicalPath?: (path: string) => string;
}): TeardownSourcePlan {
  const nextSources: string[] = [];
  const remainingParsed: HardenedSourceEntry[] = [];
  for (const raw of opts.existingSources) {
    const entry = parseHardenedSource(raw);
    if (entry && entry.sourceId === opts.sourceId && entry.rel === opts.ownRel) continue;
    nextSources.push(raw);
    if (entry) remainingParsed.push(entry);
  }

  const stillUsesOwnRel = remainingParsed.some(entry => entry.rel === opts.ownRel);
  const filteredRoots = stillUsesOwnRel
    ? [...opts.existingSourceRoots]
    : opts.existingSourceRoots.filter(
      raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath) !== opts.ownRel,
    );
  const allFilteredAreDot = filteredRoots.length > 0 && filteredRoots.every(
    raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath) === '.',
  );
  const nextSourceRoots = allFilteredAreDot && remainingParsed.some(entry => entry.rel === '.')
    ? []
    : filteredRoots;

  const hasRemainingSourceRoot = nextSourceRoots.some(
    raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath) !== null,
  );
  return {
    shared: remainingParsed.length > 0 || hasRemainingSourceRoot,
    nextSources,
    nextSourceRoots,
    sourcesChanged: !arraysEqual(opts.existingSources, nextSources),
    sourceRootsChanged: !arraysEqual(opts.existingSourceRoots, nextSourceRoots),
  };
}

export function recordHardenedSource(
  fs: DurabilityRootFs,
  top: string,
  sourcePath: string,
  sourceId: string,
  alreadyHardenedBefore: boolean,
): void {
  let topCanon: string;
  let sourceCanon: string;
  try {
    topCanon = fs.realpath(top);
    sourceCanon = fs.realpath(sourcePath);
  } catch { // silent-read-ok: best-effort recording when checkout or source path cannot be canonicalized
    return;
  }
  const rel = relative(topCanon, sourceCanon).split(sep).join('/');
  if (relativeEscapesRoot(rel)) return;
  const plan = planHardenedSourceAdd({
    existingSources: fs.readConfigAll(top, HARDENED_SOURCE_KEY),
    existingSourceRoots: fs.readConfigAll(top, SOURCE_ROOT_CONFIG),
    topCanon,
    sourceId,
    ownRel: rel || '.',
    alreadyHardenedBefore,
    canonicalPath: fs.canonicalPath,
  });
  if (plan.sourcesChanged) fs.writeConfigAll(top, HARDENED_SOURCE_KEY, plan.nextSources);
  if (plan.sourceRootsChanged) fs.writeConfigAll(top, SOURCE_ROOT_CONFIG, plan.nextSourceRoots);
}

export function resolveTeardownTarget(
  fs: DurabilityRootFs,
  sourcePath: string,
  sourceId: string,
): TeardownTarget | null {
  if (!sourcePath || !isHostAbsolutePath(sourcePath)) return null;
  const state = fs.pathExistsRaw(sourcePath);
  if (state === 'error') return null;

  if (state === 'exists') {
    const top = fs.resolveRepoRoot(sourcePath);
    if (!top) return null;
    try {
      const topCanon = fs.realpath(top);
      const rawRel = relative(topCanon, fs.realpath(sourcePath)).split(sep).join('/');
      if (relativeEscapesRoot(rawRel)) return null;
      return { top, topCanon, ownRel: rawRel || '.' };
    } catch { // silent-read-ok: cannot canonicalize repo or source path; fail closed
      return null;
    }
  }

  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- sourcePath is validated host-absolute by isHostAbsolutePath; parent walk only locates an existing enclosing git repo and requires recorded ownership before acting
  const absSource = resolve(sourcePath);
  let ancestor = dirname(absSource);
  let existingAncestor: string | null = null;
  while (true) {
    const ancestorState = fs.pathExistsRaw(ancestor);
    if (ancestorState === 'error') return null;
    if (ancestorState === 'exists') {
      existingAncestor = fs.isDirectory(ancestor) ? ancestor : null;
      break;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!existingAncestor) return null;

  const top = fs.resolveRepoRoot(existingAncestor);
  if (!top) return null;

  try {
    const topCanon = fs.realpath(top);
    const ancestorCanon = fs.realpath(existingAncestor);
    const missingTail = relative(existingAncestor, absSource);
    if (!missingTail || relativeEscapesRoot(missingTail)) return null;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- missingTail is verified non-escaping relative to existingAncestor
    const rawRel = relative(topCanon, join(ancestorCanon, missingTail)).split(sep).join('/');
    if (!rawRel || rawRel === '.' || relativeEscapesRoot(rawRel)) return null;
    const owned = ownsDeletedSubdir({
      existingSources: fs.readConfigAll(top, HARDENED_SOURCE_KEY),
      existingSourceRoots: fs.readConfigAll(top, SOURCE_ROOT_CONFIG),
      topCanon,
      sourceId,
      ownRel: rawRel,
      canonicalPath: fs.canonicalPath,
    });
    return owned ? { top, topCanon, ownRel: rawRel } : null;
  } catch { // silent-read-ok: ancestor/repo canonicalization failed; fail closed
    return null;
  }
}

export function planHardenedSourceTeardown(
  fs: DurabilityRootFs,
  target: TeardownTarget,
  sourceId: string,
): TeardownSourcePlan {
  return planHardenedSourceRemove({
    existingSources: fs.readConfigAll(target.top, HARDENED_SOURCE_KEY),
    existingSourceRoots: fs.readConfigAll(target.top, SOURCE_ROOT_CONFIG),
    topCanon: target.topCanon,
    sourceId,
    ownRel: target.ownRel,
    canonicalPath: fs.canonicalPath,
  });
}

export function applyHardenedSourceTeardown(
  fs: DurabilityRootFs,
  target: TeardownTarget,
  plan: TeardownSourcePlan,
): void {
  if (plan.sourcesChanged) fs.writeConfigAll(target.top, HARDENED_SOURCE_KEY, plan.nextSources);
  if (plan.sourceRootsChanged) fs.writeConfigAll(target.top, SOURCE_ROOT_CONFIG, plan.nextSourceRoots);
}
