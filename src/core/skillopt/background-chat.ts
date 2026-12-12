import { createInvocationSlot } from '../ai/invocation-guard-scope.ts';
import * as path from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { realpathOrResolve, resolvedPrefixContained } from '../path-confine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { NO_SOURCES } from '../source-id.ts';
import {
  BackgroundChatRefusedError,
  checkBackgroundChatSource,
  checkBackgroundChatSources,
  withBackgroundChatPreflight,
  type BackgroundChatSourceRef,
} from '../background-chat-policy.ts';
import { extractSourceRefsFromValue } from '../minions/handlers/subagent-background-chat.ts';
import { loadCheckpoint } from './checkpoint.ts';
import type { SkillOptOpts } from './types.ts';

export interface ActiveSkillOptBackgroundChat {
  readonly engine: BrainEngine;
  readonly enforced: boolean;
  readonly touchedRefs: Map<string, BackgroundChatSourceRef>;
  recordAndVerify(refs: readonly BackgroundChatSourceRef[]): Promise<void>;
}

const skilloptBgScope = createInvocationSlot<ActiveSkillOptBackgroundChat>();

export function currentSkillOptBackgroundChat(): ActiveSkillOptBackgroundChat | undefined {
  return skilloptBgScope.getStore();
}

function refKey(ref: BackgroundChatSourceRef): string {
  return typeof ref === 'string' ? ref : `${ref.sourceId}\0${ref.expectedIncarnation ?? ''}`;
}

function addRef(map: Map<string, BackgroundChatSourceRef>, ref: BackgroundChatSourceRef): void {
  const sourceId = typeof ref === 'string' ? ref : ref.sourceId;
  if (!sourceId || sourceId === NO_SOURCES) return;
  map.set(refKey(ref), ref);
}

function isInsideRoot(filePath: string, rootDir: string): boolean {
  return resolvedPrefixContained(realpathOrResolve(filePath), realpathOrResolve(rootDir), path.sep);
}

/**
 * Resolve every registered brain source whose local checkout contains any of
 * the given SkillOpt input files (`skillFile`, `benchmarkPath`, `heldOutPath`).
 */
export async function resolveSkillOptFileSources(
  engine: BrainEngine,
  filePaths: ReadonlyArray<string | null | undefined>,
): Promise<BackgroundChatSourceRef[]> {
  const candidates = filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
  if (!candidates.length) return [];

  const roots: Array<{ id: string; localPath: string; incarnation?: string }> = [];
  if (typeof engine.listLocalPathSources === 'function') {
    const rows = await engine.listLocalPathSources();
    for (const r of rows) {
      if (r.local_path) {
        const inc = typeof engine.readSourceIncarnation === 'function'
          ? await engine.readSourceIncarnation(r.id)
          : null;
        roots.push({ id: r.id, localPath: r.local_path, ...(inc?.incarnation ? { incarnation: inc.incarnation } : {}) });
      }
    }
  }
  const hasDefaultRoot = roots.some(r => r.id === 'default');
  if (!hasDefaultRoot && typeof engine.getConfig === 'function') {
    let repoPath: string | null = null;
    try {
      repoPath = await engine.getConfig('sync.repo_path');
    } catch (err) {
      rethrowCapabilityRefusal(err);
      throw new BackgroundChatRefusedError('source_policy_lookup_failed', ['default'], err instanceof Error ? err.message : String(err));
    }
    if (repoPath && repoPath.trim()) {
      const inc = typeof engine.readSourceIncarnation === 'function'
        ? await engine.readSourceIncarnation('default')
        : null;
      roots.push({ id: 'default', localPath: repoPath.trim(), ...(inc?.incarnation ? { incarnation: inc.incarnation } : {}) });
    }
  }

  const matched = new Map<string, BackgroundChatSourceRef>();
  for (const file of candidates) {
    for (const root of roots) {
      if (isInsideRoot(file, root.localPath)) {
        addRef(matched, root.incarnation ? { sourceId: root.id, expectedIncarnation: root.incarnation } : root.id);
      }
    }
  }
  return [...matched.values()];
}

/**
 * Enforce unified `background_chat` policy around a SkillOpt run when
 * `opts.enforceBackgroundChat` is true (cycle phase + background job).
 *
 * Checks Turn-0 provenance across `skillFile`, `benchmarkPath`, `heldOutPath`,
 * and any resumed checkpoint before any LLM call; wraps the run in
 * `withBackgroundChatPreflight` (with `allowNonBrainOrigin: true` so bundled
 * zero-tool benchmarks outside any brain source checkout keep running).
 */
export async function runSkillOptWithBackgroundChat<T>(
  opts: SkillOptOpts,
  files: { skillFile: string; benchmarkPath?: string; heldOutPath?: string },
  run: () => Promise<T>,
): Promise<T> {
  if (!opts.enforceBackgroundChat) return run();

  const touchedRefs = new Map<string, BackgroundChatSourceRef>();
  const fileRefs = await resolveSkillOptFileSources(opts.engine, [
    files.skillFile,
    files.benchmarkPath,
    files.heldOutPath,
  ]);
  for (const ref of fileRefs) addRef(touchedRefs, ref);

  if (opts.resumeRunId) {
    const cp = loadCheckpoint(opts.skillsDir, opts.skillName, opts.resumeRunId);
    const cpRecord = cp as unknown as { background_chat_source_refs?: BackgroundChatSourceRef[] } | null;
    if (cpRecord?.background_chat_source_refs) {
      for (const ref of cpRecord.background_chat_source_refs) addRef(touchedRefs, ref);
    }
  }

  if (touchedRefs.size > 0) {
    const check = await checkBackgroundChatSources(opts.engine, [...touchedRefs.values()]);
    const first = check.withheld[0];
    if (first) {
      throw new BackgroundChatRefusedError(first.reason, check.withheld.map(w => w.sourceId), first.error);
    }
  }

  const state: ActiveSkillOptBackgroundChat = {
    engine: opts.engine,
    enforced: true,
    touchedRefs,
    async recordAndVerify(refs: readonly BackgroundChatSourceRef[]) {
      if (!refs.length) return;
      const check = await checkBackgroundChatSources(opts.engine, refs);
      const first = check.withheld[0];
      if (first) throw new BackgroundChatRefusedError(first.reason, check.withheld.map(w => w.sourceId), first.error);
      for (const ref of refs) addRef(touchedRefs, ref);
    },
  };

  return skilloptBgScope.run(state, () =>
    withBackgroundChatPreflight(opts.engine, () => [...touchedRefs.values()], run, { allowNonBrainOrigin: true }),
  );
}

/**
 * Constrain a SkillOpt read tool's OperationContext + params without ever
 * widening its existing read authority. Suppresses incidental search decide,
 * expansion, and cross-modal LLM stages.
 */
export async function constrainSkillOptToolCall(
  engine: BrainEngine,
  baseCtx: OperationContext,
  params: Record<string, unknown>,
  enforceExplicit?: boolean,
): Promise<{ ctx: OperationContext; params: Record<string, unknown> }> {
  const active = currentSkillOptBackgroundChat();
  const enforced = enforceExplicit === true || active?.enforced === true;
  if (!enforced) return { ctx: baseCtx, params };

  const nextParams: Record<string, unknown> = { ...params };
  const record = async (refs: readonly BackgroundChatSourceRef[]) => {
    if (active) await active.recordAndVerify(refs);
    else if (refs.length) {
      const check = await checkBackgroundChatSources(engine, refs);
      const first = check.withheld[0];
      if (first) throw new BackgroundChatRefusedError(first.reason, check.withheld.map(w => w.sourceId), first.error);
    }
  };

  // Explicit per-call source parameters must never read withheld sources or widen scope.
  if (typeof nextParams.source_id === 'string' && nextParams.source_id.trim()) {
    await record([nextParams.source_id.trim()]);
  }
  for (const listKey of ['source_ids', 'sources'] as const) {
    if (Array.isArray(nextParams[listKey])) {
      const raw = (nextParams[listKey] as unknown[]).filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      if (raw.length > 0) {
        const scoped = await checkBackgroundChatSources(engine, raw);
        if (scoped.permitted.length === 0) {
          const first = scoped.withheld[0];
          throw new BackgroundChatRefusedError(
            first?.reason ?? 'no_permitted_sources',
            scoped.withheld.map(w => w.sourceId),
            first?.error,
          );
        }
        nextParams[listKey] = scoped.permitted;
        await record(scoped.permitted);
      }
    }
  }

  // Delegated/remote context: intersect existing auth.allowedSources without widening.
  if (baseCtx.auth?.allowedSources !== undefined) {
    const scoped = await checkBackgroundChatSources(engine, baseCtx.auth.allowedSources);
    const permitted = scoped.permitted;
    if (permitted.length === 0) {
      const first = scoped.withheld[0];
      throw new BackgroundChatRefusedError(
        first?.reason ?? 'no_permitted_sources',
        scoped.withheld.map(w => w.sourceId),
        first?.error,
      );
    }
    const baseSourceId = baseCtx.auth.sourceId ?? baseCtx.sourceId ?? permitted[0]!;
    const sourceId = permitted.includes(baseSourceId) ? baseSourceId : permitted[0]!;
    await record(permitted);
    return {
      ctx: {
        ...baseCtx,
        sourceId,
        suppressBackgroundDecide: true,
        auth: {
          ...baseCtx.auth,
          sourceId,
          allowedSources: permitted,
        },
      },
      params: nextParams,
    };
  }

  // Local context: preserve scalar sourceId (never widen, never set auth).
  const scalarSource = baseCtx.sourceId ?? 'default';
  const check = await checkBackgroundChatSource(engine, scalarSource);
  if (!check.permitted) {
    throw new BackgroundChatRefusedError(check.reason, [scalarSource], check.error);
  }
  await record([scalarSource]);
  return {
    ctx: {
      ...baseCtx,
      sourceId: scalarSource,
      localFederatedSourceIds: undefined,
      suppressBackgroundDecide: true,
    },
    params: nextParams,
  };
}

/** Verify every source_id present in a SkillOpt read tool's output before returning it to the rollout model. */
export async function verifySkillOptToolOutput(
  engine: BrainEngine,
  output: unknown,
  enforceExplicit?: boolean,
): Promise<void> {
  const active = currentSkillOptBackgroundChat();
  const enforced = enforceExplicit === true || active?.enforced === true;
  if (!enforced) return;
  const refs = extractSourceRefsFromValue(output);
  if (!refs.length) return;
  if (active) {
    await active.recordAndVerify(refs);
  } else {
    const check = await checkBackgroundChatSources(engine, refs);
    const first = check.withheld[0];
    if (first) throw new BackgroundChatRefusedError(first.reason, check.withheld.map(w => w.sourceId), first.error);
  }
}
