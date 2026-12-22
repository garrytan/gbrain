/**
 * Filesystem persistence for the bounded <= 2 KB Turn-1 continuity snapshot (CF-6).
 *
 * Lives in src/commands/ (outside embeddable src/core/) so core continuity modules
 * stay world-read-free. Stored atomically (0600, dir 0700) under:
 *   <gbrainHome>/integrations/continuity/turn1-envelope.json
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir, type GBrainConfig } from '../core/config.ts';
import { classifyBrainAudience } from '../core/facts/writeback-audience.ts';
import { brainServes, brainShared } from '../core/access/serves.ts';
import { getMember } from '../core/access/members.ts';
import { isMountEngine } from '../core/brain-registry.ts';
import { OWNER_MEMBER_KEY } from '../core/search/private-visibility.ts';
import { withLiveConfigReads } from '../core/config-snapshot.ts';
import type { BrainEngine } from '../core/engine.ts';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { renderContinuityTurn1Block } from '../core/continuity/envelope.ts';
import { getTaskContext } from '../core/continuity/store.ts';
import { readTurn1ContinuityBlockFromFs } from '../core/continuity/turn1-reader.ts';
import {
  CONTINUITY_TURN1_MAX_BYTES,
  CONTINUITY_TURN1_SCHEMA,
  type ContinuityTurn1EnvelopeV1,
  type Turn1SnapshotSyncFn,
} from '../core/continuity/types.ts';

export interface PersistedTurn1Snapshot {
  schema: typeof CONTINUITY_TURN1_SCHEMA;
  owner_id: string;
  source_id: string;
  updated_at: string;
  envelope: ContinuityTurn1EnvelopeV1;
  rendered_block: string;
}

export function continuityTurn1SnapshotPath(gbrainHome: string): string {
  return join(gbrainHome, 'integrations', 'continuity', 'turn1-envelope.json');
}

export function writeContinuityTurn1Snapshot(
  gbrainHome: string,
  input: {
    ownerId: string;
    sourceId: string;
    envelope: ContinuityTurn1EnvelopeV1;
  },
): string {
  const path = continuityTurn1SnapshotPath(gbrainHome);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const renderedBlock = renderContinuityTurn1Block(input.envelope, CONTINUITY_TURN1_MAX_BYTES);
  const snapshot: PersistedTurn1Snapshot = {
    schema: CONTINUITY_TURN1_SCHEMA,
    owner_id: input.ownerId,
    source_id: input.sourceId,
    updated_at: new Date().toISOString(),
    envelope: input.envelope,
    rendered_block: renderedBlock,
  };
  atomicWriteTextFile(path, `${JSON.stringify(snapshot, null, 2)}\n`, { freshMode: 0o600, forceMode: 0o600 });
  return path;
}

export function clearContinuityTurn1Snapshot(gbrainHome: string): void {
  rmSync(continuityTurn1SnapshotPath(gbrainHome), { force: true });
}

export function createTurn1SnapshotSyncer(gbrainHome?: string): Turn1SnapshotSyncFn {
  const home = (gbrainHome && gbrainHome.trim()) || configDir();
  return (snap) => {
    try {
      if (snap.active) {
        writeContinuityTurn1Snapshot(home, {
          ownerId: snap.ownerId,
          sourceId: snap.sourceId,
          envelope: snap.envelope,
        });
      } else {
        clearContinuityTurn1Snapshot(home);
      }
    } catch (err) {
      console.warn(`[continuity] Turn-1 snapshot write skipped (best-effort): ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

/**
 * Whether the brain is confirmed to serve one person: no member besides the owner, access.serves reads one, and a
 * personal audience. Any read that fails or is not understood, an unreadable config.json or credential list included, is a no.
 * With `taskOwner`, that person must also be the task's owner: a task outlives a change of the brain's owner.
 */
async function confirmedOnePerson(engine: BrainEngine, home: string, taskOwner?: string): Promise<boolean> {
  try {
    // Read here for the home's own brain: classifyBrainAudience resolves the brain again, and a mount added meanwhile would hide this file from it. A link that leads nowhere is unreadable, not missing.
    const path = join(home, 'config.json');
    const file = JSON.parse(lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path, 'utf8') : '{}') as GBrainConfig | null;
    if (file === null || typeof file !== 'object' || Array.isArray(file)) return false;
    if ((file.brain?.audience?.trim().toLowerCase() || 'personal') !== 'personal') return false;
    return await withLiveConfigReads(async () => {
      if (await brainShared(engine) || (await brainServes(engine)).serves !== 'one') return false;
      if (taskOwner !== undefined && !(await isBrainOwner(engine, taskOwner))) return false;
      const audience = await classifyBrainAudience(engine, file);
      return audience.audience === 'personal' && !audience.unproven && !audience.declared_invalid && !audience.bindings_unread;
    });
  } catch { // silent-read-ok: an answer that cannot be read is not a confirmation
    return false;
  }
}

/**
 * Whether `taskOwner` is certainly the brain's owner now: the enabled person it names, or the id `owner` on a brain that
 * names none. A member with the id `owner` is never certain, because tasks from before anyone was named have that id too.
 */
async function isBrainOwner(engine: BrainEngine, taskOwner: string): Promise<boolean> {
  const owner = (await withLiveConfigReads(() => engine.getConfig(OWNER_MEMBER_KEY)))?.trim();
  if (taskOwner !== (owner || 'owner')) return false;
  const member = await getMember(engine, taskOwner);
  return owner ? owner !== 'owner' && member?.status === 'enabled' && member.kind === 'person' : !member;
}

let lastSync: Promise<void> = Promise.resolve();

/**
 * The snapshot writer of a server on the home's own brain; for a mounted brain it does nothing. It decides after the
 * task change is committed, and again after it wrote, so a brain that became shared meanwhile keeps no task. Changes
 * are saved in the order they arrive.
 * `unlessChanged` leaves the file alone when it answers true right before the write.
 */
export function onePersonTurn1Syncer(engine: BrainEngine, gbrainHome?: string, unlessChanged?: () => boolean): Turn1SnapshotSyncFn {
  const home = gbrainHome?.trim() || configDir();
  const sync = createTurn1SnapshotSyncer(home);
  return (snap) => lastSync = lastSync.catch(() => {}).then(async () => {
    if (isMountEngine(engine)) return;
    const active = snap.active && await confirmedOnePerson(engine, home, snap.ownerId);
    if (active && unlessChanged?.()) return;
    sync({ ...snap, active });
    if (active && !(await confirmedOnePerson(engine, home, snap.ownerId))) sync({ ...snap, active: false });
  });
}

/** At server start, and after a `gbrain access` command that can change who uses the brain: the saved task is written again from this brain while it serves one person and holds that task as active and that person's, else removed. */
export async function recheckSavedTurn1Task(engine: BrainEngine, gbrainHome?: string): Promise<void> {
  const home = gbrainHome?.trim() || configDir();
  const path = continuityTurn1SnapshotPath(home);
  try {
    if (!existsSync(path) || isMountEngine(engine)) return;
    if (!(await confirmedOnePerson(engine, home))) return clearContinuityTurn1Snapshot(home);
    const text = readFileSync(path, 'utf8');
    const task = await savedTaskHere(engine, text);
    // Another server on this home may save a newer task meanwhile, by its own check.
    const changed = () => !existsSync(path) || readFileSync(path, 'utf8') !== text;
    if (task) await onePersonTurn1Syncer(engine, home, changed)(task);
    else if (!changed()) clearContinuityTurn1Snapshot(home);
  } catch (err) {
    console.warn(`[continuity] The saved active task at ${path} could not be checked; delete that file if several people use this brain: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The task a snapshot names, as this brain holds it now, or null when it does not hold it as active for its owner. */
async function savedTaskHere(engine: BrainEngine, text: string): Promise<Parameters<Turn1SnapshotSyncFn>[0] | null> {
  try {
    const saved = JSON.parse(text) as PersistedTurn1Snapshot;
    if (!saved.envelope.task_id || !(await isBrainOwner(engine, saved.owner_id))) return null;
    const found = await getTaskContext(engine, { remote: false, ownerId: saved.owner_id }, { task_id: saved.envelope.task_id, source_id: saved.source_id });
    if (!found.authorized || found.task.status !== 'active') return null;
    return { ownerId: found.task.owner_id, sourceId: found.task.source_id, envelope: found.turn1_envelope, active: true };
  } catch { // silent-read-ok: a snapshot that cannot be read, or a task this brain cannot confirm, is not kept
    return null;
  }
}

export function readContinuityTurn1BlockFromHome(
  gbrainHome: string | null | undefined,
  opts: { sourceId?: string; ownerId?: string; maxBytes?: number } = {},
): string | null {
  return readTurn1ContinuityBlockFromFs(gbrainHome, { existsSync, readFileSync }, opts);
}

export async function readContinuityTurn1BlockForSession(
  gbrainHome: string | null | undefined,
  resolveSource: () => Promise<string | undefined>,
): Promise<string | null> {
  let sourceId: string | undefined = process.env.GBRAIN_SOURCE?.trim() || undefined;
  if (!sourceId) {
    try {
      const resolved = await resolveSource();
      if (resolved) sourceId = resolved;
    } catch { /* silent-read-ok: fall back to unscoped default when source resolution is unavailable */ }
  }
  return readContinuityTurn1BlockFromHome(gbrainHome, { sourceId });
}
