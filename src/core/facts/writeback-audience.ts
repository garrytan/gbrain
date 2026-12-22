/**
 * Brain-audience classification for the ambient-writeback consent nudge
 * (WP8): personal brains get a one-time relayed ASK to enable
 * `memory.auto_writeback`; company/team/shared brains get silence.
 *
 * DECLARATION BEATS HEURISTICS. The declared axis is the `brain.audience`
 * config key ('personal' | 'shared'), set by the operator, by
 * company-brainify's Phase-5 handoff (shared), or from the bootstrap
 * interview's SURFACE_MULTIUSER answer. The heuristic exists only for
 * undeclared brains and counts people, not clients (GST-3180): the
 * non-automation MCP clients active in the last 30 days that are bound to the
 * same member count once, and a client bound to nobody counts by itself, so
 * 2 members or 3 people read as shared evidence — and
 * `reasons[]` always names what decided, so doctor can surface a
 * misclassification and the one-line fix (`gbrain config set brain.audience
 * personal|shared`).
 *
 * Fail direction: a config read failure → 'unknown' (nudge surfaces stay
 * SILENT — fail-quiet); a usage-heuristic failure with a reachable DB →
 * 'personal' (a plain personal PGLite brain has none of the multi-client
 * infra; missing tables are not evidence of sharing).
 *
 * Suppression (mounts, thin clients, ctx.remote) is the CALLER's job — those
 * are "don't ask here" conditions, not audience classifications.
 *
 * This module never enables anything: classification feeds ask-vs-silence
 * decisions only.
 */

import type { BrainEngine } from '../engine.ts';
import { loadConfigFileOnly, saveConfig, type GBrainConfig } from '../config.ts';
import { getCliOptions } from '../cli-options.ts';
import { readClientOpUsage } from '../mcp-usage.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';

export const BRAIN_AUDIENCE_KEY = 'brain.audience';
/** Internal marker distinguishing an automatic init/setup personal stamp from an explicit operator declaration. */
export const BRAIN_AUDIENCE_ORIGIN_KEY = '_internal.brain.audience_origin';
/** Distinct non-automation clients active in 30d that count as shared evidence. */
export const SHARED_CLIENT_THRESHOLD = 3;

export type BrainAudience = 'personal' | 'shared' | 'unknown';
export interface BrainAudienceResult {
  audience: BrainAudience;
  /** Human-readable evidence, surfaced verbatim by doctor + the config caution. */
  reasons: string[];
  /** Set when 'personal' is a fallback because the client-usage read failed, not evidence: callers that widen access read it as not personal. */
  unproven?: true;
  /** The declared audience is a value gbrain does not know, so 'personal' comes from client usage alone. */
  declared_invalid?: true;
  /** The usage read worked but the read of who holds those credentials failed, so every client counted as unbound. */
  bindings_unread?: true;
}

export interface DeclaredBrainAudience {
  value: 'personal' | 'shared' | null;
  source: 'db' | 'file' | null;
  invalid?: string;
  unreadable?: true;
}

/**
 * Read the declared `brain.audience` value using the same DB-authoritative +
 * host-brain file-mirror precedence as `classifyBrainAudience`.
 */
type BrainConfigMirror = { audience?: string; audience_auto?: boolean };

/** True when config.json's brain.audience was auto-stamped by solo init/setup (not operator-set). */
export function isAutoStampedAudience(cfg: GBrainConfig | null | undefined): boolean {
  return (cfg?.brain as BrainConfigMirror | undefined)?.audience_auto === true;
}

/** Write an explicit brain.audience to config.json and clear any auto-stamp marker. */
export function writeExplicitFileAudience(cfg: GBrainConfig, audience: 'personal' | 'shared'): void {
  const next: BrainConfigMirror = { ...(cfg.brain as BrainConfigMirror | undefined), audience };
  delete next.audience_auto;
  cfg.brain = next;
}

/** Remove brain.audience and any auto-stamp marker from config.json; returns true if anything changed. */
export function clearFileAudience(cfg: GBrainConfig | null | undefined): boolean {
  const b = cfg?.brain as BrainConfigMirror | undefined;
  if (!b || (!('audience' in b) && !('audience_auto' in b))) return false;
  delete b.audience;
  delete b.audience_auto;
  return true;
}

export async function readDeclaredBrainAudience(
  engine: Pick<BrainEngine, 'getConfig'>,
  fileCfg?: GBrainConfig | null,
): Promise<DeclaredBrainAudience> {
  let dbRaw: string | null;
  try {
    dbRaw = await engine.getConfig(BRAIN_AUDIENCE_KEY);
  } catch {
    return { value: null, source: null, unreadable: true };
  }
  let resolvedFileCfg: GBrainConfig | null = fileCfg ?? null;
  let fileRaw: string | null = null;
  try {
    if (resolveBrainId(getCliOptions().brain) === HOST_BRAIN_ID) {
      if (fileCfg === undefined) {
        try {
          resolvedFileCfg = loadConfigFileOnly();
        } catch { // silent-read-ok: missing or unreadable config file falls back to DB declaration
        }
      }
      fileRaw = resolvedFileCfg?.brain?.audience ?? null;
    }
  } catch { // silent-read-ok: mount resolution failed — the mirror is not this brain's voice
  }
  const dbNorm = dbRaw == null ? '' : dbRaw.trim().toLowerCase();
  const fileNorm = fileRaw == null ? '' : fileRaw.trim().toLowerCase();
  // Automatic init/setup 'personal' stamps yield both to an explicit later file-plane 'shared'
  // (e.g. bootstrap SURFACE_MULTIUSER=shared) and to multi-user topology (access.serves='several');
  // transient DB read failures while checking origin or topology fail closed (unreadable).
  if (dbNorm === 'personal') {
    let origin: string | null;
    try {
      origin = await engine.getConfig(BRAIN_AUDIENCE_ORIGIN_KEY);
    } catch {
      return { value: null, source: null, unreadable: true };
    }
    if (origin?.trim().toLowerCase() === 'auto') {
      if (fileNorm === 'shared' && !isAutoStampedAudience(resolvedFileCfg)) {
        return { value: 'shared', source: 'file' };
      }
      let serves: string | null;
      try {
        serves = await engine.getConfig('access.serves');
      } catch {
        return { value: null, source: null, unreadable: true };
      }
      if (serves?.trim().toLowerCase() === 'several') {
        return { value: null, source: null };
      }
    }
  } else if (dbRaw == null && fileNorm === 'personal' && isAutoStampedAudience(resolvedFileCfg)) {
    let serves: string | null;
    try {
      serves = await engine.getConfig('access.serves');
    } catch {
      return { value: null, source: null, unreadable: true };
    }
    if (serves?.trim().toLowerCase() === 'several') {
      return { value: null, source: null };
    }
  }
  const source: 'db' | 'file' | null = dbRaw != null ? 'db' : fileRaw != null ? 'file' : null;
  const raw = dbRaw ?? fileRaw;
  const d = raw == null ? '' : raw.trim().toLowerCase();
  if (d === 'shared' || d === 'personal') return { value: d, source };
  return { value: null, source: null, ...(d ? { invalid: d } : {}) };
}

async function tryInsertAutoPersonal(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>): Promise<boolean> {
  const full = engine as Partial<BrainEngine>;
  if (typeof full.transaction === 'function' && typeof full.executeRaw === 'function') {
    return full.transaction(async (tx) => {
      const serves = (await tx.getConfig('access.serves'))?.trim().toLowerCase();
      if (serves === 'several') return false;
      const inserted = await tx.executeRaw<{ key: string }>(
        'INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key',
        [BRAIN_AUDIENCE_KEY, 'personal'],
      );
      if (inserted.length === 0) return false;
      await tx.setConfig(BRAIN_AUDIENCE_ORIGIN_KEY, 'auto');
      return true;
    });
  }
  await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
  await engine.setConfig(BRAIN_AUDIENCE_ORIGIN_KEY, 'auto');
  return true;
}

/**
 * #11372: Explicitly stamp `brain.audience=personal` during fresh solo init
 * (set-if-unset on both DB and file planes, tagged as automatic origin) so
 * keyless default-on archiving survives >=3 MCP clients while never overwriting
 * an explicit declaration, never stamping a multi-user setup, and still yielding
 * to a subsequent explicit bootstrap `SURFACE_MULTIUSER=shared` answer.
 */
const SHARED_INIT_SCHEMA_PACKS = new Set(['company-brain', 'company', 'team', 'org']);

function isMountedOrSharedInitTarget(opts: { schemaPack?: string | null; brainId?: string | null }): boolean {
  const pack = opts.schemaPack?.trim().toLowerCase();
  if (pack && SHARED_INIT_SCHEMA_PACKS.has(pack)) return true;
  if (opts.brainId !== undefined && opts.brainId !== null) return opts.brainId !== HOST_BRAIN_ID;

  try {
    return resolveBrainId(getCliOptions().brain) !== HOST_BRAIN_ID;
  } catch { // silent-read-ok: fail closed — do not stamp personal when mount routing is broken/ambiguous
    return true;
  }
}

export async function ensureSoloDeclaredAudience(
  engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>,
  config: GBrainConfig,
  opts: { fresh: boolean; skip?: boolean; schemaPack?: string | null; brainId?: string | null },
): Promise<boolean> {
  if (opts.skip || !opts.fresh) return false;
  if (isMountedOrSharedInitTarget(opts)) return false;
  const existingFile = config.brain?.audience?.trim().toLowerCase();
  if (existingFile === 'personal' || existingFile === 'shared') return false;
  const existingDb = (await engine.getConfig(BRAIN_AUDIENCE_KEY))?.trim().toLowerCase();
  if (existingDb === 'personal' || existingDb === 'shared') return false;
  const serves = (await engine.getConfig('access.serves'))?.trim().toLowerCase();
  if (serves === 'several') return false;
  if (!(await tryInsertAutoPersonal(engine))) return false;
  config.brain = { ...(config.brain as BrainConfigMirror | undefined), audience: 'personal', audience_auto: true } as GBrainConfig['brain'];
  return true;
}

/**
 * #11372: atomic setup-time auto-stamp on an existing undeclared local brain.
 * Writes brain.audience=personal with auto-origin markers ONLY if undeclared on
 * both planes, access.serves !== 'several', and the usage heuristic reads personal.
 */
export async function applySetupAutoAudience(engine: BrainEngine, cfg: GBrainConfig, hostPlane: boolean): Promise<boolean> {
  const decl = await readDeclaredBrainAudience(engine, hostPlane ? cfg : null);
  if (decl.unreadable || decl.value !== null || decl.invalid) return false;
  const serves = (await engine.getConfig('access.serves'))?.trim().toLowerCase();
  if (serves === 'several') return false;
  const inferred = await classifyBrainAudience(engine, hostPlane ? cfg : null);
  if (inferred.audience !== 'personal' || inferred.unproven) return false;
  if (!(await tryInsertAutoPersonal(engine))) return false;
  if (hostPlane) {
    cfg.brain = { ...(cfg.brain as BrainConfigMirror | undefined), audience: 'personal', audience_auto: true } as GBrainConfig['brain'];
    saveConfig(cfg);
  }
  return true;
}

/**
 * #11372: when converting a solo brain to multi-user (--serves several / team / household),
 * clear an automatic init/setup personal stamp while preserving explicit operator declarations.
 */
export async function clearAutoStampedAudience(engine: BrainEngine, cfg: GBrainConfig | null, hostPlane: boolean): Promise<boolean> {
  const origin = (await engine.getConfig(BRAIN_AUDIENCE_ORIGIN_KEY))?.trim().toLowerCase();
  const dbVal = (await engine.getConfig(BRAIN_AUDIENCE_KEY))?.trim().toLowerCase();
  const fileAuto = hostPlane && isAutoStampedAudience(cfg);
  if (origin !== 'auto' && !fileAuto) return false;
  let cleared = false;
  if (origin === 'auto' && dbVal === 'personal') {
    await engine.unsetConfig(BRAIN_AUDIENCE_KEY);
    await engine.unsetConfig(BRAIN_AUDIENCE_ORIGIN_KEY);
    cleared = true;
  } else if (origin === 'auto') {
    await engine.unsetConfig(BRAIN_AUDIENCE_ORIGIN_KEY);
  }
  if (fileAuto && cfg && clearFileAudience(cfg)) {
    saveConfig(cfg);
    cleared = true;
  }
  return cleared;
}

export async function classifyBrainAudience(
  engine: BrainEngine,
  fileCfg?: GBrainConfig | null,
): Promise<BrainAudienceResult> {
  const decl = await readDeclaredBrainAudience(engine, fileCfg);
  if (decl.unreadable) {
    return { audience: 'unknown', reasons: ['brain.audience unreadable (config read failed)'] };
  }
  if (decl.value === 'shared') return { audience: 'shared', reasons: ['declared: brain.audience=shared'] };
  if (decl.value === 'personal') return { audience: 'personal', reasons: ['declared: brain.audience=personal'] };
  const reasons: string[] = [];
  if (decl.invalid) reasons.push(`brain.audience='${decl.invalid}' unrecognized (expected personal|shared) — falling back to the heuristic`);

  try {
    const usage = await readClientOpUsage(engine, { days: 30 });
    const humans = usage.filter((u) => !u.likely_automation);
    const names = humans.map((u) => u.token_name);
    const bindings = names.length === 0 ? [] : await engine.executeRaw<{ name: string; member_id: string | null }>(
      `SELECT name, member_id FROM access_tokens WHERE name = ANY($1::text[]) AND revoked_at IS NULL
       UNION ALL SELECT client_id AS name, member_id FROM oauth_clients WHERE client_id = ANY($1::text[]) AND deleted_at IS NULL`, [names],
    ).catch(() => null);
    const membersOf = new Map<string, Set<string | null>>();
    for (const b of bindings ?? []) membersOf.set(b.name, (membersOf.get(b.name) ?? new Set()).add(b.member_id ?? null));
    const members = new Set<string>();
    let unbound = 0;
    for (const name of names) {
      const found = [...(membersOf.get(name) ?? [])];
      if (found.length === 1 && found[0] !== null) members.add(found[0]);
      else unbound++;
    }
    const people = members.size + unbound;
    const counted = `${people} ${people === 1 ? 'person' : 'people'} (${members.size} member(s), ${unbound} unbound client(s)${bindings === null ? ', member bindings unreadable' : ''})`;
    if (members.size >= 2 || people >= SHARED_CLIENT_THRESHOLD) {
      return {
        audience: 'shared',
        reasons: [
          ...reasons,
          `heuristic: ${humans.length} distinct non-automation MCP clients active in 30d, ${counted} (shared at 2 members or ${SHARED_CLIENT_THRESHOLD} people) — declare the truth with: gbrain config set brain.audience personal|shared`,
        ],
      };
    }
    return {
      audience: 'personal',
      ...(decl.invalid ? { declared_invalid: true as const } : {}),
      ...(bindings === null ? { bindings_unread: true as const } : {}),
      reasons: [...reasons, `no shared declaration; ${humans.length} non-automation client(s) active in 30d, ${counted}`],
    };
  } catch {
    // The declaration read above already proved the DB reachable — a failed
    // usage read here means the multi-client infra isn't there (fresh or
    // pre-OAuth brain), which is itself personal-shaped evidence.
    return { audience: 'personal', unproven: true, reasons: [...reasons, 'no shared declaration; client-usage heuristic unavailable'] };
  }
}
