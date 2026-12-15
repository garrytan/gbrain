/**
 * #9888 / #10236 / #11310: per-source opt-out from provider-based atom extraction.
 * Consolidates legacy `sources.config.extract_atoms = false` under the unified positive
 * `background_chat` rule (src/core/background-chat-policy.ts): a source is eligible only
 * when its row exists, is not archived, has a plain JSON object config, `background_chat`
 * is absent or literal `true`, and `extract_atoms` is not `false` / `"false"`.
 */
import type { BrainEngine } from '../engine.ts';
import type { Check } from '../../commands/doctor.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import {
  checkBackgroundChatSource,
  evaluateBackgroundChatConfig,
  invalidSourceConfigHint,
  type BackgroundChatWithholdReason,
} from '../background-chat-policy.ts';

const SOURCE_ATOM_PERMITTED_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM sources bc_src
   WHERE bc_src.id = p.source_id
     AND bc_src.archived IS NOT TRUE
     AND bc_src.config IS NOT NULL
     AND jsonb_typeof(bc_src.config) = 'object'
     AND (bc_src.config->'background_chat' IS NULL OR bc_src.config->'background_chat' = 'true'::jsonb)
     AND bc_src.config->>'extract_atoms' IS DISTINCT FROM 'false'
)`;

/** The discovery/backlog predicate over `pages p`: keep only pages whose source permits background chat and atom extraction. */
export const SOURCE_ATOM_OPT_OUT_SQL = `AND ${SOURCE_ATOM_PERMITTED_EXISTS_SQL}`;
/** The exact logical negation, for doctor's count of pages the policy keeps out. */
export const SOURCE_ATOM_OPTED_OUT_SQL = `AND NOT ${SOURCE_ATOM_PERMITTED_EXISTS_SQL}`;

export const extractAtomsOffConfig = (config: unknown): boolean => {
  if (typeof config === 'string') {
    try {
      const parsed = JSON.parse(config) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
      return String((parsed as Record<string, unknown>).extract_atoms) === 'false';
    } catch {
      return false;
    }
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return false;
  return String((config as Record<string, unknown>).extract_atoms) === 'false';
};

export interface SourceAtomSkipResult {
  summary: string;
  details: Record<string, unknown>;
}

function backgroundChatSkipResult(sourceId: string, reason: BackgroundChatWithholdReason, error?: string): SourceAtomSkipResult {
  if (reason === 'background_chat_off') {
    return {
      summary: `source ${sourceId} has background_chat off, so nothing was sent`,
      details: { reason: 'source_background_chat_off', source_id: sourceId },
    };
  }
  if (reason === 'invalid_source_config') {
    return {
      summary: `source ${sourceId} has an invalid config shape, so nothing was sent (${invalidSourceConfigHint(sourceId)})`,
      details: { reason: 'invalid_source_config', source_id: sourceId },
    };
  }
  if (reason === 'source_policy_lookup_failed') {
    return {
      summary: `could not read the extract_atoms setting of source ${sourceId}, so nothing was sent`,
      details: { reason: 'source_policy_lookup_failed', source_id: sourceId, ...(error ? { error } : {}) },
    };
  }
  return {
    summary: `source ${sourceId} is unavailable for background chat (${reason}), so nothing was sent`,
    details: { reason, source_id: sourceId },
  };
}

/** Why the phase skips `sourceId`, or null when it runs. Fails closed on missing, archived, invalid, or lookup failure. */
export async function sourceAtomPolicySkip(
  engine: Pick<BrainEngine, 'readSourceRow' | 'readSourceIncarnation'>,
  sourceId: string,
): Promise<SourceAtomSkipResult | null> {
  const verdict = await checkBackgroundChatSource(engine as BrainEngine, sourceId);
  if (!verdict.permitted) return backgroundChatSkipResult(sourceId, verdict.reason, verdict.error);
  try {
    const row = await engine.readSourceRow(sourceId);
    if (!row) return backgroundChatSkipResult(sourceId, 'source_missing');
    if (!extractAtomsOffConfig(row.config)) return null;
    return {
      summary: `source ${sourceId} has extract_atoms off (gbrain sources set-extract-atoms ${sourceId} on includes it)`,
      details: { reason: 'source_extract_atoms_off', source_id: sourceId },
    };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return backgroundChatSkipResult(sourceId, 'source_policy_lookup_failed', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Doctor's `extract_atoms_backlog` with the pages a source opt-out keeps out named apart (`policy_excluded`, by source,
 * inside the caller's source grant), so they never warn or get a drain hint. A failed count says so instead of a zero.
 */
export async function withSourcePolicyNote(engine: BrainEngine, check: Check, sourceIds?: string[]): Promise<Check> {
  const { countExtractAtomsBacklog } = await import('./extract-atoms.ts');
  const excluded: Array<{ source_id: string; backlog: number; reason: 'extract_atoms_off' | 'background_chat_off' | 'invalid_source_config' }> = [];
  try {
    const rows = (await engine.listActiveSourceConfigs())
      .filter(source => !sourceIds || sourceIds.includes(source.id))
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const source of rows) {
      const bg = evaluateBackgroundChatConfig(source.config);
      let reason: 'extract_atoms_off' | 'background_chat_off' | 'invalid_source_config' | null = null;
      if (!bg.ok) reason = bg.reason;
      else if (extractAtomsOffConfig(source.config)) reason = 'extract_atoms_off';
      if (!reason) continue;
      const backlog = await countExtractAtomsBacklog(engine, source.id, { sourcePolicy: 'excluded' });
      if (backlog === null) throw new Error(`could not count source ${source.id}`);
      if (backlog) excluded.push({ source_id: source.id, backlog, reason });
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    const error = err instanceof Error ? err.message : String(err);
    return { ...check, message: `${check.message}; pages in sources with extract_atoms off could not be counted (${error})`, details: { ...check.details, policy_excluded_error: error } };
  }
  if (!excluded.length) return check;
  const total = excluded.reduce((sum, row) => sum + row.backlog, 0);
  const notes: string[] = [];
  const legacy = excluded.filter(row => row.reason === 'extract_atoms_off');
  if (legacy.length) {
    const legacyTotal = legacy.reduce((sum, row) => sum + row.backlog, 0);
    notes.push(`${legacyTotal} page(s) in a source with extract_atoms off are not counted (${legacy.map(row => row.source_id).join(', ')}; gbrain sources set-extract-atoms <id> on includes one)`);
  }
  const bgOff = excluded.filter(row => row.reason === 'background_chat_off');
  if (bgOff.length) {
    const bgTotal = bgOff.reduce((sum, row) => sum + row.backlog, 0);
    notes.push(`${bgTotal} page(s) in a source with background_chat off are not counted (${bgOff.map(row => row.source_id).join(', ')})`);
  }
  const invalid = excluded.filter(row => row.reason === 'invalid_source_config');
  if (invalid.length) {
    const invTotal = invalid.reduce((sum, row) => sum + row.backlog, 0);
    notes.push(`${invTotal} page(s) in a source with invalid source config are withheld (${invalid.map(row => row.source_id).join(', ')}; run gbrain doctor source_config_shape)`);
  }
  return {
    ...check,
    message: `${check.message}; ${notes.join('; ')}`,
    details: {
      ...check.details,
      policy_excluded: total,
      policy_excluded_by_source: excluded.map(({ source_id, backlog }) => ({ source_id, backlog })),
    },
  };
}
