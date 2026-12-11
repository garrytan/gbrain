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
import type { GBrainConfig } from '../config.ts';
import { readClientOpUsage } from '../mcp-usage.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';

export const BRAIN_AUDIENCE_KEY = 'brain.audience';
/** Distinct non-automation clients active in 30d that count as shared evidence. */
export const SHARED_CLIENT_THRESHOLD = 3;

export type BrainAudience = 'personal' | 'shared' | 'unknown';
export interface BrainAudienceResult {
  audience: BrainAudience;
  /** Human-readable evidence, surfaced verbatim by doctor + the config caution. */
  reasons: string[];
  /** Set when 'personal' is a fallback because the client-usage read failed, not evidence: callers that widen access read it as not personal. */
  unproven?: true;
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
  let fileRaw: string | null = null;
  try {
    if (resolveBrainId(undefined) === HOST_BRAIN_ID) {
      fileRaw = fileCfg?.brain?.audience ?? null;
    }
  } catch { /* mount resolution failed — the mirror is not this brain's voice */ }
  const source: 'db' | 'file' | null = dbRaw != null ? 'db' : fileRaw != null ? 'file' : null;
  const raw = dbRaw ?? fileRaw;
  const d = raw == null ? '' : raw.trim().toLowerCase();
  if (d === 'shared' || d === 'personal') return { value: d, source };
  return { value: null, source: null, ...(d ? { invalid: d } : {}) };
}

/**
 * #11372: Explicitly stamp `brain.audience=personal` during fresh solo init
 * (set-if-unset on both DB and file planes) so keyless default-on archiving
 * survives >=3 MCP clients while never overwriting an existing declaration or
 * stamping a multi-user setup.
 */
export async function ensureSoloDeclaredAudience(
  engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>,
  config: GBrainConfig,
  opts: { fresh: boolean; skip?: boolean },
): Promise<boolean> {
  if (opts.skip || process.env.GBRAIN_INIT_SKIP_AUDIENCE === '1' || !opts.fresh) return false;
  const existingDb = (await engine.getConfig(BRAIN_AUDIENCE_KEY).catch(() => null))?.trim().toLowerCase();
  const existingFile = config.brain?.audience?.trim().toLowerCase();
  if (existingDb === 'personal' || existingDb === 'shared' || existingFile === 'personal' || existingFile === 'shared') {
    return false;
  }
  const serves = (await engine.getConfig('access.serves').catch(() => null))?.trim().toLowerCase();
  if (serves === 'several') return false;
  await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
  config.brain = { ...(config.brain ?? {}), audience: 'personal' };
  return true;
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
      reasons: [...reasons, `no shared declaration; ${humans.length} non-automation client(s) active in 30d, ${counted}`],
    };
  } catch {
    // The declaration read above already proved the DB reachable — a failed
    // usage read here means the multi-client infra isn't there (fresh or
    // pre-OAuth brain), which is itself personal-shaped evidence.
    return { audience: 'personal', unproven: true, reasons: [...reasons, 'no shared declaration; client-usage heuristic unavailable'] };
  }
}
