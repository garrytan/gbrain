import { existingHostIdFor, hostIdFor } from './identity.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { OperationError } from '../ops/contract.ts';
import type { SqlEngine } from './model.ts';
import { readManagedMode, readPersistenceBrain } from './managed-mode.ts';
import { viewedEngine } from './switches.ts';
import { canonicalFilesystemPath, canonicalManagedRoots, checkoutGitMetadata, isRootBrainId, managedRootMarkerFor, recordManagedRoots, registeredManagedRootRecords, supportsVerifiedForeignMarkerRead, verifiedForeignRootEvidence, type ManagedRootRecord, type RegisteredManagedRootRecord } from './root-registry.ts';
import type { BrainEngine } from '../engine.ts';

interface FileCapability { roots: string[]; active: boolean; }
const active = new AsyncLocalStorage<FileCapability>();
const managedRoots = new Map<string, Map<string, string | undefined>>();
const datastoreState = new WeakMap<SqlEngine, { path?: string; suppressConnectRefresh?: boolean }>();
/** What recording the managed roots reads: the persistence brain row, the table probe and the root bindings. */
export type RootsEngine = SqlEngine & Pick<BrainEngine, 'hasPersistenceTable' | 'listManagedRootBindings'>;
/** Mark an engine before connect() to skip connect-time managed-roots/*.json writes while still recording its datastore path. */
export function suppressConnectRootRefresh(engine: SqlEngine): void {
  const key = viewedEngine(engine);
  const existing = datastoreState.get(key);
  datastoreState.set(key, { ...existing, suppressConnectRefresh: true });
}
/** The path is recorded on the engine that connected; a read-through view (the shadow wrapper) asks for the engine it reads through. */
export function managedFilesystemDatastorePath(engine: SqlEngine): string | undefined { return datastoreState.get(viewedEngine(engine))?.path; }
/** Record the selected engine path, never a guessed default from ambient config. */
export async function registerManagedFilesystemEngine(engine: RootsEngine, databasePath?: string): Promise<void> {
  if (!databasePath) return;
  const key = viewedEngine(engine);
  const existing = datastoreState.get(key);
  datastoreState.set(key, { ...existing, path: databasePath });
  if (existing?.suppressConnectRefresh) return;
  if (await engine.hasPersistenceTable('persistence_brain')) await refreshManagedFilesystemRoots(engine, databasePath);
}
function encloses(root: string, path: string): boolean {
  const rel = relative(canonicalFilesystemPath(root), canonicalFilesystemPath(path));
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}
function isTransactionEngine(engine: RootsEngine): boolean {
  return Boolean((viewedEngine(engine) as { _pageTransaction?: boolean })._pageTransaction);
}
export async function refreshManagedFilesystemRoots(engine: RootsEngine, databasePath = datastoreState.get(viewedEngine(engine))?.path, signal?: AbortSignal, opts?: { preserveExistingScope?: boolean }): Promise<void> {
  // Mode and epoch come from one snapshot, so roots are never recorded under the epoch of a concurrent deactivation.
  const brain = await readPersistenceBrain(engine, { signal });
  if (!brain.enabled) { managedRoots.set(brain.brain_id, new Map()); return; }
  // Rows are deduplicated by filesystem identity in recordManagedRoots, never by the stored spelling (#7203).
  // The stored nulls stay nulls: recordManagedRoots reads a null and an absent field alike.
  const rows = await engine.listManagedRootBindings(hostIdFor(engine), signal ? { signal } : undefined) as ManagedRootRecord[];
  signal?.throwIfAborted();
  // #7630: a relative local_path (a legacy ".") names whatever directory gbrain runs from; it is never a managed root.
  const owned = rows.filter(row => isAbsolute(row.local_path));
  if (databasePath) owned.push({ local_path: databasePath, datastore: true });
  // Inside an uncommitted SQL transaction, never narrow an existing on-disk root's scope so a rollback/crash
  // cannot leave weaker protection on disk than SQL holds; callers refresh again after COMMIT.
  const preserveExistingScope = opts?.preserveExistingScope ?? isTransactionEngine(engine);
  const roots = recordManagedRoots(brain.brain_id, owned, brain.mode_epoch == null ? undefined : Number(brain.mode_epoch), { preserveExistingScope });
  managedRoots.set(brain.brain_id, new Map(roots.map(row => [row.local_path, row.source_id])));
}
/**
 * Read-only-safe upgrade refresh for pre-upgrade managed-roots/*.json records lacking relative_path:
 * never mints host.json, refuses if the existing host identity no longer owns any legacy worktree root,
 * avoids disk writes under dryRun, and returns the verified registered root records (or null to fail closed).
 */
export async function refreshVerifiedLegacyManagedRoots(
  engine: RootsEngine,
  legacyRoots: ReadonlySet<string>,
  currentRegistered: ReadonlyArray<RegisteredManagedRootRecord>,
  dryRun: boolean,
  signal?: AbortSignal,
): Promise<RegisteredManagedRootRecord[] | null> {
  if (!legacyRoots.size) return null;
  const hostId = existingHostIdFor(engine);
  if (!hostId) return null;
  if (!(await engine.hasPersistenceTable('persistence_brain'))) return null;
  const brain = await readPersistenceBrain(engine, { signal });
  if (!brain.enabled) return null;
  const rows = await engine.listManagedRootBindings(hostId, signal ? { signal } : undefined) as ManagedRootRecord[];
  if (signal?.aborted) return null;
  const owned = rows.filter(row => isAbsolute(row.local_path));
  const canonical = canonicalManagedRoots(owned);
  const byRoot = new Map(canonical.map(rec => [rec.local_path, rec]));
  for (const root of legacyRoots) {
    const rec = byRoot.get(root);
    if (!rec?.worktree_id) return null;
    if (typeof rec.relative_path !== 'string' && !Array.isArray(rec.relative_paths)) return null;
  }
  if (dryRun) {
    const merged = currentRegistered.map(existing => {
      const key = canonicalFilesystemPath(existing.root);
      const fresh = byRoot.get(key);
      if (!fresh) return existing;
      return {
        ...existing,
        ...(fresh.source_id ? { source_id: fresh.source_id } : {}),
        ...(fresh.worktree_id ? { worktree_id: fresh.worktree_id } : {}),
        ...(typeof fresh.relative_path === 'string' ? { relative_path: fresh.relative_path } : {}),
        ...(Array.isArray(fresh.relative_paths) ? { relative_paths: [...fresh.relative_paths] } : {}),
      };
    });
    const seen = new Set(merged.map(r => canonicalFilesystemPath(r.root)));
    for (const fresh of canonical) {
      if (!seen.has(fresh.local_path)) {
        merged.push({
          root: fresh.local_path,
          ...(fresh.source_id ? { source_id: fresh.source_id } : {}),
          ...(fresh.worktree_id ? { worktree_id: fresh.worktree_id } : {}),
          ...(typeof fresh.relative_path === 'string' ? { relative_path: fresh.relative_path } : {}),
          ...(Array.isArray(fresh.relative_paths) ? { relative_paths: [...fresh.relative_paths] } : {}),
        });
      }
    }
    return merged;
  }
  if (signal?.aborted) return null;
  const databasePath = datastoreState.get(viewedEngine(engine))?.path;
  if (databasePath) owned.push({ local_path: databasePath, datastore: true });
  const roots = recordManagedRoots(brain.brain_id, owned, brain.mode_epoch == null ? undefined : Number(brain.mode_epoch));
  managedRoots.set(brain.brain_id, new Map(roots.map(row => [row.local_path, row.source_id])));
  return registeredManagedRootRecords(false, true);
}
export function hasFilesystemPublication(path: string): boolean {
  const held = active.getStore();
  return held?.active === true && held.roots.some(root => encloses(root, path));
}
export interface ManagedFilesystemRoot { root: string; sourceId?: string; evidence: string }
/** The managed canonical worktree the path is inside (or encloses), with the evidence that marks it. */
export function managedFilesystemRootFor(path: string): ManagedFilesystemRoot | null {
  const related = (root: string) => encloses(root, path) || encloses(path, root);
  const known = [...registeredManagedRootRecords().map(record => ({ root: record.root, sourceId: record.source_id, evidence: 'managed-root registry' })),
    ...[...managedRoots.values()].flatMap(roots => [...roots].map(([root, sourceId]) => ({ root, sourceId, evidence: 'source binding' })))];
  const marker = managedRootMarkerFor(path);
  if (marker) {
    const sourceId = known.find(entry => entry.sourceId && canonicalFilesystemPath(entry.root) === marker.root)?.sourceId;
    return { root: marker.root, evidence: marker.marker, ...(sourceId ? { sourceId } : {}) };
  }
  const match = known.find(entry => related(entry.root));
  return match ? { root: match.root, evidence: match.evidence, ...(match.sourceId ? { sourceId: match.sourceId } : {}) } : null;
}
/** True when the path is inside (or encloses) a managed canonical worktree. */
export function isManagedFilesystemPath(path: string): boolean {
  return managedFilesystemRootFor(path) !== null;
}
export function assertManagedFilesystemWrite(path: string): void {
  const managed = managedFilesystemRootFor(path);
  if (!managed || hasFilesystemPublication(path)) return;
  // #5279: name the root, its source and the evidence, so a stray ownership file is findable.
  const error = new OperationError('writer_coordinator_required',
    `This path belongs to the managed canonical worktree ${managed.root}${managed.sourceId ? ` (source ${managed.sourceId})` : ''}.`,
    staleEnclosingMarker(managed)
      ? `The evidence is ${managed.evidence}, which an older gbrain wrote in a Git directory that only encloses a managed root (#7988, #9430); gbrain no longer writes it there. `
        + 'Deactivation removes it: preview with gbrain sources writer deactivate --dry-run --json, run the printed command after the user agrees, then activate again.'
      : 'Submit the change through the persistence coordinator; check the root with gbrain sources writer status.');
  error.detail = `root=${managed.root} source=${managed.sourceId ?? 'unknown'} evidence=${managed.evidence}`;
  throw error;
}
/** #7988: a Git-metadata marker whose checkout encloses registered roots but tracks none of them. */
export function staleEnclosingMarker(managed: ManagedFilesystemRoot): boolean {
  if (basename(managed.evidence) !== 'gbrain-managed.json') return false;
  const roots = registeredManagedRootRecords().map(record => record.root).filter(root => root !== managed.root && encloses(managed.root, root));
  return roots.length > 0 && roots.every(root => checkoutGitMetadata(root) !== dirname(managed.evidence));
}
/** Invalidate inherited async contexts before the owner releases the kernel lock. */
export async function withFilesystemPublication<T>(roots: string[], fn: () => Promise<T>): Promise<T> {
  const context = { roots: roots.map(root => resolve(root)), active: true };
  return active.run(context, async () => { try { return await fn(); } finally { context.active = false; } });
}
/** The same for one step without a pause, by a caller that holds the folder's lock. */
export function publishFiles<T>(root: string, step: () => T): T {
  const context = { roots: [resolve(root)], active: true };
  return active.run(context, () => { try { return step(); } finally { context.active = false; } });
}
export async function assertLegacyFilesystemWriter(engine: RootsEngine & Partial<Pick<BrainEngine, 'listSourceLocalPaths'>>, path: string,
  opts: { allowForeignManagedRead?: boolean } = {}): Promise<boolean> {
  await refreshManagedFilesystemRoots(engine);
  if (opts.allowForeignManagedRead && !hasFilesystemPublication(path)) {
    if (!managedFilesystemRootFor(path)) return false;
    if (supportsVerifiedForeignMarkerRead()) {
      const overlaps = (root: string) => encloses(root, path) || encloses(path, root);
      const owners: unknown[] = [];
      const overlappedRoots = new Set<string>();
      for (const row of registeredManagedRootRecords(true)) {
        if (overlaps(row.root)) { owners.push(row.brain_id); overlappedRoots.add(row.root); }
      }
      for (const [brainId, roots] of managedRoots) {
        for (const root of roots.keys()) if (overlaps(root)) { owners.push(brainId); overlappedRoots.add(root); }
      }
      const brain = await readPersistenceBrain(engine);
      if (brain.enabled === false && isRootBrainId(brain.brain_id) && typeof engine.listSourceLocalPaths === 'function'
        && !(await engine.listSourceLocalPaths()).some(overlaps)
        && verifiedForeignRootEvidence(path, brain.brain_id, owners, [...overlappedRoots])) return true;
    }
  }
  assertManagedFilesystemWrite(path);
  return false;
}
/**
 * #5362/#6785: the legacy fence writer's refusal for a source's checkout,
 * checked before a lane pays for extraction (a claimed but not activated
 * canonical worktree refuses every fence write with writer_coordinator_required).
 * A managed brain writes through the coordinator and is never refused here.
 */
export async function assertSourceLegacyWriter(engine: RootsEngine, sourceId: string): Promise<void> {
  if (await readManagedMode(engine)) return;
  const [source] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', [sourceId]);
  if (source?.local_path) await assertLegacyFilesystemWriter(engine, source.local_path);
}
