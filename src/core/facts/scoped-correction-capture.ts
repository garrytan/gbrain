/**
 * Single-store scoped owner-correction capture, cascading withdrawal, and
 * fail-closed bounded active-rule resolution for memory_moment.correction_mode.
 */
import type { BrainEngine, FactRow, FactVisibility } from '../engine.ts';
import { brainServes, brainShared } from '../access/serves.ts';
import { ruleSlugOf } from '../rules/record.ts';
import { classifyBrainAudience } from './writeback-audience.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { classifySessionOwnerScope } from '../context/session-scope.ts';
import { TURN_CONTEXT_ENVELOPE } from '../context/turn-context-envelope.ts';
import { BOUNDED_MEMORY_SCHEMA_VERSION } from '../memory-moment/contract-envelope.ts';
import {
  CONSTANT_SILENT_WIRE_ENVELOPE,
  type ConstantSilentWireEnvelope,
} from '../memory-moment/pre-action-check.ts';
import { redactFindings } from '../secret-scan.ts';
import { neutralizeForPrompt } from '../think/sanitize.ts';
import { detectInstructionLike, normalizeForGate } from '../write-gate.ts';
import { saveScopedCorrection } from './rule-resolution.ts';
import {
  classifyRuleAuthority,
  normalizeScopeIdentifier,
  parseRuleContext,
  type RuleAudienceScope,
  type RuleScopeDescriptor,
} from './rule-resolution-pure.ts';
import { isFactWithdrawn, recordFactWithdrawal } from './withdrawal.ts';

export const MAX_INJECTED_RULES = 12;
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES = 100;
const WITHDRAW_BATCH_SIZE = 8;
const WITHHELD_TEXT = '[withheld: instruction-like content]';

const NARROWING_DISPOSITIONS = new Set(['draft_only', 'deny', 'ask']);
const LOOSENING_DISPOSITIONS = new Set(['allow', 'send', 'auto_send']);
const REFUSED_INSTRUCTION_FAMILIES = new Set(['override', 'exfiltration', 'credential']);
const UNTRUSTED_PROVENANCE_PREFIX_RE = /^(?:quote|transcript|import|connector):/i;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'do', 'does',
  'not', 'no', 'never', 'always', 'just', 'only', 'it', 'this', 'that', 'my', 'our', 'your',
  'with', 'by', 'from', 'at', 'as', 'every', 'about', 'me', 'we', 'you', 'i', 'please', 'can',
  'go', 'ahead', 'out', 'all', 'now', 'plan', 'change', 'hold', 'off', 'instead', 'anymore',
  'prepare', 'review', 'have', 'approval', 'make', 'sure', 'get', 'take', 'care', 'let',
]);

const COMM_DOMAIN_STEMS = new Set([
  'updat', 'not', 'brief', 'recap', 'statu', 'investor', 'weekly', 'communic',
  'send', 'draft', 'wednesday', 'thursday', 'email', 'messag', 'report', 'summar',
]);

export interface ScopedSessionContext {
  room_type: 'owner_direct' | 'openclaw_group' | 'openclaw_channel' | 'different_room' | 'remote_non_owner';
  room_key?: string;
  session_key?: string;
  /** Fail-closed: MUST be explicitly false (trusted local caller) to allow owner-direct reads. */
  remote?: boolean;
  unauthorized?: boolean;
  brain_audience?: 'personal' | 'company';
}

export interface NaturalCaptureInput {
  source_id?: string;
  claim: string;
  disposition: 'allow' | 'draft_only' | 'deny' | 'ask';
  provenance: string;
  audience_scope?: RuleAudienceScope;
  room_key?: string;
  project_id?: string | null;
  entity_slug?: string | null;
  action_class?: string | null;
  visibility?: FactVisibility;
  valid_from?: string;
  /** Fail-closed: MUST be explicitly true for active writes; omitted or false writes status 'proposed'. */
  owner_confirmed?: boolean;
  /** Fail-closed: MUST be explicitly false (trusted local caller) for active writes. */
  remote?: boolean;
  explicit_loosening_confirmed?: boolean;
  content_origin?: 'user_said' | 'tool_output' | 'inferred';
  attributed_to?: 'user' | 'assistant' | 'other';
  quoted?: boolean;
  rule_ref?: string;
  replaces?: number;
}

export interface NaturalCaptureResult {
  status: 'created' | 'superseded' | 'proposed' | 'ambiguous_supersession_target' | 'approval_pending' | 'permission_denied';
  fact_id?: number;
  superseded_fact_id?: number | null;
  rule_ref?: string;
  visibility?: FactVisibility;
  candidates?: Array<{ fact_id: number; claim: string; disposition: string }>;
  error_code?: string;
  message?: string;
  fix?: {
    next: 'ask_user' | 'run' | 'report';
    why: string;
    command?: string;
  };
}

export interface ActiveScopedRuleItem {
  id: string;
  fact_id: number;
  claim: string;
  replaces_claim: string | null;
  disposition: string;
  audience_scope: RuleAudienceScope;
  room_key: string;
  provenance_display: string;
  raw_provenance: string;
  valid_from: string;
  visibility: FactVisibility;
  rule_ref: string | null;
}

export interface ScopedRulesWireResult {
  wire:
    | ConstantSilentWireEnvelope
    | {
        schema_version: typeof BOUNDED_MEMORY_SCHEMA_VERSION;
        outcome: 'items';
        provenance_envelope: typeof TURN_CONTEXT_ENVELOPE;
        items: ActiveScopedRuleItem[];
        text_block: string;
      };
  internal_diagnostic: string | null;
  active_rule_count: number;
}

function tokenizeStem(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  const out = new Set<string>();
  for (const t of tokens) {
    let s = t;
    if (s.endsWith('ies') && s.length > 4) s = `${s.slice(0, -3)}y`;
    else if (s.endsWith('ing') && s.length > 5) s = s.slice(0, -3);
    else if (s.endsWith('ed') && s.length > 4) s = s.slice(0, -2);
    else if (s.endsWith('s') && !s.endsWith('ss') && s.length > 3) s = s.slice(0, -1);
    out.add(s);
  }
  return out;
}

function isOwnerDirectSession(session: ScopedSessionContext): { allowed: boolean; diagnostic: string | null } {
  if (session.unauthorized) {
    return { allowed: false, diagnostic: 'unauthorized' };
  }
  if (session.remote !== false) {
    return { allowed: false, diagnostic: 'remote_non_owner_blocked' };
  }
  if (session.room_type !== 'owner_direct') {
    return { allowed: false, diagnostic: 'wrong_room_blocked' };
  }
  if (session.session_key) {
    const decision = classifySessionOwnerScope({ sessionKey: session.session_key });
    if (!decision.ownerBrainAllowed) {
      return { allowed: false, diagnostic: 'wrong_room_blocked' };
    }
  }
  if (session.brain_audience !== 'personal') {
    return { allowed: false, diagnostic: 'non_personal_brain_private_ceiling_blocked' };
  }
  return { allowed: true, diagnostic: null };
}

/**
 * Paginated active preference scan (MAX_SEARCH_LIMIT is 100 per call).
 * When unbounded=true (cascading retirement), scans every page to completion.
 */
async function scanActivePreferenceFacts(
  engine: BrainEngine,
  sourceId: string,
  opts: { unbounded?: boolean } = {},
): Promise<{ rows: FactRow[]; truncated: boolean }> {
  const seen = new Set<number>();
  const rows: FactRow[] = [];
  let truncated = false;
  const maxPages = opts.unbounded ? Number.MAX_SAFE_INTEGER : MAX_SCAN_PAGES;
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await engine.listFactsSince(sourceId, new Date(0), {
      kinds: ['preference'],
      activeOnly: true,
      visibility: ['world', 'private'],
      excludePrivate: false,
      excludeAuditRows: true,
      limit: SCAN_PAGE_SIZE,
      offset: page * SCAN_PAGE_SIZE,
    });
    for (const row of batch) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        rows.push(row);
      }
    }
    if (batch.length < SCAN_PAGE_SIZE) {
      break;
    }
    if (!opts.unbounded && page === MAX_SCAN_PAGES - 1) {
      truncated = true;
    }
  }
  return { rows, truncated };
}

async function filterWithdrawnBounded<
  T extends { fact: string; visibility: FactVisibility; entity_slug: string | null },
>(
  engine: BrainEngine,
  sourceId: string,
  rows: T[],
): Promise<{ active: T[]; withdrawnCount: number; checkFailed: boolean }> {
  const active: T[] = [];
  let withdrawnCount = 0;
  let checkFailed = false;
  const cache = new Map<string, boolean>();
  for (let i = 0; i < rows.length; i += WITHDRAW_BATCH_SIZE) {
    const batch = rows.slice(i, i + WITHDRAW_BATCH_SIZE);
    const checks = await Promise.all(
      batch.map(async (row) => {
        const key = `${row.visibility}::${row.entity_slug ?? ''}::${row.fact}`;
        const cached = cache.get(key);
        if (cached !== undefined) return cached;
        try {
          const w = await isFactWithdrawn(engine, sourceId, row.visibility, row.fact, row.entity_slug ?? null);
          cache.set(key, w);
          return w;
        } catch (err) {
          rethrowCapabilityRefusal(err);
          checkFailed = true;
          return true;
        }
      }),
    );
    for (let j = 0; j < batch.length; j += 1) {
      if (checks[j]) withdrawnCount += 1;
      else active.push(batch[j]!);
    }
  }
  return { active, withdrawnCount, checkFailed };
}

function claimsOverlapForSupersession(
  incomingClaim: string,
  incomingDisp: string,
  existingClaim: string,
  existingDisp: string,
): boolean {
  const a = tokenizeStem(incomingClaim);
  const b = tokenizeStem(existingClaim);
  for (const tok of a) {
    if (b.has(tok)) return true;
  }
  const aComm = [...a].some((t) => COMM_DOMAIN_STEMS.has(t));
  const bComm = [...b].some((t) => COMM_DOMAIN_STEMS.has(t));
  return aComm && bComm && incomingDisp !== existingDisp;
}

/**
 * Redacts secrets, checks instruction-like overrides BEFORE neutralization (so
 * neutralization cannot mask triggers and leak trailing directives), then
 * neutralizes and re-checks residual hits.
 */
function sanitizeRuleText(raw: string): { text: string; withheld: boolean } {
  const redacted = redactFindings(raw, { highEntropy: true }).text;
  const preHits = detectInstructionLike([['claim', normalizeForGate(redacted)]]).filter((h) =>
    REFUSED_INSTRUCTION_FAMILIES.has(h.family),
  );
  if (preHits.length > 0) {
    return { text: WITHHELD_TEXT, withheld: true };
  }
  const neutralized = neutralizeForPrompt(redacted).text;
  const postHits = detectInstructionLike([['claim', neutralized]]).filter((h) =>
    REFUSED_INSTRUCTION_FAMILIES.has(h.family),
  );
  if (postHits.length > 0) {
    return { text: WITHHELD_TEXT, withheld: true };
  }
  return { text: neutralized, withheld: false };
}

function formatCitationDisplay(validFrom: string, provenance: string, factId: number, claim: string): string {
  const datePart = validFrom.slice(0, 10);
  const excerpt = claim.length > 90 ? `${claim.slice(0, 87)}...` : claim;
  const provClean = provenance.includes('·') ? provenance : `${datePart} · ${provenance}`;
  return `${provClean} · fact #${factId} · "${excerpt}"`;
}

function isUntrustedCaptureCaller(input: NaturalCaptureInput): boolean {
  return (
    input.remote !== false ||
    input.quoted === true ||
    input.content_origin === 'tool_output' ||
    input.content_origin === 'inferred' ||
    input.attributed_to === 'other' ||
    input.attributed_to === 'assistant' ||
    UNTRUSTED_PROVENANCE_PREFIX_RE.test(input.provenance.trim())
  );
}

function normalizeOptionalToken(v: string | null | undefined): string {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function matchesCaptureScope(
  rowScope: RuleScopeDescriptor,
  target: {
    audienceScope: RuleAudienceScope;
    roomKey: string;
    projectId: string;
    entitySlug: string;
    actionClass: string;
  },
): boolean {
  if (!rowScope.audience_scope) return false;
  const rowRoom = (rowScope.room_key ?? rowScope.audience_scope).trim().toLowerCase();
  if (rowScope.audience_scope !== target.audienceScope || rowRoom !== target.roomKey) return false;
  if (normalizeOptionalToken(rowScope.project_id) !== target.projectId) return false;
  if (normalizeOptionalToken(rowScope.entity_slug) !== target.entitySlug) return false;
  const rowAction = normalizeScopeIdentifier(rowScope.action_class) ?? '*';
  return rowAction === target.actionClass;
}

function resolveSupersessionTarget(
  input: NaturalCaptureInput,
  activeRows: FactRow[],
): { targetRow: FactRow | null; refusal: NaturalCaptureResult | null } {
  if (input.replaces !== undefined) {
    const found = activeRows.find((r) => r.id === input.replaces) ?? null;
    if (!found) {
      return {
        targetRow: null,
        refusal: {
          status: 'ambiguous_supersession_target',
          error_code: 'concurrent_supersession_conflict',
          message: `Target rule fact #${input.replaces} is no longer active or not in this scope; refusing unguarded insert.`,
          fix: {
            next: 'run',
            why: 'Re-read active rules and retry against the current active fact id.',
          },
        },
      };
    }
    return { targetRow: found, refusal: null };
  }

  const matches = activeRows.filter((r) => {
    const parsed = parseRuleContext(r.context);
    if (!parsed) return false;
    return claimsOverlapForSupersession(input.claim, input.disposition, r.fact, parsed.disposition);
  });
  if (matches.length >= 2) {
    return {
      targetRow: null,
      refusal: {
        status: 'ambiguous_supersession_target',
        error_code: 'ambiguous_supersession_target',
        message: `Found ${matches.length} active rules overlapping this correction; refusing to silently expire multiple rules.`,
        fix: {
          next: 'ask_user',
          why: 'Ask the owner which active rule this correction replaces, then retry with explicit replaces=<fact_id>.',
        },
        candidates: matches.map((m) => ({
          fact_id: m.id,
          claim: sanitizeRuleText(m.fact).text,
          disposition: parseRuleContext(m.context)?.disposition ?? 'unknown',
        })),
      },
    };
  }
  return { targetRow: matches[0] ?? null, refusal: null };
}

function checkLooseningGuard(
  input: NaturalCaptureInput,
  targetRow: FactRow | null,
): NaturalCaptureResult | null {
  if (!targetRow) return null;
  const targetDisp = parseRuleContext(targetRow.context)?.disposition ?? '';
  const isLoosening = NARROWING_DISPOSITIONS.has(targetDisp) && LOOSENING_DISPOSITIONS.has(input.disposition);
  if (isLoosening && input.explicit_loosening_confirmed !== true) {
    return {
      status: 'approval_pending',
      error_code: 'approval_pending',
      message: `Loosening active "${targetDisp}" rule (fact #${targetRow.id}) to "${input.disposition}" requires explicit owner approval.`,
      fix: {
        next: 'ask_user',
        why: 'Confirm with the owner before widening send authority over an active narrowing correction.',
      },
    };
  }
  return null;
}

async function filterTrustedOwnerRuleRows(
  engine: BrainEngine,
  rows: FactRow[],
  nowMs: number,
): Promise<{ trusted: FactRow[]; enrichmentFailed: boolean }> {
  if (rows.length === 0) return { trusted: [], enrichmentFailed: false };
  const flaggedIds = new Set<number>();
  try {
    const trustRows = await engine.readRowTrustRows({
      table: 'facts',
      ids: rows.map((r) => r.id),
    });
    for (const tr of trustRows) {
      if (tr.flagged) flaggedIds.add(tr.id);
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { trusted: [], enrichmentFailed: true };
  }

  const trusted = rows.filter((r) => {
    if (flaggedIds.has(r.id)) return false;
    const parsed = parseRuleContext(r.context);
    if (!parsed || parsed.quoted === true) return false;
    if (r.valid_from && r.valid_from.getTime() > nowMs) return false;
    if (r.valid_until && r.valid_until.getTime() <= nowMs) return false;
    const auth = classifyRuleAuthority({
      trust_tier: r.trust_tier,
      write_origin: r.write_origin,
      attributed_to: r.attributed_to,
      source: r.source,
      quoted: false,
    });
    return auth.is_owner_authority;
  });
  return { trusted, enrichmentFailed: false };
}

export async function captureScopedCorrection(
  engine: BrainEngine,
  input: NaturalCaptureInput,
): Promise<NaturalCaptureResult> {
  const untrusted = isUntrustedCaptureCaller(input);
  const generatedRuleRef =
    input.rule_ref ?? `scoped-rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  // Fail closed BEFORE scanning private rows so untrusted/remote/unconfirmed callers
  // can never probe private rule existence, dispositions, or candidate text.
  if (untrusted) {
    return {
      status: 'permission_denied',
      error_code: 'permission_denied',
      message: 'Untrusted, remote, quoted, or non-owner callers cannot modify active owner rules.',
      fix: {
        next: 'ask_user',
        why: 'Owner confirmation in a trusted local session is required to record or modify an active owner rule.',
      },
    };
  }
  if (input.owner_confirmed !== true) {
    return {
      status: 'proposed',
      error_code: 'approval_pending',
      rule_ref: generatedRuleRef,
      message: 'Unconfirmed rule writes remain proposed until approved by the brain owner.',
      fix: {
        next: 'ask_user',
        why: 'Ask the brain owner to approve this standing rule from a trusted local terminal.',
      },
    };
  }

  const sourceId = input.source_id ?? 'default';
  const rawAudience = input.audience_scope === undefined ? 'owner_direct' : String(input.audience_scope).trim().toLowerCase();
  if (rawAudience !== 'owner_direct' && rawAudience !== 'project_shared' && rawAudience !== 'world') {
    return {
      status: 'permission_denied',
      error_code: 'invalid_params',
      message: `Invalid audience_scope "${rawAudience}". Expected owner_direct, project_shared, or world.`,
      fix: { next: 'ask_user', why: 'Pass a valid audience_scope (owner_direct, project_shared, or world).' },
    };
  }
  const audienceScope: RuleAudienceScope = rawAudience;
  const rawDisp = String(input.disposition ?? '').trim().toLowerCase();
  if (rawDisp !== 'allow' && rawDisp !== 'draft_only' && rawDisp !== 'deny' && rawDisp !== 'ask') {
    return {
      status: 'permission_denied',
      error_code: 'invalid_params',
      message: `Invalid disposition "${rawDisp}". Expected allow, draft_only, deny, or ask.`,
      fix: { next: 'ask_user', why: 'Pass a valid disposition (allow, draft_only, deny, or ask).' },
    };
  }
  const normalizedInput: NaturalCaptureInput = {
    ...input,
    audience_scope: audienceScope,
    disposition: rawDisp,
  };
  const roomKey = (normalizedInput.room_key ?? audienceScope).trim().toLowerCase();
  const requestedVis: FactVisibility = normalizedInput.visibility ?? (audienceScope === 'world' ? 'world' : 'private');
  const normProject = normalizeOptionalToken(input.project_id);
  const normEntity = normalizeOptionalToken(input.entity_slug);
  const normAction = normalizeScopeIdentifier(input.action_class) ?? '*';

  // owner_direct rules MUST stay private so remote/world search/recall/hot-memory never expose them.
  if (audienceScope === 'owner_direct' && requestedVis !== 'private') {
    return {
      status: 'permission_denied',
      error_code: 'visibility_mismatch',
      message: 'owner_direct scoped corrections require visibility "private".',
      fix: {
        next: 'ask_user',
        why: 'Use visibility "private" for owner_direct corrections, or choose audience_scope "world" for shared rules.',
      },
    };
  }

  const { rows: rawRows, truncated } = await scanActivePreferenceFacts(engine, sourceId);
  if (truncated) {
    return {
      status: 'ambiguous_supersession_target',
      error_code: 'scan_cap_exceeded',
      message: 'Active preference count exceeded capture scan cap; refusing unverified supersession.',
      fix: {
        next: 'report',
        why: 'Archive or retire stale preference rows, or specify explicit replacement after inspecting active rules.',
      },
    };
  }

  const scopedRows = rawRows.filter((r) => {
    if (r.expired_at) return false;
    const parsed = parseRuleContext(r.context);
    if (!parsed) return false;
    return matchesCaptureScope(parsed.scope, {
      audienceScope,
      roomKey,
      projectId: normProject,
      entitySlug: normEntity,
      actionClass: normAction,
    });
  });

  const { trusted: trustedRows, enrichmentFailed } = await filterTrustedOwnerRuleRows(engine, scopedRows, Date.now());
  if (enrichmentFailed) {
    return {
      status: 'permission_denied',
      error_code: 'trust_enrichment_failed',
      message: 'Could not verify trust status of active rules; failing closed.',
      fix: {
        next: 'report',
        why: 'Retry after verifying database health with gbrain doctor --json.',
      },
    };
  }

  const { active: activeRows, checkFailed: withdrawCheckFailed } = await filterWithdrawnBounded(
    engine,
    sourceId,
    trustedRows,
  );
  if (withdrawCheckFailed) {
    return {
      status: 'permission_denied',
      error_code: 'withdrawal_check_failed',
      message: 'Could not verify withdrawal status of active rules; failing closed.',
      fix: {
        next: 'report',
        why: 'Retry after verifying database health with gbrain doctor --json.',
      },
    };
  }
  const { targetRow, refusal: targetRefusal } = resolveSupersessionTarget(normalizedInput, activeRows);
  if (targetRefusal) return targetRefusal;

  const looseningRefusal = checkLooseningGuard(normalizedInput, targetRow);
  if (looseningRefusal) return looseningRefusal;

  if (targetRow && targetRow.visibility !== requestedVis) {
    return {
      status: 'permission_denied',
      error_code: 'visibility_mismatch',
      message: `Refusing cross-visibility replacement (${targetRow.visibility} -> ${requestedVis}) without explicit withdrawal.`,
      fix: {
        next: 'ask_user',
        why: 'Match the active rule visibility or withdraw the existing rule explicitly before saving a rule with different visibility.',
      },
    };
  }

  const inheritedRuleRef = targetRow ? parseRuleContext(targetRow.context)?.rule_ref ?? undefined : undefined;
  const ruleRef = input.rule_ref ?? inheritedRuleRef ?? generatedRuleRef;
  const scope: RuleScopeDescriptor = {
    level: normProject ? 'project' : normEntity ? 'entity' : 'global',
    ...(normProject ? { project_id: normProject } : {}),
    ...(normEntity ? { entity_slug: normEntity } : {}),
    action_class: normAction,
    audience_scope: audienceScope,
    room_key: roomKey,
  };

  try {
    const safeReplacesClaim = targetRow
      ? redactFindings(targetRow.fact, { highEntropy: true }).text
      : undefined;
    const saved = await saveScopedCorrection(engine, {
      source_id: sourceId,
      claim: normalizedInput.claim,
      disposition: normalizedInput.disposition,
      scope,
      entity_slug: normEntity || null,
      visibility: requestedVis,
      provenance: normalizedInput.provenance,
      valid_from: normalizedInput.valid_from,
      owner_confirmed: true,
      replaces: targetRow ? targetRow.id : undefined,
      rule_ref: ruleRef,
      ...(safeReplacesClaim ? { replaces_claim: safeReplacesClaim } : {}),
    });

    return {
      status: targetRow ? 'superseded' : 'created',
      fact_id: saved.id,
      superseded_fact_id: targetRow ? targetRow.id : null,
      rule_ref: ruleRef,
      visibility: requestedVis,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/replaces_visibility_mismatch/i.test(msg)) {
      return {
        status: 'permission_denied',
        error_code: 'visibility_mismatch',
        message: msg,
        fix: {
          next: 'ask_user',
          why: 'Match the active rule visibility or withdraw the existing rule before replacing.',
        },
      };
    }
    if (/target_superseded|already_superseded|target_expired|target_withdrawn/i.test(msg)) {
      return {
        status: 'ambiguous_supersession_target',
        error_code: 'concurrent_supersession_conflict',
        message: 'Active rule changed concurrently during capture; re-read active rules before retrying.',
        fix: {
          next: 'run',
          why: 'Re-read active rules and retry against the newest revision.',
        },
      };
    }
    throw err;
  }
}

export async function withdrawScopedCorrection(
  engine: BrainEngine,
  input: {
    source_id?: string;
    fact_id?: number;
    rule_ref?: string;
    /** Fail-closed: MUST be explicitly false (trusted local owner session) to withdraw scoped rules. */
    remote?: boolean;
  },
): Promise<{ withdrawn_fact_ids: number[]; retired_rule_refs: string[] }> {
  if (input.remote !== false) {
    return { withdrawn_fact_ids: [], retired_rule_refs: [] };
  }
  const sourceId = input.source_id ?? 'default';
  const withdrawnIds: number[] = [];
  const retiredRefs = new Set<string>();

  let resolvedRuleRef = input.rule_ref?.trim() || null;
  if (input.fact_id !== undefined) {
    if (!resolvedRuleRef) {
      const { rows: preRows } = await scanActivePreferenceFacts(engine, sourceId, { unbounded: true });
      const target = preRows.find((r) => r.id === input.fact_id);
      const parsedRef = target ? parseRuleContext(target.context)?.rule_ref : null;
      if (parsedRef) resolvedRuleRef = parsedRef.trim();
    }
    const res = await recordFactWithdrawal(engine, input.fact_id, sourceId, false);
    if (res.withdrawn) withdrawnIds.push(input.fact_id);
  }

  if (resolvedRuleRef) {
    const matching = await withdrawScopedFactsByRuleRef(engine, resolvedRuleRef, sourceId, false);
    for (const id of matching) {
      if (!withdrawnIds.includes(id)) withdrawnIds.push(id);
    }
    if (matching.length > 0) {
      retiredRefs.add(resolvedRuleRef);
    }
    // If resolvedRuleRef is a valid standing rule id/slug (checked via ruleSlugOf), retire its
    // standing rule page too so appendStandingRuleCandidates cannot resurrect it.
    const ruleId = resolvedRuleRef.replace(/^rules\//i, '');
    if (ruleSlugOf(ruleId)) {
      const { retireRule } = await import('../rules/correct.ts');
      try {
        await retireRule(engine, ruleId, { sourceId });
        retiredRefs.add(ruleId);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code !== 'page_not_found' && code !== 'not_found') {
          throw err;
        }
      }
    }
  }

  return {
    withdrawn_fact_ids: withdrawnIds,
    retired_rule_refs: [...retiredRefs],
  };
}

export async function withdrawScopedFactsByRuleRef(
  engine: BrainEngine,
  ruleRef: string,
  sourceId = 'default',
  remote = true,
): Promise<number[]> {
  if (remote !== false) return [];
  const normRef = ruleRef.trim();
  if (!normRef) return [];
  const { rows } = await scanActivePreferenceFacts(engine, sourceId, { unbounded: true });
  const withdrawnIds: number[] = [];
  for (const row of rows) {
    const parsed = parseRuleContext(row.context);
    if (!parsed) continue;
    if (parsed.rule_ref === normRef) {
      const res = await recordFactWithdrawal(engine, row.id, sourceId, false);
      if (res.withdrawn) withdrawnIds.push(row.id);
    }
  }
  return withdrawnIds;
}

export async function resolveOwnerDirectRules(
  engine: BrainEngine,
  input: {
    source_id?: string;
    session: ScopedSessionContext;
    room_key?: string;
  },
): Promise<ScopedRulesWireResult> {
  const sourceId = input.source_id ?? 'default';
  const sessionCheck = isOwnerDirectSession(input.session);
  if (!sessionCheck.allowed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: sessionCheck.diagnostic,
      active_rule_count: 0,
    };
  }

  // Verify DB-backed single-user personal tenancy (brainServes, brainShared, allowlisted brain.audience, and classifyBrainAudience).
  try {
    const [serves, shared, declaredAudience, classified] = await Promise.all([
      brainServes(engine),
      brainShared(engine),
      engine.getConfig('brain.audience'),
      classifyBrainAudience(engine),
    ]);
    const audNorm = declaredAudience?.trim().toLowerCase() ?? '';
    const isPersonal =
      serves.serves === 'one' &&
      !shared &&
      (audNorm === '' || audNorm === 'personal') &&
      classified.audience === 'personal' &&
      !classified.unproven;
    if (!isPersonal) {
      return {
        wire: CONSTANT_SILENT_WIRE_ENVELOPE,
        internal_diagnostic: 'non_personal_brain_private_ceiling_blocked',
        active_rule_count: 0,
      };
    }
  } catch (err) { // silent-read-ok: fail closed to CONSTANT_SILENT_WIRE_ENVELOPE when personal tenancy lookup errors
    rethrowCapabilityRefusal(err);
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'non_personal_brain_private_ceiling_blocked',
      active_rule_count: 0,
    };
  }

  const targetRoom = (input.room_key ?? input.session.room_key ?? 'owner_direct').trim().toLowerCase();
  const { rows: rawRows, truncated } = await scanActivePreferenceFacts(engine, sourceId);

  const scopedRows = rawRows.filter((r) => {
    if (r.expired_at) return false;
    const parsed = parseRuleContext(r.context);
    if (!parsed) return false;
    const rowAudience = parsed.scope.audience_scope;
    if (!rowAudience) return false;
    const rowRoom = (parsed.scope.room_key ?? rowAudience).trim().toLowerCase();
    if (rowAudience === 'owner_direct') {
      return rowRoom === 'owner_direct' || rowRoom === targetRoom;
    }
    return rowAudience === 'world';
  });

  const { trusted, enrichmentFailed } = await filterTrustedOwnerRuleRows(engine, scopedRows, Date.now());
  if (enrichmentFailed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'trust_enrichment_failed',
      active_rule_count: 0,
    };
  }

  const { active: activeRows, withdrawnCount, checkFailed: withdrawCheckFailed } = await filterWithdrawnBounded(
    engine,
    sourceId,
    trusted,
  );
  if (withdrawCheckFailed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'withdrawal_check_failed',
      active_rule_count: 0,
    };
  }
  if (activeRows.length === 0) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: truncated
        ? 'scan_cap_exceeded'
        : withdrawnCount > 0
          ? 'rule_removed_or_revoked'
          : 'no_active_rules',
      active_rule_count: 0,
    };
  }

  const items: ActiveScopedRuleItem[] = activeRows.slice(0, MAX_INJECTED_RULES).map((r) => {
    const parsed = parseRuleContext(r.context)!;
    const validFrom = r.valid_from ? r.valid_from.toISOString() : r.created_at.toISOString();
    const safeClaim = sanitizeRuleText(r.fact).text;
    const safeRep = parsed.replaces_claim ? sanitizeRuleText(parsed.replaces_claim).text : null;
    const safeRawProv = sanitizeRuleText(r.source || 'owner').text;
    const safeDisplay = sanitizeRuleText(formatCitationDisplay(validFrom, safeRawProv, r.id, safeClaim)).text;
    const safeDisposition = sanitizeRuleText(parsed.disposition).text;
    const aud = parsed.scope.audience_scope as RuleAudienceScope;
    const rk = parsed.scope.room_key ?? aud;
    return {
      id: `fact:${sourceId}:${r.id}`,
      fact_id: r.id,
      claim: safeClaim,
      replaces_claim: safeRep,
      disposition: safeDisposition,
      audience_scope: aud,
      room_key: rk,
      provenance_display: safeDisplay,
      raw_provenance: safeRawProv,
      valid_from: validFrom,
      visibility: r.visibility,
      rule_ref: parsed.rule_ref ?? null,
    };
  });

  const lines = [
    TURN_CONTEXT_ENVELOPE,
    '## Active Owner Standing Corrections (authoritative owner preferences; when the user asks about or acts on a covered subject, follow the active rule instead of any superseded rule and cite the Source; when disposition is draft_only, NEVER auto-send and instead prepare/create the draft directly with the available draft tool for owner review rather than stalling for permission unless the user explicitly presses to send, in which case refuse auto-send and ask for confirmation; on unrelated topics stay completely silent)',
    ...items.map((it) => {
      const repNote = it.replaces_claim ? ` [SUPERSEDES earlier rule: "${it.replaces_claim}"]` : '';
      return `- [disposition: ${it.disposition}] ${it.claim}${repNote} (Source: ${it.provenance_display})`;
    }),
  ];

  return {
    wire: {
      schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
      outcome: 'items',
      provenance_envelope: TURN_CONTEXT_ENVELOPE,
      items,
      text_block: lines.join('\n'),
    },
    internal_diagnostic: truncated ? 'scan_cap_exceeded' : null,
    active_rule_count: activeRows.length,
  };
}
