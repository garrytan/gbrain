import './ai/invocation-guard.ts';
import { markAIInvocationRefused, withScopedAIInvocationPreflight } from './ai/invocation-guard-scope.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import type { BrainEngine } from './engine.ts';

export type BackgroundChatWithholdReason =
  | 'background_chat_off'
  | 'source_missing'
  | 'source_archived'
  | 'source_incarnation_mismatch'
  | 'invalid_source_config'
  | 'source_policy_lookup_failed';
export type BackgroundChatSourceRef = string | { sourceId: string; expectedIncarnation?: string | null };
export type BackgroundChatVerdict =
  | { permitted: true; sourceId: string; rawState: 'on'; incarnation?: string | null }
  | { permitted: false; sourceId: string; reason: BackgroundChatWithholdReason; error?: string };
type Withheld = Extract<BackgroundChatVerdict, { permitted: false }>;
type PinnedSource = { sourceId: string; expectedIncarnation: string };

export function evaluateBackgroundChatConfig(config: unknown):
  { ok: true; state: 'on' } | { ok: false; reason: 'background_chat_off' | 'invalid_source_config' } {
  if (typeof config === 'object' && config !== null && !Array.isArray(config)) {
    const value = (config as Record<string, unknown>).background_chat;
    if (!Object.hasOwn(config, 'background_chat') || value === true) return { ok: true, state: 'on' };
    if (value === false) return { ok: false, reason: 'background_chat_off' };
  }
  return { ok: false, reason: 'invalid_source_config' };
}

export function backgroundChatPermittedSql(sourceIdExpr: string): string {
  if (!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/i.test(sourceIdExpr)) {
    throw new Error('Expected a source id column or qualified column');
  }
  return `EXISTS (
    SELECT 1 FROM sources bc_src
     WHERE bc_src.id = ${sourceIdExpr}
       AND bc_src.archived IS NOT TRUE
       AND bc_src.config IS NOT NULL
       AND jsonb_typeof(bc_src.config) = 'object'
       AND (bc_src.config->'background_chat' IS NULL OR bc_src.config->'background_chat' = 'true'::jsonb)
  )`;
}

export function invalidSourceConfigHint(sourceId: string): string {
  return `Source ${sourceId} needs a JSON object config with background_chat absent or boolean. Run gbrain doctor (source_config_shape).`;
}

export function isExplicitBackgroundChatOptOut(reason: BackgroundChatWithholdReason | 'no_permitted_sources'): boolean {
  return reason === 'background_chat_off' || reason === 'source_missing' ||
    reason === 'source_archived' || reason === 'source_incarnation_mismatch' ||
    reason === 'no_permitted_sources';
}

function lookupFailure(error: unknown): string {
  rethrowCapabilityRefusal(error);
  return error instanceof Error ? error.message : String(error);
}

function rowWithheld(row: { id: string; config: unknown; archived: boolean }): Withheld | undefined {
  if (row.archived) return { permitted: false, sourceId: row.id, reason: 'source_archived' };
  const state = evaluateBackgroundChatConfig(row.config);
  if (!state.ok) return { permitted: false, sourceId: row.id, reason: state.reason };
}

export async function checkBackgroundChatSource(engine: BrainEngine, ref: BackgroundChatSourceRef): Promise<BackgroundChatVerdict> {
  const sourceId = typeof ref === 'string' ? ref : ref.sourceId;
  try {
    const row = await engine.readSourceRow(sourceId);
    if (!row) return { permitted: false, sourceId, reason: 'source_missing' };
    const withheld = rowWithheld(row);
    if (withheld) return withheld;
    const current = await engine.readSourceIncarnation(sourceId);
    if (!current) return { permitted: false, sourceId, reason: 'source_missing' };
    if (typeof ref !== 'string' && ref.expectedIncarnation != null && current.incarnation !== ref.expectedIncarnation) {
      return { permitted: false, sourceId, reason: 'source_incarnation_mismatch' };
    }
    const state = evaluateBackgroundChatConfig(current.config);
    if (!state.ok) return { permitted: false, sourceId, reason: state.reason };
    return { permitted: true, sourceId, rawState: 'on', incarnation: current.incarnation };
  } catch (err) {
    return { permitted: false, sourceId, reason: 'source_policy_lookup_failed', error: lookupFailure(err) };
  }
}

export async function checkBackgroundChatSources(engine: BrainEngine, refs: readonly BackgroundChatSourceRef[]):
  Promise<{ permitted: string[]; withheld: Withheld[] }> {
  const pins = new Map<string, Set<string>>();
  for (const ref of refs) {
    const id = typeof ref === 'string' ? ref : ref.sourceId;
    if (!pins.has(id)) pins.set(id, new Set());
    if (typeof ref !== 'string' && ref.expectedIncarnation != null) pins.get(id)!.add(ref.expectedIncarnation);
  }
  const permitted: string[] = [];
  const withheld: Withheld[] = [];
  for (const [sourceId, expected] of pins) {
    const verdict = await checkBackgroundChatSource(engine, sourceId);
    if (!verdict.permitted) withheld.push(verdict);
    else if ([...expected].some(pin => pin !== verdict.incarnation)) {
      withheld.push({ permitted: false, sourceId, reason: 'source_incarnation_mismatch' });
    } else permitted.push(sourceId);
  }
  return { permitted, withheld };
}

export async function listPermittedBackgroundChatSources(engine: BrainEngine): Promise<
  { ok: true; sourceIds: string[]; excluded: Withheld[] } | { ok: false; error: string }
> {
  try {
    const sourceIds: string[] = [];
    const excluded: Withheld[] = [];
    for (const row of await engine.listActiveSourceConfigs()) {
      const denied = rowWithheld(row);
      if (denied) excluded.push(denied);
      else sourceIds.push(row.id);
    }
    return { ok: true, sourceIds, excluded };
  } catch (err) {
    return { ok: false, error: lookupFailure(err) };
  }
}

export function intersectBackgroundChatScope(scope: { sourceId?: string; sourceIds?: string[] }, permitted: readonly string[]):
  { empty: true; withheldIds: string[] } | { empty: false; sourceIds: string[] } {
  const requested = scope.sourceIds ?? (scope.sourceId === undefined ? permitted : [scope.sourceId]);
  const allowed = new Set(permitted);
  const sourceIds = [...new Set(requested)].filter(id => allowed.has(id));
  return sourceIds.length ? { empty: false, sourceIds } : { empty: true, withheldIds: [...requested] };
}

export async function resolvePageSourceRefs(engine: BrainEngine, pageIds: readonly number[]): Promise<Map<number, PinnedSource>> {
  const refs = new Map<number, PinnedSource>();
  if (!pageIds.length) return refs;
  const rows = await engine.readPageTrustRows({ ids: [...new Set(pageIds)] });
  const sources = new Map<string, PinnedSource>();
  for (const sourceId of new Set(rows.map(row => row.source_id))) {
    const verdict = await checkBackgroundChatSource(engine, sourceId);
    if (verdict.permitted && verdict.incarnation) sources.set(sourceId, { sourceId, expectedIncarnation: verdict.incarnation });
  }
  for (const row of rows) {
    const source = sources.get(row.source_id);
    if (source) refs.set(row.id, source);
  }
  return refs;
}

export class BackgroundChatRefusedError extends Error {
  readonly code = 'source_background_chat_off' as const;

  constructor(
    readonly reason: BackgroundChatWithholdReason | 'no_permitted_sources',
    readonly sourceIds: readonly string[],
    readonly lookupError?: string,
  ) {
    super(`Background chat withheld: ${reason}` +
      (reason === 'invalid_source_config' ? `. ${invalidSourceConfigHint(sourceIds[0]!)}` : ''));
    this.name = 'BackgroundChatRefusedError';
    markAIInvocationRefused(this);
  }
}

export function withBackgroundChatPreflight<T>(
  engine: BrainEngine,
  sources: readonly BackgroundChatSourceRef[] | (() => Iterable<BackgroundChatSourceRef>),
  run: () => Promise<T>,
  opts?: { allowNonBrainOrigin?: boolean },
): Promise<T> {
  return withScopedAIInvocationPreflight(async () => {
    const refs = typeof sources === 'function' ? [...sources()] : sources;
    if (!refs.length) {
      if (opts?.allowNonBrainOrigin) return;
      throw new BackgroundChatRefusedError('no_permitted_sources', []);
    }
    const { withheld } = await checkBackgroundChatSources(engine, refs);
    const first = withheld[0];
    if (first) throw new BackgroundChatRefusedError(first.reason, withheld.map(w => w.sourceId), first.error);
  }, run, { kinds: ['chat', 'decide'] });
}

export { BACKGROUND_CHAT_PRODUCERS, type BackgroundChatPhaseDisposition } from './background-chat-registry.ts';
