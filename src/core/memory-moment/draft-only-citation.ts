/**
 * Owner-direct draft_only correction citations for turn-context assembly.
 * Fail-closed: returns empty outside draft_only mode or outside a verified local owner_direct session.
 * Reserves byte budget ahead of renderWithinBudget and places citations immediately under
 * TURN_CONTEXT_ENVELOPE so lower-priority hot facts and hook tail-truncation never erase active rules.
 */
import type { BrainEngine } from '../engine.ts';
import { getCorrectionModeStrict } from './correction-mode.ts';
import {
  deriveShadowSessionContext,
  hasExplicitSendSignal,
  matchesScopedIdentifier,
  matchRuleRelevanceForShadow,
  whenShown,
} from './shadow-observer.ts';
import { isBlanketSendRule, matchesSingleTargetSendRule } from '../policy/draft-only-narrow.ts';
import { classifyOpenClawSessionKeyClass } from '../context/session-scope.ts';
import { DISPOSITION_STRICTNESS, resolveOwnerDirectRules } from '../facts/scoped-correction-capture.ts';
import { neutralizeForPrompt } from '../think/sanitize.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { PROACTIVE_CONTEXT_VERIFICATION_CUE, TURN_CONTEXT_ENVELOPE } from '../context/turn-context-envelope.ts';

const MAX_DRAFT_ONLY_CORRECTION_LINES = 12;
const MAX_CITATION_CANDIDATE_RULES = 200;
const CORRECTIONS_HEADER = '## Active owner corrections (draft_only)';
const MIN_CITATION_REMAINING_MS = 25;

export interface OwnerTurnSessionContext {
  remote?: boolean;
  sessionKey?: string | null;
  room_key?: string | null;
  senderIsOwner?: boolean | null;
  ownerBrainAllowed?: boolean;
  unauthorized?: boolean;
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

export interface DraftOnlyCorrectionLines {
  lines: string[];
  /** The deadline stopped this arm (config read or rule scan); an empty result then is not a real answer. */
  timedOut: boolean;
}

export async function resolveDraftOnlyCorrectionLines(
  engine: BrainEngine,
  opts: { sourceId: string; project?: string | null; ownerSession?: OwnerTurnSessionContext; deadlineAt?: number },
  prompt: string,
): Promise<DraftOnlyCorrectionLines> {
  if (!opts.ownerSession || !prompt.trim()) return { lines: [], timedOut: false };
  const remainingBeforeMode = opts.deadlineAt !== undefined ? opts.deadlineAt - Date.now() : undefined;
  if (remainingBeforeMode !== undefined && remainingBeforeMode <= MIN_CITATION_REMAINING_MS) return { lines: [], timedOut: true };
  let resolveTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const modeTimeoutMs = remainingBeforeMode !== undefined ? Math.max(10, Math.min(500, remainingBeforeMode)) : undefined;
    const modeRead = await getCorrectionModeStrict(engine, modeTimeoutMs !== undefined ? { timeoutMs: modeTimeoutMs } : {});
    if (!modeRead.ok) return { lines: [], timedOut: modeRead.reason === 'config_read_timeout' };
    if (modeRead.mode !== 'draft_only') return { lines: [], timedOut: false };
    if (opts.ownerSession.senderIsOwner === false) return { lines: [], timedOut: false };
    const trimmedSessionKey = typeof opts.ownerSession.sessionKey === 'string' ? opts.ownerSession.sessionKey.trim() : '';
    if (trimmedSessionKey.length > 0) {
      const keyClass = classifyOpenClawSessionKeyClass(trimmedSessionKey);
      const keyAllowed = keyClass === 'main' || keyClass === 'owner' || (keyClass === 'direct' && opts.ownerSession.senderIsOwner === true);
      if (!keyAllowed) return { lines: [], timedOut: false };
    }
    const session = deriveShadowSessionContext({
      remote: opts.ownerSession.remote,
      sessionKey: trimmedSessionKey || undefined,
      room_key: opts.ownerSession.room_key ?? undefined,
      ownerBrainAllowed: opts.ownerSession.ownerBrainAllowed,
      unauthorized: opts.ownerSession.unauthorized,
    });
    if (session.room_type !== 'owner_direct') return { lines: [], timedOut: false };
    const remainingBeforeResolve = opts.deadlineAt !== undefined ? opts.deadlineAt - Date.now() : undefined;
    if (remainingBeforeResolve !== undefined && remainingBeforeResolve <= MIN_CITATION_REMAINING_MS) return { lines: [], timedOut: true };
    const ac = new AbortController();
    const roomKey = opts.ownerSession.room_key;
    const resolveIn = (source_id: string) => resolveOwnerDirectRules(engine, {
      source_id,
      session,
      max_rules: MAX_CITATION_CANDIDATE_RULES,
      include_unfiltered_entity_and_project: true,
      skip_tenancy_when_no_rules: true,
      ...(remainingBeforeResolve !== undefined ? { signal: ac.signal } : {}),
      ...(roomKey ? { room_key: roomKey } : {}),
      ...(opts.project ? { project_id: opts.project } : {}),
    });
    // The owner's default source holds what he saves without naming one, so his sessions in every source show it.
    const resolvePromise = Promise.all([...new Set([opts.sourceId, 'default'])].map(resolveIn));
    let resolved: Awaited<typeof resolvePromise>;
    if (remainingBeforeResolve !== undefined) {
      const budgetMs = Math.max(10, remainingBeforeResolve);
      const raced = await Promise.race([
        resolvePromise.then((res) => ({ timedOut: false as const, res })),
        new Promise<{ timedOut: true }>((resolve) => {
          resolveTimer = setTimeout(() => {
            ac.abort();
            resolve({ timedOut: true });
          }, budgetMs);
          resolveTimer.unref?.();
        }),
      ]);
      if (raced.timedOut) {
        // silent-read-ok: suppress unhandled rejection if an in-flight DB query settles after deadline
        resolvePromise.catch(() => undefined);
        return { lines: [], timedOut: true };
      }
      resolved = raced.res;
    } else {
      resolved = await resolvePromise;
    }
    const items = resolved.flatMap(r => r.wire.outcome === 'items' ? r.wire.items : [])
      .sort((a, b) => (DISPOSITION_STRICTNESS[b.disposition] ?? 0) - (DISPOSITION_STRICTNESS[a.disposition] ?? 0));
    if (items.length === 0) return { lines: [], timedOut: false };
    const explicitProject = Boolean(opts.project?.trim());
    const promptHasSendSignal = hasExplicitSendSignal(prompt);
    const matched = items
      .filter((item) => {
        if (item.entity_slug && !matchesScopedIdentifier(prompt, item.entity_slug)) return false;
        if (item.project_id && !explicitProject && !matchesScopedIdentifier(prompt, item.project_id)) return false;
        const when = whenShown(item).kind;
        if (when !== 'words' || matchRuleRelevanceForShadow(prompt, item)) return true;
        if (promptHasSendSignal && (item.action_class === 'send' || item.action_class === '*')) {
          const hasScopedSendMatch =
            (Boolean(item.entity_slug) || Boolean(item.project_id)) &&
            (item.action_class === 'send' || (item.action_class === '*' && hasExplicitSendSignal(item.claim)));
          return isBlanketSendRule(item) || hasScopedSendMatch || matchesSingleTargetSendRule(prompt, item);
        }
        return false;
      });
    return { lines: matched.map(
      (item) =>
        `- ${item.action_class === 'guidance' ? '' : `[${item.disposition}] `}${neutralizeForPrompt(item.claim).text} — source: ${neutralizeForPrompt(item.provenance_display).text}`,
    ), timedOut: false };
  } catch (err) { // silent-read-ok: draft_only citation arm degrades silently on transient lookup failure unless capability refusal fires
    rethrowCapabilityRefusal(err);
    return { lines: [], timedOut: false };
  } finally {
    if (resolveTimer) clearTimeout(resolveTimer);
  }
}

function fitCorrectionBlock(lines: readonly string[], maxBlockBytes: number): { block: string; fitted: number } {
  if (lines.length === 0 || maxBlockBytes <= 0) return { block: '', fitted: 0 };
  const kept: string[] = [];
  for (const line of lines.slice(0, MAX_DRAFT_ONLY_CORRECTION_LINES)) {
    const candidate = [CORRECTIONS_HEADER, ...kept, line].join('\n');
    if (byteLen(candidate) <= maxBlockBytes) kept.push(line);
    else break;
  }
  if (kept.length === 0) return { block: '', fitted: 0 };
  if (kept.length < lines.length) {
    for (const n of kept.length > 1 ? [kept.length, kept.length - 1] : [1]) {
      const block = [CORRECTIONS_HEADER, ...kept.slice(0, n), `- ${lines.length - n} more apply to this prompt; gbrain correct explain lists them.`].join('\n');
      if (byteLen(block) <= maxBlockBytes) return { block, fitted: n };
    }
  }
  return { block: [CORRECTIONS_HEADER, ...kept].join('\n'), fitted: kept.length };
}

/**
 * Compute bytes to reserve ahead of renderWithinBudget so lower-priority hot facts and
 * volunteered pages are evicted before active owner corrections. Returns 0 when no rules match.
 */
export function reserveDraftOnlyCorrectionBytes(lines: readonly string[], maxBytes: number): number {
  if (lines.length === 0 || maxBytes <= 0) return 0;
  const envOverhead = byteLen(TURN_CONTEXT_ENVELOPE);
  const protectedCap = Math.max(0, Math.min(maxBytes - envOverhead - 2, Math.max(512, Math.floor(maxBytes * 0.5))));
  if (protectedCap <= 0) return 0;
  const { block } = fitCorrectionBlock(lines, protectedCap);
  if (!block) return 0;
  return byteLen(`\n\n${block}`);
}

/**
 * Insert highest-strictness matched corrections directly beneath TURN_CONTEXT_ENVELOPE (ahead of
 * pointers/volunteered/hot memory and away from hook tail truncation), fitting as many lines as fit.
 */
export function mergeDraftOnlyCorrectionsIntoTurnText(
  lines: readonly string[],
  baseText: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (lines.length === 0) return { text: baseText, truncated: false };
  if (!baseText) {
    const withCueOverhead = byteLen(`${TURN_CONTEXT_ENVELOPE}\n\n\n\n${PROACTIVE_CONTEXT_VERIFICATION_CUE}`);
    const fitWithCue = fitCorrectionBlock(lines, maxBytes - withCueOverhead);
    if (fitWithCue.fitted === lines.length && fitWithCue.block) {
      return {
        text: `${TURN_CONTEXT_ENVELOPE}\n\n${fitWithCue.block}\n\n${PROACTIVE_CONTEXT_VERIFICATION_CUE}`,
        truncated: false,
      };
    }
    const noCueOverhead = byteLen(`${TURN_CONTEXT_ENVELOPE}\n\n`);
    const fitNoCue = fitCorrectionBlock(lines, maxBytes - noCueOverhead);
    if (!fitNoCue.block) return { text: '', truncated: true };
    const withCue = `${TURN_CONTEXT_ENVELOPE}\n\n${fitNoCue.block}\n\n${PROACTIVE_CONTEXT_VERIFICATION_CUE}`;
    const text = byteLen(withCue) <= maxBytes ? withCue : `${TURN_CONTEXT_ENVELOPE}\n\n${fitNoCue.block}`;
    return { text, truncated: fitNoCue.fitted < lines.length };
  }
  const available = maxBytes - byteLen(baseText) - 2;
  const { block, fitted } = fitCorrectionBlock(lines, available);
  if (!block) return { text: baseText, truncated: true };
  if (baseText.startsWith(TURN_CONTEXT_ENVELOPE)) {
    const rest = baseText.slice(TURN_CONTEXT_ENVELOPE.length);
    return {
      text: `${TURN_CONTEXT_ENVELOPE}\n\n${block}${rest}`,
      truncated: fitted < lines.length,
    };
  }
  return { text: `${baseText}\n\n${block}`, truncated: fitted < lines.length };
}

