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
  addConfigValue(top: string, key: string, value: string): void;
  unsetConfigValue(top: string, key: string, value: string): void;
  /** Whether gbrain's hook or managed credential is wired at this root. */
  isWired(top: string): boolean;
  /** Run `fn` holding the repository's durability lock; throws when it cannot be taken. */
  withLock<T>(top: string, fn: () => T): T;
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
  removedSources: string[];
  removedSourceRoots: string[];
  sourcesChanged: boolean;
  sourceRootsChanged: boolean;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function escapeGitConfigRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  /** The hardened checkout is the repository root itself, even when the source it tracks is a folder inside it. */
  wholeCheckout?: boolean;
  alreadyHardenedBefore: boolean;
  canonicalPath?: (path: string) => string;
}): {
  nextSources: string[];
  nextSourceRoots: string[];
  addedSources: string[];
  addedSourceRoots: string[];
  sourcesChanged: boolean;
  sourceRootsChanged: boolean;
} {
  const parsed = opts.existingSources
    .map(parseHardenedSource)
    .filter((entry): entry is HardenedSourceEntry => entry !== null);
  const nextSources = [...opts.existingSources];
  const addedSources: string[] = [];
  if (!parsed.some(entry => entry.sourceId === opts.sourceId && entry.rel === opts.ownRel)) {
    const encoded = encodeHardenedSource(opts.sourceId, opts.ownRel);
    nextSources.push(encoded);
    addedSources.push(encoded);
  }

  const normalizedExistingRoots = opts.existingSourceRoots
    .map(raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath))
    .filter((v): v is string => v !== null);
  const nextSourceRoots = [...opts.existingSourceRoots];
  const addedSourceRoots: string[] = [];
  const hasRoot = (value: string) => normalizedExistingRoots.includes(value) || nextSourceRoots.includes(value);
  const addRoot = (value: string) => {
    if (!hasRoot(value)) {
      nextSourceRoots.push(value);
      addedSourceRoots.push(value);
    }
  };

  if (opts.wholeCheckout || opts.ownRel === '.') {
    if (nextSourceRoots.length > 0) addRoot(opts.ownRel);
  } else {
    const hasLegacyToplevel = opts.alreadyHardenedBefore && parsed.length === 0 && normalizedExistingRoots.length === 0;
    if (hasLegacyToplevel) addRoot('.');
    for (const entry of parsed) {
      if (entry.rel === '.' || normalizedExistingRoots.length === 0) addRoot(entry.rel);
    }
    addRoot(opts.ownRel);
  }

  return {
    nextSources,
    nextSourceRoots,
    addedSources,
    addedSourceRoots,
    sourcesChanged: !arraysEqual(opts.existingSources, nextSources),
    sourceRootsChanged: !arraysEqual(opts.existingSourceRoots, nextSourceRoots),
  };
}

export function ownsHardenedSubdir(opts: {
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
  const nextSourcesSet = new Set(nextSources);
  const nextRootsSet = new Set(nextSourceRoots);
  return {
    shared: remainingParsed.length > 0 || hasRemainingSourceRoot,
    nextSources,
    nextSourceRoots,
    removedSources: [...new Set(opts.existingSources.filter(raw => !nextSourcesSet.has(raw)))],
    removedSourceRoots: [...new Set(opts.existingSourceRoots.filter(raw => !nextRootsSet.has(raw)))],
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
  trackedRel?: string,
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
  const checkoutRel = rel || '.';
  const ownRel = trackedRel ? normalizeSourceRootValue(topCanon, rel ? `${rel}/${trackedRel}` : trackedRel) ?? checkoutRel : checkoutRel;
  const plan = planHardenedSourceAdd({
    existingSources: fs.readConfigAll(top, HARDENED_SOURCE_KEY),
    existingSourceRoots: fs.readConfigAll(top, SOURCE_ROOT_CONFIG),
    topCanon,
    sourceId,
    ownRel,
    wholeCheckout: checkoutRel === '.',
    alreadyHardenedBefore,
    canonicalPath: fs.canonicalPath,
  });
  for (const value of plan.addedSources) fs.addConfigValue(top, HARDENED_SOURCE_KEY, value);
  for (const value of plan.addedSourceRoots) fs.addConfigValue(top, SOURCE_ROOT_CONFIG, value);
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
    if (!fs.isDirectory(sourcePath)) return null;
    const top = fs.resolveRepoRoot(sourcePath);
    if (!top) return null;
    let topCanon: string;
    let rawRel: string;
    try {
      topCanon = fs.realpath(top);
      rawRel = relative(topCanon, fs.realpath(sourcePath)).split(sep).join('/');
    } catch { // silent-read-ok: cannot canonicalize repo or source path; fail closed
      return null;
    }
    if (relativeEscapesRoot(rawRel)) return null;
    if (!rawRel) return { top, topCanon, ownRel: '.' };
    const owned = ownsHardenedSubdir({
      existingSources: fs.readConfigAll(top, HARDENED_SOURCE_KEY),
      existingSourceRoots: fs.readConfigAll(top, SOURCE_ROOT_CONFIG),
      topCanon,
      sourceId,
      ownRel: rawRel,
      canonicalPath: fs.canonicalPath,
    });
    return owned ? { top, topCanon, ownRel: rawRel } : null;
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

  let topCanon: string;
  let rawRel: string;
  try {
    topCanon = fs.realpath(top);
    const ancestorCanon = fs.realpath(existingAncestor);
    const missingTail = relative(existingAncestor, absSource);
    if (!missingTail || relativeEscapesRoot(missingTail)) return null;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- missingTail is verified non-escaping relative to existingAncestor
    rawRel = relative(topCanon, join(ancestorCanon, missingTail)).split(sep).join('/');
  } catch { // silent-read-ok: ancestor/repo canonicalization failed; fail closed
    return null;
  }
  if (!rawRel || rawRel === '.' || relativeEscapesRoot(rawRel)) return null;
  const owned = ownsHardenedSubdir({
    existingSources: fs.readConfigAll(top, HARDENED_SOURCE_KEY),
    existingSourceRoots: fs.readConfigAll(top, SOURCE_ROOT_CONFIG),
    topCanon,
    sourceId,
    ownRel: rawRel,
    canonicalPath: fs.canonicalPath,
  });
  return owned ? { top, topCanon, ownRel: rawRel } : null;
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

/**
 * Move one source's ownership record to a new source id. `moveJob` moves its pull job, first so an interrupted rename is
 * finished by the next one, and only when no other folder of this repository is still hardened under the old id.
 */
export function renameHardenedSource(
  fs: DurabilityRootFs,
  top: string,
  sourcePath: string,
  from: string,
  to: string,
  moveJob: () => void,
): void {
  const rel = relative(fs.realpath(top), fs.canonicalPath(sourcePath)).split(sep).join('/') || '.';
  const entries = () => fs.readConfigAll(top, HARDENED_SOURCE_KEY).map(parseHardenedSource)
    .filter((entry): entry is HardenedSourceEntry => entry !== null);
  const before = entries().filter(entry => entry.sourceId === from);
  if (before.every(entry => entry.rel === rel)) moveJob();
  if (!before.some(entry => entry.rel === rel)) return;
  fs.withLock(top, () => {
    const current = entries().filter(entry => entry.rel === rel);
    if (!current.some(entry => entry.sourceId === to)) fs.addConfigValue(top, HARDENED_SOURCE_KEY, encodeHardenedSource(to, rel));
    for (const entry of current) if (entry.sourceId === from) fs.unsetConfigValue(top, HARDENED_SOURCE_KEY, entry.raw);
  });
}

export function applyHardenedSourceTeardown(
  fs: DurabilityRootFs,
  target: TeardownTarget,
  plan: TeardownSourcePlan,
): void {
  for (const value of plan.removedSources) fs.unsetConfigValue(target.top, HARDENED_SOURCE_KEY, value);
  for (const value of plan.removedSourceRoots) fs.unsetConfigValue(target.top, SOURCE_ROOT_CONFIG, value);
}

export interface TeardownStepResult {
  step: 'cron' | 'hook' | 'credential';
  status: 'ok' | 'fixed' | 'skipped' | 'needs_attention';
  detail: string;
}

export function executeDurabilityTeardown(opts: {
  fs: DurabilityRootFs;
  repoPath: string;
  sourceId: string;
  dryRun: boolean;
  removeCron: () => boolean;
  removeHook: (top: string) => boolean;
  removeCredential: (top: string) => boolean;
}): { steps: TeardownStepResult[]; failures: Error[] } {
  const { fs, repoPath, sourceId, dryRun } = opts;
  const steps: TeardownStepResult[] = [];
  const failures: Error[] = [];
  const runStep = (step: 'cron' | 'hook' | 'credential', fn: () => boolean, okMsg: string, skipMsg: string): boolean => {
    try {
      const done = fn();
      steps.push({ step, status: done ? 'fixed' : 'skipped', detail: done ? (dryRun ? `would remove ${okMsg} (dry-run)` : `${okMsg} removed`) : skipMsg });
      return true;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      failures.push(err);
      steps.push({ step, status: 'needs_attention', detail: `${step} teardown failed: ${err.message.slice(0, 120)}` });
      return false;
    }
  };
  // The pull job goes first: proving it is ours reads the ownership records removed below, and it may run other programs.
  runStep('cron', opts.removeCron, 'cron', 'no cron');
  // Whether a sibling still needs the shared wiring is decided and acted on under one lock, so two removals cannot each defer to the other.
  const removeWiring = (): void => {
    const target = resolveTeardownTarget(fs, repoPath, sourceId);
    const plan = target ? planHardenedSourceTeardown(fs, target, sourceId) : null;
    const top = target && plan && !plan.shared ? target.top : null;
    const kept = plan?.shared ? 'kept: another hardened source lives in this repository' : null;
    const hookOk = runStep('hook', () => (top ? opts.removeHook(top) : false), 'hook', kept ?? 'no gbrain hook');
    const credOk = runStep('credential', () => (top ? opts.removeCredential(top) : false), 'credential wiring', kept ?? 'no gbrain credential wiring');
    if (target && plan && !dryRun && (plan.shared || (hookOk && credOk))) applyHardenedSourceTeardown(fs, target, plan);
  };
  try {
    const target = resolveTeardownTarget(fs, repoPath, sourceId);
    const plan = target ? planHardenedSourceTeardown(fs, target, sourceId) : null;
    const writes = !dryRun && target && plan && (plan.sourcesChanged || plan.sourceRootsChanged || fs.isWired(target.top));
    if (writes) fs.withLock(target.top, removeWiring);
    else removeWiring();
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    failures.push(err);
    steps.push({ step: 'hook', status: 'needs_attention', detail: `durability ownership could not be read or updated: ${err.message.slice(0, 120)}` });
  }
  return { steps, failures };
}
