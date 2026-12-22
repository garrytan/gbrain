/**
 * Filesystem persistence for the bounded <= 2 KB Turn-1 continuity snapshot (CF-6).
 *
 * Lives in src/commands/ (outside embeddable src/core/) so core continuity modules
 * stay world-read-free. Stored atomically (0600, dir 0700) under:
 *   <gbrainHome>/integrations/continuity/turn1-envelope.json
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../core/config.ts';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { renderContinuityTurn1Block } from '../core/continuity/envelope.ts';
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
  const path = continuityTurn1SnapshotPath(gbrainHome);
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch { // silent-read-ok: best-effort cleanup of Turn-1 snapshot on task completion
    return;
  }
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
