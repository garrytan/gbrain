import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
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
  /** Whether gbrain's hook or managed credential is wired for this repository; throws when that cannot be read. */
  isWired(top: string): boolean;
  /** The source id a bootstrap workspace's manifest names now, or null when the directory is not one; throws when unreadable. */
  workspaceSourceId(dir: string): string | null;
  /** Run `fn` holding the repository's durability lock; throws when it cannot be taken. */
  withLock<T>(top: string, fn: () => T): T;
}

export interface TeardownTarget {
  top: string;
  topCanon: string;
  ownRel: string;
  /** Every id this source's wiring may be recorded under: a bootstrap workspace can have been renamed since. */
  ids: string[];
  /** Wired by a bootstrap that recorded no owner; an unowned "." root is then its own. */
  unrecorded?: boolean;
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
  ids: readonly string[];
  ownRel: string;
  canonicalPath?: (path: string) => string;
}): boolean {
  const parsed = opts.existingSources
    .map(parseHardenedSource)
    .filter((entry): entry is HardenedSourceEntry => entry !== null);
  if (parsed.some(entry => opts.ids.includes(entry.sourceId) && entry.rel === opts.ownRel)) return true;
  if (parsed.some(entry => entry.rel === opts.ownRel)) return false;
  return opts.existingSourceRoots.some(
    raw => normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath) === opts.ownRel,
  );
}

export function planHardenedSourceRemove(opts: {
  existingSources: readonly string[];
  existingSourceRoots: readonly string[];
  topCanon: string;
  ids: readonly string[];
  ownRel: string;
  unrecorded?: boolean;
  canonicalPath?: (path: string) => string;
}): TeardownSourcePlan {
  const nextSources: string[] = [];
  const remainingParsed: HardenedSourceEntry[] = [];
  for (const raw of opts.existingSources) {
    const entry = parseHardenedSource(raw);
    if (entry && opts.ids.includes(entry.sourceId) && entry.rel === opts.ownRel) continue;
    nextSources.push(raw);
    if (entry) remainingParsed.push(entry);
  }

  const stillUsesOwnRel = remainingParsed.some(entry => entry.rel === opts.ownRel);
  const ownRoots = opts.unrecorded ? [opts.ownRel, '.'] : [opts.ownRel];
  const filteredRoots = stillUsesOwnRel
    ? [...opts.existingSourceRoots]
    : opts.existingSourceRoots.filter(
      raw => !ownRoots.includes(normalizeSourceRootValue(opts.topCanon, raw, opts.canonicalPath) ?? ''),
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
  const topCanon = fs.realpath(top);
  const rel = relative(topCanon, fs.realpath(sourcePath)).split(sep).join('/');
  if (relativeEscapesRoot(rel)) throw new Error(`${sourcePath} is outside its Git repository ${top}`);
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
  // Roots first: a retry still sees an unrecorded whole-repository owner until this source's own record exists.
  for (const value of plan.addedSourceRoots) fs.addConfigValue(top, SOURCE_ROOT_CONFIG, value);
  for (const value of plan.addedSources) fs.addConfigValue(top, HARDENED_SOURCE_KEY, value);
}

/**
 * Whether this source owns wiring in the repository, and under which ids. Sources never overlap, so in a bootstrap
 * workspace every record for its brain/ folder is the workspace's own, whatever id it was hardened under.
 */
function claimTeardownTarget(fs: DurabilityRootFs, top: string, topCanon: string, sourcePath: string, ownRel: string, sourceId: string): TeardownTarget | null {
  const existingSources = fs.readConfigAll(top, HARDENED_SOURCE_KEY);
  const existingSourceRoots = fs.readConfigAll(top, SOURCE_ROOT_CONFIG);
  const records = existingSources.map(parseHardenedSource).filter((entry): entry is HardenedSourceEntry => entry !== null);
  const here = records.filter(entry => entry.rel === ownRel);
  const isWorkspace = basename(sourcePath) === 'brain' && fs.workspaceSourceId(dirname(sourcePath)) === sourceId;
  const ids = isWorkspace ? [...new Set([sourceId, ...here.map(entry => entry.sourceId)])] : [sourceId];
  const target = { top, topCanon, ownRel, ids };
  if (ownsHardenedSubdir({ existingSources, existingSourceRoots, topCanon, ids, ownRel, canonicalPath: fs.canonicalPath })) return target;
  if (!isWorkspace || here.length > 0 || records.some(entry => entry.rel === '.')) return null;
  const roots = existingSourceRoots.map(raw => normalizeSourceRootValue(topCanon, raw, fs.canonicalPath));
  return roots.includes('.') || (records.length === 0 && roots.length === 0) ? { ...target, unrecorded: true } : null;
}

export function resolveTeardownTarget(
  fs: DurabilityRootFs,
  sourcePath: string,
  sourceId: string,
): TeardownTarget | null {
  if (!sourcePath || !isHostAbsolutePath(sourcePath)) return null;
  const stateOf = (path: string): 'exists' | 'enoent' => {
    const state = fs.pathExistsRaw(path);
    if (state === 'error') throw new Error(`cannot read ${path}`);
    return state;
  };

  if (stateOf(sourcePath) === 'exists') {
    if (!fs.isDirectory(sourcePath)) return null;
    const top = fs.resolveRepoRoot(sourcePath);
    if (!top) return null;
    const topCanon = fs.realpath(top);
    const rel = relative(topCanon, fs.realpath(sourcePath)).split(sep).join('/');
    if (relativeEscapesRoot(rel)) return null;
    if (!rel) return { top, topCanon, ownRel: '.', ids: [sourceId] };
    return claimTeardownTarget(fs, top, topCanon, sourcePath, rel, sourceId);
  }

  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- sourcePath is validated host-absolute by isHostAbsolutePath; parent walk only locates an existing enclosing git repo and requires recorded ownership before acting
  const absSource = resolve(sourcePath);
  let ancestor = dirname(absSource);
  let existingAncestor: string | null = null;
  while (true) {
    if (stateOf(ancestor) === 'exists') {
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

  const topCanon = fs.realpath(top);
  const missingTail = relative(existingAncestor, absSource);
  if (!missingTail || relativeEscapesRoot(missingTail)) return null;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- missingTail is verified non-escaping relative to existingAncestor
  const rel = relative(topCanon, join(fs.realpath(existingAncestor), missingTail)).split(sep).join('/');
  if (!rel || rel === '.' || relativeEscapesRoot(rel)) return null;
  return claimTeardownTarget(fs, top, topCanon, absSource, rel, sourceId);
}

export function planHardenedSourceTeardown(fs: DurabilityRootFs, target: TeardownTarget): TeardownSourcePlan {
  return planHardenedSourceRemove({
    existingSources: fs.readConfigAll(target.top, HARDENED_SOURCE_KEY),
    existingSourceRoots: fs.readConfigAll(target.top, SOURCE_ROOT_CONFIG),
    topCanon: target.topCanon,
    ids: target.ids,
    ownRel: target.ownRel,
    unrecorded: target.unrecorded,
    canonicalPath: fs.canonicalPath,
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
  removeCron: (target: TeardownTarget | null) => boolean;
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
  let target: TeardownTarget | null;
  try {
    target = resolveTeardownTarget(fs, repoPath, sourceId);
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    const detail = `durability ownership could not be read: ${err.message.slice(0, 120)}`;
    return { steps: (['cron', 'hook', 'credential'] as const).map(step => ({ step, status: 'needs_attention' as const, detail })), failures: [err] };
  }
  // The pull job goes first: it is matched through the ownership records removed below. Any failed step keeps those records for a retry.
  const cronOk = runStep('cron', () => opts.removeCron(target), 'cron', 'no cron');
  // Whether a sibling still needs the shared wiring is decided and acted on under one lock, so two removals cannot each defer to the other.
  const removeWiring = (): void => {
    const current = resolveTeardownTarget(fs, repoPath, sourceId);
    const plan = current && planHardenedSourceTeardown(fs, current);
    const top = current && plan && !plan.shared ? current.top : null;
    const kept = plan?.shared ? 'kept: another hardened source lives in this repository' : null;
    const hookOk = runStep('hook', () => (top ? opts.removeHook(top) : false), 'hook', kept ?? 'no gbrain hook');
    const credOk = runStep('credential', () => (top ? opts.removeCredential(top) : false), 'credential wiring', kept ?? 'no gbrain credential wiring');
    if (current && plan && !dryRun && cronOk && hookOk && credOk) applyHardenedSourceTeardown(fs, current, plan);
  };
  try {
    const plan = target && planHardenedSourceTeardown(fs, target);
    if (dryRun) removeWiring();
    else if (target && plan && (plan.sourcesChanged || plan.sourceRootsChanged || fs.isWired(target.top))) fs.withLock(target.top, removeWiring);
    else {
      runStep('hook', () => false, 'hook', 'no gbrain hook');
      runStep('credential', () => false, 'credential wiring', 'no gbrain credential wiring');
    }
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    failures.push(err);
    steps.push({ step: 'hook', status: 'needs_attention', detail: `durability ownership could not be read or updated: ${err.message.slice(0, 120)}` });
  }
  return { steps, failures };
}

function parseSingleQuotedShellArg(line: string, flag: string): string | null {
  const needle = `${flag} '`;
  const start = line.indexOf(needle);
  if (start === -1) return null;
  let i = start + needle.length;
  let out = '';
  while (i < line.length) {
    if (line[i] === "'") {
      if (line.slice(i, i + 4) === "'\\''") {
        out += "'";
        i += 4;
        continue;
      }
      return out;
    }
    out += line[i]!;
    i++;
  }
  return null;
}

export function extractCronWrapperRepoPath(body: string): string | null {
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('exec ') || !trimmed.includes(' sources pull ')) continue;
    return parseSingleQuotedShellArg(trimmed, '--path');
  }
  return null;
}
