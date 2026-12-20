/**
 * Pure, zero-I/O leaf parser for the bounded <= 2 KB Turn-1 continuity
 * snapshot (CF-6). Safe to import from engine-free hooks, OpenClaw's Node-bundled
 * context engine, OpenClaw turn plugin, and Hermes pre_llm_call hooks without
 * introducing filesystem imports inside src/core.
 */
import { dirname, join, resolve } from 'node:path';

export const CONTINUITY_TURN1_LEAF_SCHEMA = 'gbrain.continuity.turn1.v1';
const DOTFILE_SOURCE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function resolveDotfileSourceIdFromFs(
  startDir: string | null | undefined,
  io: { lstatSync(p: string): { isFile(): boolean; isSymbolicLink(): boolean; mode: number }; readFileSync(p: string, enc: 'utf8'): string },
): string | null {
  if (!startDir || typeof startDir !== 'string' || !startDir.trim()) return null;
  let dir = resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    const candidate = join(dir, '.gbrain-source');
    try {
      const st = io.lstatSync(candidate);
      if (st.isFile() && !st.isSymbolicLink() && (st.mode & 0o002) === 0) {
        const line = io.readFileSync(candidate, 'utf8').trim().split('\n')[0]?.trim() ?? '';
        if (DOTFILE_SOURCE_ID_RE.test(line)) return line;
      }
    } catch { // silent-read-ok: missing or unreadable .gbrain-source falls through to ancestor walk
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
export const CONTINUITY_TURN1_LEAF_MAX_BYTES = 2048;

function clampUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 3) return '';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes - 3) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}...`;
}

export function continuityTurn1SnapshotCandidatePaths(gbrainHome: string | null | undefined): string[] {
  if (!gbrainHome || typeof gbrainHome !== 'string') return [];
  return [
    join(gbrainHome, 'integrations', 'continuity', 'turn1-envelope.json'),
    join(gbrainHome, '.gbrain', 'integrations', 'continuity', 'turn1-envelope.json'),
  ];
}

export function parseTurn1ContinuitySnapshotBlock(
  rawJson: string | null | undefined,
  opts: { sourceId?: string; ownerId?: string; maxBytes?: number } = {},
): string | null {
  if (!rawJson || typeof rawJson !== 'string') return null;
  try {
    const parsed = JSON.parse(rawJson) as {
      schema?: unknown;
      owner_id?: unknown;
      source_id?: unknown;
      envelope?: { status?: unknown };
      rendered_block?: unknown;
    };
    if (!parsed || parsed.schema !== CONTINUITY_TURN1_LEAF_SCHEMA) return null;
    if (parsed.envelope?.status !== 'active') return null;
    if (opts.ownerId && parsed.owner_id !== opts.ownerId) return null;
    if (opts.sourceId && parsed.source_id !== opts.sourceId) return null;
    if (typeof parsed.rendered_block !== 'string' || parsed.rendered_block.trim().length === 0) return null;
    const cap = Math.max(256, Math.min(opts.maxBytes ?? CONTINUITY_TURN1_LEAF_MAX_BYTES, CONTINUITY_TURN1_LEAF_MAX_BYTES));
    return clampUtf8(parsed.rendered_block, cap);
  } catch { // silent-read-ok: corrupt or partial Turn-1 snapshot falls back to server-side task_context CAS
    return null;
  }
}

export function readTurn1ContinuityBlockFromFs(
  gbrainHome: string | null | undefined,
  io: { existsSync(p: string): boolean; readFileSync(p: string, enc: 'utf8'): string },
  opts: { sourceId?: string; ownerId?: string; maxBytes?: number } = {},
): string | null {
  for (const candidate of continuityTurn1SnapshotCandidatePaths(gbrainHome)) {
    if (!io.existsSync(candidate)) continue;
    try {
      return parseTurn1ContinuitySnapshotBlock(io.readFileSync(candidate, 'utf8'), opts);
    } catch { // silent-read-ok: unreadable Turn-1 snapshot falls back to server-side task_context CAS
      return null;
    }
  }
  return null;
}
