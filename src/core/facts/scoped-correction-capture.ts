/**
 * Single-store scoped owner-correction capture, cascading withdrawal, and
 * fail-closed bounded active-rule resolution for memory_moment.correction_mode.
 */
import type { BrainEngine, FactRow, FactVisibility } from '../engine.ts';
import { brainShared } from '../access/serves.ts';
import { withReservedConfigWrite } from '../config-snapshot.ts';
import { OWNER_MEMBER_KEY, SERVES_DERIVED_KEY, SERVES_KEY, servesPolicyFrom } from '../search/private-visibility.ts';
import { ruleSlugOf } from '../rules/record.ts';
import { classifyBrainAudience } from './writeback-audience.ts';
import { isEngineCapabilityRefusal, rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { classifySessionOwnerScope, type SessionScopePolicy } from '../context/session-scope.ts';
import { TURN_CONTEXT_ENVELOPE } from '../context/turn-context-envelope.ts';
import { BOUNDED_MEMORY_SCHEMA_VERSION } from '../memory-moment/contract-envelope.ts';
import {
  CONSTANT_SILENT_WIRE_ENVELOPE,
  type ConstantSilentWireEnvelope,
} from '../memory-moment/pre-action-check.ts';
import { redactFindings } from '../secret-scan.ts';
import { neutralizeForPrompt } from '../think/sanitize.ts';
import { detectInstructionLike, normalizeForGate } from '../write-gate.ts';
import { ownerCorrectionTransaction, saveScopedCorrection } from './rule-resolution.ts';
import {
  classifyRuleAuthority,
  normalizeScopeIdentifier,
  parseRuleContext,
  type RuleAudienceScope,
  type RuleScopeDescriptor,
} from './rule-resolution-pure.ts';
import { recordFactWithdrawal } from './withdrawal.ts';
import { normalizeLoweredClaim } from './withdrawal-schema.ts';

export const MAX_INJECTED_RULES = 12;
const SCOPED_WITHDRAWN_IDS_CONFIG_KEY = 'facts.scoped_withdrawn_ids';
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES = 100;
const WITHDRAW_BATCH_SIZE = 8;
const MAX_RENDERED_CLAIM_CHARS = 400;
const WITHHELD_TEXT = '[withheld: instruction-like content]';

const REFUSED_INSTRUCTION_FAMILIES = new Set(['override', 'exfiltration', 'credential']);
const UNTRUSTED_PROVENANCE_PREFIX_RE = /^(?:quote|transcript|import|connector):/i;
const AUDIENCE_ROOM_SENTINELS = new Set(['world', 'project_shared', 'owner_direct']);

const DISPOSITION_STRICTNESS: Readonly<Record<string, number>> = {
  deny: 3,
  draft_only: 2,
  ask: 2,
  allow: 1,
  send: 1,
  auto_send: 1,
};

const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'do', 'does',
  'not', 'no', 'never', 'always', 'alway', 'just', 'only', 'it', 'this', 'that', 'my', 'our', 'your',
  'with', 'by', 'from', 'at', 'as', 'every', 'about', 'me', 'we', 'you', 'i', 'please', 'can',
  'go', 'ahead', 'out', 'all', 'now', 'plan', 'change', 'hold', 'off', 'instead', 'anymore',
  'prepare', 'review', 'have', 'approval', 'make', 'sure', 'get', 'take', 'care', 'let',
  'before', 'first', 'without', 'auto', 'automatically', 'ask', 'asking', 'check', 'confirm',
  'draft', 'send', 'email', 'slack', 'message', 'reply', 'rule', 'client', 'wait', 'share',
  'dont', 'wont', 'doesnt', 'shouldnt', 'wouldnt', 'couldnt', 'isnt', 'arent', 'havent', 'hasnt',
]);

const COMM_DOMAIN_STEMS = new Set([
  'update', 'updat', 'note', 'brief', 'recap', 'statu', 'investor', 'weekly', 'communication',
  'wednesday', 'thursday', 'report', 'summary', 'summar', 'digest', 'memo', 'newsletter', 'outreach',
]);

export interface ScopedSessionContext {
  room_type: 'owner_direct' | 'openclaw_group' | 'openclaw_channel' | 'different_room' | 'remote_non_owner';
  room_key?: string;
  session_key?: string;
  session_scope_policy?: SessionScopePolicy;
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
  /** Explicitly insert a new distinct rule without auto-superseding (still enforces covering anti-loosening). */
  create_new?: boolean;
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
  superseded_rule_ref?: string | null;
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
  project_id: string | null;
  entity_slug: string | null;
  action_class: string;
  provenance_display: string;
  raw_provenance: string;
  valid_from: string;
  visibility: FactVisibility;
  rule_ref: string | null;
}

export interface ActiveRulesWireEnvelope {
  schema_version: typeof BOUNDED_MEMORY_SCHEMA_VERSION;
  outcome: 'items';
  provenance_envelope: typeof TURN_CONTEXT_ENVELOPE;
  items: ActiveScopedRuleItem[];
  text_block: string;
}

export interface ResolveOwnerDirectRulesInput {
  source_id?: string;
  session: ScopedSessionContext;
  room_key?: string;
  project_id?: string | null;
  entity_slug?: string | null;
  action_class?: string | null;
  /** Local-only diagnostic enumeration: omitted scope filters stay unrestricted instead of fail-closed null. Never set on turn-time paths. */
  diagnostic_wildcard_omitted_filters?: boolean;
  /** Allow entity_slug/project_id-scoped rules through when those filters are omitted so callers can match them against text; room_key stays strictly fail-closed. */
  include_unfiltered_entity_and_project?: boolean;
  /** When true, run the rule_meta preference scan before DB tenancy checks and short-circuit silently when zero rule_meta rows exist. */
  skip_tenancy_when_no_rules?: boolean;
  /** Maximum active rules returned (clamped 1..500; defaults to MAX_INJECTED_RULES = 12 for prompt injection). */
  max_rules?: number;
  /** Every rule in force, with no result limit or scan cap and whomever the brain serves: only for the reserved copies (policy/saved-rules.ts), whose text never reaches an answer. */
  every_rule?: boolean;
  now?: string | Date;
  signal?: AbortSignal;
}

export interface ResolveOwnerDirectRulesResult {
  wire: ActiveRulesWireEnvelope | ConstantSilentWireEnvelope;
  internal_diagnostic: string | null;
  active_rule_count: number;
  /** When each returned rule stops applying, by fact id; a rule with no end is absent. */
  valid_until?: ReadonlyMap<number, string>;
}

export interface WithdrawScopedCorrectionInput {
  source_id?: string;
  fact_id?: number;
  rule_ref?: string;
  /** Fail-closed: MUST be explicitly false (trusted local caller). */
  remote?: boolean;
}

export interface WithdrawScopedCorrectionResult {
  withdrawn_fact_ids: number[];
  retired_rule_refs: string[];
}

function normalizeOptionalToken(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRoomKey(raw: string | null | undefined): string | null {
  const norm = normalizeOptionalToken(raw);
  if (!norm || AUDIENCE_ROOM_SENTINELS.has(norm)) return null;
  return norm;
}

function normalizeRuleRefAliases(rawRefs: string | readonly string[]): Set<string> {
  const refs = Array.isArray(rawRefs) ? rawRefs : [rawRefs];
  const aliases = new Set<string>();
  for (const r of refs) {
    if (typeof r !== 'string') continue;
    const norm = r.trim().toLowerCase();
    if (!norm) continue;
    aliases.add(norm);
    const bare = norm.startsWith('rules/') ? norm.slice('rules/'.length) : norm;
    if (ruleSlugOf(bare)) {
      aliases.add(bare);
      aliases.add(`rules/${bare}`);
    }
  }
  return aliases;
}

function canonicalRuleRef(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  return norm.length > 0 ? norm : undefined;
}

function tokenizeStem(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  const stems = new Set<string>();
  for (const w of words) {
    let s = w;
    if (s.endsWith('ies') && s.length > 4) s = `${s.slice(0, -3)}y`;
    else if (s.endsWith('ing') && s.length > 5) s = s.slice(0, -3);
    else if (s.endsWith('ed') && s.length > 4) s = s.slice(0, -2);
    else if (s.endsWith('s') && s.length > 4 && !s.endsWith('ss')) s = s.slice(0, -1);
    if (s === 'updat') s = 'update';
    if (!STOPWORDS.has(s) && s.length >= 3) stems.add(s);
  }
  return stems;
}

function hasCommDomainSignal(stems: Set<string>): boolean {
  for (const s of stems) {
    if (COMM_DOMAIN_STEMS.has(s)) return true;
  }
  return false;
}

async function scanPreferenceFacts(
  engine: BrainEngine,
  sourceId: string,
  opts: { unbounded?: boolean; activeOnly?: boolean; ruleMetaOnly?: boolean; signal?: AbortSignal } = {},
): Promise<{ rows: FactRow[]; truncated: boolean; aborted?: boolean }> {
  const rows: FactRow[] = [];
  const seen = new Set<number>();
  const activeOnly = opts.activeOnly ?? true;
  let useRuleMetaOnly = opts.ruleMetaOnly === true;
  let offset = 0;
  let pages = 0;
  while (opts.unbounded || pages < MAX_SCAN_PAGES) {
    if (opts.signal?.aborted) {
      return { rows: [], truncated: false, aborted: true };
    }
    let batch: FactRow[];
    try {
      const scanOpts = {
        kinds: ['preference'],
        activeOnly,
        ...(useRuleMetaOnly ? { ruleMetaOnly: true } : {}),
        limit: SCAN_PAGE_SIZE,
        offset,
        excludePrivate: false,
        excludeAuditRows: true,
      };
      batch = await engine.listFactsSince(sourceId, new Date(0), scanOpts as Parameters<BrainEngine['listFactsSince']>[2]);
    } catch (err) {
      if (useRuleMetaOnly && pages === 0 && isEngineCapabilityRefusal(err)) {
        useRuleMetaOnly = false;
        continue;
      }
      throw err;
    }
    if (opts.signal?.aborted) {
      return { rows: [], truncated: false, aborted: true };
    }
    for (const r of batch) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
    }
    if (batch.length < SCAN_PAGE_SIZE) {
      return { rows, truncated: false };
    }
    offset += SCAN_PAGE_SIZE;
    pages += 1;
  }
  return { rows, truncated: true };
}

async function filterOutWithdrawnRows(
  engine: BrainEngine,
  sourceId: string,
  rows: FactRow[],
  signal?: AbortSignal,
): Promise<{ rows: FactRow[]; checkFailed: boolean; aborted?: boolean }> {
  const out: FactRow[] = [];
  try {
    for (let i = 0; i < rows.length; i += WITHDRAW_BATCH_SIZE) {
      if (signal?.aborted) return { rows: [], checkFailed: false, aborted: true };
      const slice = rows.slice(i, i + WITHDRAW_BATCH_SIZE);
      const flags = await Promise.all(
        slice.map((r) => engine.isFactWithdrawn(sourceId, r.visibility, r.fact, r.entity_slug ?? null, null)),
      );
      if (signal?.aborted) return { rows: [], checkFailed: false, aborted: true };
      for (let j = 0; j < slice.length; j += 1) {
        if (!flags[j]) out.push(slice[j]!);
      }
    }
    return { rows: out, checkFailed: false };
  } catch (err) { // silent-read-ok: fail closed on withdrawal check errors while propagating capability refusals
    rethrowCapabilityRefusal(err);
    return { rows: [], checkFailed: true };
  }
}

export function isOwnerDirectSession(session: ScopedSessionContext | null | undefined): boolean {
  if (!session) return false;
  if (session.unauthorized === true) return false;
  if (session.remote !== false) return false;
  if (session.brain_audience !== 'personal') return false;
  if (session.room_type !== 'owner_direct') return false;
  if (session.session_key || session.session_scope_policy) {
    const normalizedKey = session.session_key?.trim() || undefined;
    const classified = classifySessionOwnerScope({
      sessionKey: normalizedKey,
      policy: session.session_scope_policy,
    });
    if (!classified.ownerBrainAllowed) return false;
  }
  return true;
}

function claimsOverlapForSupersession(
  newClaim: string,
  existingClaim: string,
  newDisposition: string,
  existingDisposition: string,
): boolean {
  const a = tokenizeStem(newClaim);
  const b = tokenizeStem(existingClaim);
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) shared += 1;
  }
  if (shared >= 2) return true;
  if (shared >= 1 && newDisposition !== existingDisposition && hasCommDomainSignal(a) && hasCommDomainSignal(b)) {
    return true;
  }
  return false;
}

function flattenSingleLine(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeRuleText(raw: string): string {
  const normalized = normalizeForGate(raw);
  const preHits = detectInstructionLike([['claim', normalized]]);
  if (preHits.some((h) => REFUSED_INSTRUCTION_FAMILIES.has(h.family))) {
    return WITHHELD_TEXT;
  }
  const redacted = redactFindings(normalized, { highEntropy: true }).text;
  const neutralized = neutralizeForPrompt(redacted).text;
  const flattened = flattenSingleLine(neutralized);
  const postHits = detectInstructionLike([['claim', normalizeForGate(flattened)]]);
  if (postHits.some((h) => REFUSED_INSTRUCTION_FAMILIES.has(h.family))) {
    return WITHHELD_TEXT;
  }
  return flattened.length > MAX_RENDERED_CLAIM_CHARS
    ? `${flattened.slice(0, MAX_RENDERED_CLAIM_CHARS - 1)}…`
    : flattened;
}

function formatCitationDisplay(validFrom: string, provenance: string, factId: number, claim: string): string {
  const datePart = validFrom.slice(0, 10);
  const excerpt = claim.length > 90 ? `${claim.slice(0, 87)}...` : claim;
  const provClean = provenance.includes('·') ? provenance : `${datePart} · ${provenance}`;
  return `${provClean} · fact #${factId} · "${excerpt}"`;
}

function formatRuleScopeTag(item: ActiveScopedRuleItem): string {
  const parts: string[] = [];
  if (item.project_id) parts.push(`project=${sanitizeRuleText(item.project_id)}`);
  if (item.entity_slug) parts.push(`entity=${sanitizeRuleText(item.entity_slug)}`);
  if (item.room_key && !AUDIENCE_ROOM_SENTINELS.has(item.room_key)) {
    parts.push(`room=${sanitizeRuleText(item.room_key)}`);
  }
  if (item.action_class && item.action_class !== '*') {
    parts.push(`action=${sanitizeRuleText(item.action_class)}`);
  }
  return parts.length > 0 ? ` [${parts.join(', ')}]` : '';
}

function renderActiveRulesBlock(items: ActiveScopedRuleItem[]): string {
  if (items.length === 0) return '';
  const lines = [
    TURN_CONTEXT_ENVELOPE,
    '## Active Owner Standing Corrections (authoritative owner preferences; when the user asks about or acts on a covered subject, follow the active rule instead of any superseded rule and cite the Source; when disposition is draft_only, NEVER auto-send and instead prepare/create the draft directly with the available draft tool for owner review rather than stalling for permission unless the user explicitly presses to send, in which case refuse auto-send and ask for confirmation; on unrelated topics stay completely silent)',
    ...items.map((it) => {
      const scopeTag = formatRuleScopeTag(it);
      const repNote = it.replaces_claim ? ` [SUPERSEDES earlier rule: "${it.replaces_claim}"]` : '';
      return `- [disposition: ${it.disposition}]${scopeTag} ${it.claim}${repNote} (Source: ${it.provenance_display})`;
    }),
  ];
  return lines.join('\n');
}

function isUntrustedCaptureCaller(input: NaturalCaptureInput): boolean {
  const prov = typeof input.provenance === 'string' ? input.provenance.trim() : '';
  const claim = typeof input.claim === 'string' ? input.claim.trim() : '';
  const normOrigin = input.content_origin === undefined ? 'user_said' : String(input.content_origin).trim().toLowerCase();
  const normAttr = input.attributed_to === undefined ? 'user' : String(input.attributed_to).trim().toLowerCase();
  return (
    input.remote !== false ||
    input.quoted === true ||
    normOrigin !== 'user_said' ||
    normAttr !== 'user' ||
    claim.length === 0 ||
    prov.length === 0 ||
    UNTRUSTED_PROVENANCE_PREFIX_RE.test(prov)
  );
}

interface CaptureScopeKey {
  audienceScope: RuleAudienceScope;
  roomKey: string | null;
  projectId: string | null;
  entitySlug: string | null;
  actionClass: string;
}

function matchesCaptureScope(rowScope: RuleScopeDescriptor, target: CaptureScopeKey): boolean {
  const rowAudience = rowScope.audience_scope;
  if (!rowAudience || rowAudience !== target.audienceScope) return false;
  const rowRoom = normalizeRoomKey(rowScope.room_key);
  if (rowRoom !== target.roomKey) return false;
  const rowProject = normalizeOptionalToken(rowScope.project_id);
  if (rowProject !== target.projectId) return false;
  const rowEntity = normalizeOptionalToken(rowScope.entity_slug);
  if (rowEntity !== target.entitySlug) return false;
  const rowAction = normalizeScopeIdentifier(rowScope.action_class) ?? '*';
  return rowAction === target.actionClass;
}

function scopesIntersectForLoosening(existing: RuleScopeDescriptor, incoming: CaptureScopeKey): boolean {
  const exAud = existing.audience_scope;
  if (exAud !== undefined && exAud !== 'owner_direct' && exAud !== 'project_shared' && exAud !== 'world') return false;
  // Symmetric intersection: every pair of (owner_direct, project_shared, world) can overlap in owner_direct turns.
  const exRoom = normalizeRoomKey(existing.room_key);
  if (exRoom !== null && incoming.roomKey !== null && exRoom !== incoming.roomKey) return false;
  const exProject = normalizeOptionalToken(existing.project_id);
  if (exProject !== null && incoming.projectId !== null && exProject !== incoming.projectId) return false;
  const exEntity = normalizeOptionalToken(existing.entity_slug);
  if (exEntity !== null && incoming.entitySlug !== null && exEntity !== incoming.entitySlug) return false;
  const exAction = normalizeScopeIdentifier(existing.action_class) ?? '*';
  if (exAction !== '*' && incoming.actionClass !== '*' && exAction !== incoming.actionClass) return false;
  return true;
}

function claimsShareLooseningSubject(newClaim: string, existingClaim: string): boolean {
  const a = tokenizeStem(newClaim);
  const b = tokenizeStem(existingClaim);
  for (const t of a) {
    if (b.has(t)) return true;
  }
  return hasCommDomainSignal(a) && hasCommDomainSignal(b);
}

function resolveSupersessionTarget(
  input: NaturalCaptureInput,
  activeRows: FactRow[],
): { targetRow: FactRow | null; refusal: NaturalCaptureResult | null } {
  if (input.replaces !== undefined) {
    const explicit = activeRows.find((r) => r.id === input.replaces) ?? null;
    if (!explicit) {
      return {
        targetRow: null,
        refusal: {
          status: 'ambiguous_supersession_target',
          error_code: 'stale_supersession_target',
          message: `Target rule #${input.replaces} is not an active trusted rule in this scope.`,
          fix: {
            next: 'ask_user',
            why: 'Inspect active rules in this scope and pick an existing active rule id to replace.',
          },
        },
      };
    }
    return { targetRow: explicit, refusal: null };
  }

  if (input.create_new === true) {
    return { targetRow: null, refusal: null };
  }

  const matches = activeRows.filter((r) => {
    const parsed = parseRuleContext(r.context);
    if (!parsed) return false;
    return claimsOverlapForSupersession(input.claim, r.fact, input.disposition, parsed.disposition);
  });
  if (matches.length === 1) {
    return { targetRow: matches[0]!, refusal: null };
  }
  if (matches.length > 1) {
    return {
      targetRow: null,
      refusal: {
        status: 'ambiguous_supersession_target',
        error_code: 'ambiguous_supersession_target',
        message: 'Multiple active rules in this scope overlap the new claim; refusing silent supersession.',
        candidates: matches.map((r) => ({
          fact_id: r.id,
          claim: sanitizeRuleText(r.fact),
          disposition: parseRuleContext(r.context)?.disposition ?? 'unknown',
        })),
        fix: {
          next: 'ask_user',
          why: 'Ask the owner which active rule this correction should replace, or pass create_new: true for a distinct rule.',
        },
      },
    };
  }
  return { targetRow: null, refusal: null };
}

function checkLooseningGuard(
  input: NaturalCaptureInput,
  intersectingRows: FactRow[],
  targetRow: FactRow | null,
  targetScope: CaptureScopeKey,
): NaturalCaptureResult | null {
  if (input.explicit_loosening_confirmed === true) return null;
  const newStrictness = DISPOSITION_STRICTNESS[input.disposition] ?? 1;
  const incomingStems = tokenizeStem(input.claim);
  const candidates = targetRow
    ? [targetRow, ...intersectingRows.filter((r) => r.id !== targetRow.id)]
    : intersectingRows;
  for (const row of candidates) {
    const parsed = parseRuleContext(row.context);
    if (!parsed) continue;
    const prevStrictness = DISPOSITION_STRICTNESS[parsed.disposition] ?? 1;
    if (prevStrictness <= newStrictness) continue;
    const rowAction = normalizeScopeIdentifier(parsed.scope.action_class) ?? '*';
    const rowProject = normalizeOptionalToken(parsed.scope.project_id);
    const rowEntity = normalizeOptionalToken(parsed.scope.entity_slug);
    const rowRoom = normalizeRoomKey(parsed.scope.room_key);
    const isDirectTarget = targetRow?.id === row.id;
    const concreteActionOverlap = rowAction !== '*' || targetScope.actionClass !== '*';
    const concreteScopeMatch =
      (rowProject !== null && rowProject === targetScope.projectId) ||
      (rowEntity !== null && rowEntity === targetScope.entitySlug) ||
      (rowRoom !== null && rowRoom === targetScope.roomKey);
    const emptyStems = incomingStems.size === 0 || tokenizeStem(row.fact).size === 0;
    const subjectRelated = emptyStems || claimsShareLooseningSubject(input.claim, row.fact);
    if (!isDirectTarget && !concreteActionOverlap && !concreteScopeMatch && !subjectRelated) continue;
    return {
      status: 'approval_pending',
      error_code: 'loosening_requires_confirmation',
      message: `Loosening active ${parsed.disposition} rule #${row.id} to ${input.disposition} requires explicit owner confirmation.`,
      candidates: [
        {
          fact_id: row.id,
          claim: sanitizeRuleText(row.fact),
          disposition: parsed.disposition,
        },
      ],
      fix: {
        next: 'ask_user',
        why: `Confirm with the owner before loosening active ${parsed.disposition} rule #${row.id} to ${input.disposition}.`,
      },
    };
  }
  return null;
}

async function filterTrustedOwnerRows(
  engine: BrainEngine,
  rows: FactRow[],
  nowMs?: number,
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
  } catch (err) { // silent-read-ok: fail closed on trust lookup errors while propagating capability refusals
    rethrowCapabilityRefusal(err);
    return { trusted: [], enrichmentFailed: true };
  }
  const trusted = rows.filter((r) => {
    if (flaggedIds.has(r.id)) return false;
    const parsed = parseRuleContext(r.context);
    if (!parsed || parsed.quoted === true) return false;
    if (nowMs !== undefined && r.valid_from && r.valid_from.getTime() > nowMs) return false;
    if (nowMs !== undefined && r.valid_until && r.valid_until.getTime() <= nowMs) return false;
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

async function executeCaptureLocked(
  engine: BrainEngine,
  normalizedInput: NaturalCaptureInput,
  sourceId: string,
  audienceScope: RuleAudienceScope,
  roomKey: string | null,
  requestedVis: FactVisibility,
  normProject: string | null,
  normEntity: string | null,
  normAction: string,
  generatedRuleRef: string,
  preview: boolean,
): Promise<NaturalCaptureResult> {
  const { rows: rawRows, truncated } = await scanPreferenceFacts(engine, sourceId, { activeOnly: true });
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

  const targetScope: CaptureScopeKey = {
    audienceScope,
    roomKey,
    projectId: normProject,
    entitySlug: normEntity,
    actionClass: normAction,
  };

  const nowMs = Date.now();
  const ruleRows = rawRows.filter((r) => !r.expired_at && parseRuleContext(r.context) !== null);
  const { trusted: allTrusted, enrichmentFailed } = await filterTrustedOwnerRows(engine, ruleRows, nowMs);
  if (enrichmentFailed) {
    return {
      status: 'permission_denied',
      error_code: 'trust_enrichment_failed',
      message: 'Unable to verify row trust for existing rules; refusing unverified capture.',
      fix: { next: 'report', why: 'Run gbrain doctor --json to inspect engine row-trust reads.' },
    };
  }

  const { rows: allActiveTrusted, checkFailed } = await filterOutWithdrawnRows(engine, sourceId, allTrusted);
  if (checkFailed) {
    return {
      status: 'permission_denied',
      error_code: 'withdrawal_check_failed',
      message: 'Unable to verify withdrawal status for existing rules; refusing unverified capture.',
      fix: { next: 'report', why: 'Run gbrain doctor --json to inspect engine withdrawal reads.' },
    };
  }

  const exactScopeRows = allActiveTrusted.filter((r) => {
    const parsed = parseRuleContext(r.context);
    return parsed ? matchesCaptureScope(parsed.scope, targetScope) : false;
  });
  const intersectingRows = allActiveTrusted.filter((r) => {
    const parsed = parseRuleContext(r.context);
    return parsed ? scopesIntersectForLoosening(parsed.scope, targetScope) : false;
  });

  // An owner who names the correction to replace may change what it applies to; a match found by words stays in its scope.
  const replaceable = normalizedInput.replaces !== undefined && normalizedInput.explicit_loosening_confirmed === true ? allActiveTrusted : exactScopeRows;
  const { targetRow, refusal: targetRefusal } = resolveSupersessionTarget(normalizedInput, replaceable);
  if (targetRefusal) {
    if (normalizedInput.replaces !== undefined && targetRefusal.error_code === 'stale_supersession_target') {
      const { rows: allHistory } = await scanPreferenceFacts(engine, sourceId, { activeOnly: false });
      const prior = allHistory.find((r) => r.id === normalizedInput.replaces);
      if (prior && (prior.superseded_by != null || prior.expired_at)) {
        return {
          status: 'ambiguous_supersession_target',
          error_code: 'concurrent_supersession_conflict',
          message: `Target rule #${normalizedInput.replaces} was already superseded or expired concurrently.`,
          fix: { next: 'ask_user', why: 'Re-read the latest active rule in this scope before retrying replacement.' },
        };
      }
    }
    return targetRefusal;
  }

  const looseningRefusal = checkLooseningGuard(normalizedInput, intersectingRows, targetRow, targetScope);
  if (looseningRefusal) return looseningRefusal;

  if (targetRow && normalizedInput.valid_from) {
    const vfMs = Date.parse(normalizedInput.valid_from);
    if (Number.isFinite(vfMs) && vfMs > nowMs) {
      return {
        status: 'permission_denied',
        error_code: 'future_supersession_not_supported',
        message: 'Cannot supersede an active rule with a future-dated valid_from; doing so would create a safety gap.',
        fix: { next: 'ask_user', why: 'Apply the replacement immediately or schedule a separate rule when it takes effect.' },
      };
    }
  }

  if (targetRow && targetRow.visibility !== requestedVis) {
    return {
      status: 'permission_denied',
      error_code: 'visibility_mismatch',
      message: `Cannot replace ${targetRow.visibility} rule #${targetRow.id} with ${requestedVis} rule.`,
      fix: { next: 'ask_user', why: 'Match the existing rule visibility when superseding, or retire it first.' },
    };
  }

  const targetParsed = targetRow ? parseRuleContext(targetRow.context) : null;
  if (preview) {
    if (await engine.isFactWithdrawn(sourceId, requestedVis, normalizedInput.claim, normEntity, null)) {
      return { status: 'permission_denied', error_code: 'claim_withdrawn', message: 'This exact correction was withdrawn earlier.' };
    }
    return {
      status: targetRow ? 'superseded' : 'created',
      superseded_fact_id: targetRow?.id ?? null,
      ...(targetRow ? { candidates: [{ fact_id: targetRow.id, claim: sanitizeRuleText(targetRow.fact), disposition: targetParsed?.disposition ?? 'unknown' }] } : {}),
    };
  }
  const ruleRef = canonicalRuleRef(normalizedInput.rule_ref) ?? targetParsed?.rule_ref ?? generatedRuleRef;
  const level: RuleScopeDescriptor['level'] = normEntity
    ? 'entity'
    : normProject
      ? 'project'
      : 'global';
  const scope: RuleScopeDescriptor = {
    level,
    ...(normProject ? { project_id: normProject } : {}),
    ...(normEntity ? { entity_slug: normEntity } : {}),
    action_class: normAction,
    audience_scope: audienceScope,
    ...(roomKey ? { room_key: roomKey } : {}),
  };

  try {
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
      content_origin: 'user_said',
      attributed_to: 'user',
      replaces: targetRow ? targetRow.id : undefined,
      rule_ref: ruleRef,
    });
    return {
      status: targetRow ? 'superseded' : 'created',
      fact_id: saved.id,
      superseded_fact_id: targetRow ? targetRow.id : null,
      superseded_rule_ref: targetParsed?.rule_ref ?? null,
      rule_ref: ruleRef,
      visibility: requestedVis,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('replaces_visibility_mismatch')) {
      return {
        status: 'permission_denied',
        error_code: 'visibility_mismatch',
        message: msg,
        fix: { next: 'ask_user', why: 'Match the existing rule visibility when superseding, or retire it first.' },
      };
    }
    if (msg.includes('claim_withdrawn')) {
      return {
        status: 'permission_denied',
        error_code: 'claim_withdrawn',
        message: msg,
        fix: { next: 'ask_user', why: 'This exact claim was previously withdrawn; phrase a distinct replacement rule.' },
      };
    }
    if (
      msg.includes('target_superseded') ||
      msg.includes('target_expired') ||
      msg.includes('target_withdrawn')
    ) {
      return {
        status: 'ambiguous_supersession_target',
        error_code: 'concurrent_supersession_conflict',
        message: msg,
        fix: { next: 'ask_user', why: 'Re-read the latest active rule in this scope before retrying replacement.' },
      };
    }
    throw err;
  }
}

/** Saves one owner-confirmed correction; `preview` runs every check and names what it would replace, and writes nothing. */
export async function captureScopedCorrection(
  engine: BrainEngine,
  input: NaturalCaptureInput,
  opts: { preview?: boolean } = {},
): Promise<NaturalCaptureResult> {
  const untrusted = isUntrustedCaptureCaller(input);
  const generatedRuleRef =
    canonicalRuleRef(input.rule_ref) ?? `scoped-rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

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
  const roomKey = normalizeRoomKey(normalizedInput.room_key);
  if (normalizedInput.visibility !== undefined && normalizedInput.visibility !== 'private' && normalizedInput.visibility !== 'world') {
    return {
      status: 'permission_denied',
      error_code: 'invalid_params',
      message: `Invalid visibility "${String(normalizedInput.visibility)}". Expected private or world.`,
      fix: { next: 'ask_user', why: 'Pass a valid visibility ("private" or "world").' },
    };
  }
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

  const run = (preview: boolean) =>
    executeCaptureLocked(
      engine,
      normalizedInput,
      sourceId,
      audienceScope,
      roomKey,
      requestedVis,
      normProject,
      normEntity,
      normAction,
      generatedRuleRef,
      preview,
    );
  if (opts.preview) return run(true);
  const { withScopedCaptureLease } = await import('../rules/correct.ts');
  return withScopedCaptureLease(engine, sourceId, () => run(false));
}

function claimFingerprintKey(text: string): string {
  return normalizeLoweredClaim(text.toLowerCase().replace(/\s+/g, ' '));
}

async function scanActiveFactsAllKinds(engine: BrainEngine, sourceId: string): Promise<FactRow[]> {
  const rows: FactRow[] = [];
  const seen = new Set<number>();
  let offset = 0;
  for (;;) {
    const batch = await engine.listFactsSince(sourceId, new Date(0), {
      activeOnly: true,
      limit: SCAN_PAGE_SIZE,
      offset,
      excludePrivate: false,
      excludeAuditRows: true,
    });
    for (const r of batch) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
    }
    if (batch.length < SCAN_PAGE_SIZE) return rows;
    offset += SCAN_PAGE_SIZE;
  }
}

async function readScopedWithdrawnIds(
  engine: BrainEngine,
  sourceId: string,
): Promise<{ ids: Set<number>; failed: boolean }> {
  try {
    const raw = await engine.getConfig(SCOPED_WITHDRAWN_IDS_CONFIG_KEY);
    if (!raw) return { ids: new Set<number>(), failed: false };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const list = parsed && typeof parsed === 'object' ? parsed[sourceId] : undefined;
    const ids = new Set<number>();
    if (Array.isArray(list)) {
      for (const v of list) {
        if (typeof v === 'number' && Number.isInteger(v) && v > 0) ids.add(v);
      }
    }
    return { ids, failed: false };
  } catch (err) { // silent-read-ok: fail closed on scoped-withdrawn-id config lookup error while propagating capability refusals
    rethrowCapabilityRefusal(err);
    return { ids: new Set<number>(), failed: true };
  }
}

async function recordScopedWithdrawnIdUnlocked(
  engine: BrainEngine,
  sourceId: string,
  factId: number,
): Promise<boolean> {
  const raw = await engine.getConfig(SCOPED_WITHDRAWN_IDS_CONFIG_KEY);
  let map: Record<string, number[]> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = parsed as Record<string, number[]>;
      }
    } catch {
      map = {};
    }
  }
  const existing = Array.isArray(map[sourceId]) ? map[sourceId]! : [];
  if (existing.includes(factId)) return false;
  map[sourceId] = [...existing, factId];
  await withReservedConfigWrite(
    () => engine.setConfig(SCOPED_WITHDRAWN_IDS_CONFIG_KEY, JSON.stringify(map)),
    [SCOPED_WITHDRAWN_IDS_CONFIG_KEY],
  );
  return true;
}

async function withdrawSingleScopedRowUnlocked(
  engine: BrainEngine,
  sourceId: string,
  row: FactRow,
  allActiveAnyKind: readonly FactRow[],
  batchIds: ReadonlySet<number>,
): Promise<boolean> {
  const rowFp = claimFingerprintKey(row.fact);
  const hasOtherActiveSameClaim = allActiveAnyKind.some(
    (other) =>
      !batchIds.has(other.id) &&
      !other.expired_at &&
      other.superseded_by == null &&
      other.visibility === row.visibility &&
      claimFingerprintKey(other.fact) === rowFp,
  );
  if (hasOtherActiveSameClaim) {
    const expired = row.expired_at ? [] : await ownerCorrectionTransaction(engine, sourceId, { op: 'scoped_correction_undo', entity: row.entity_slug ?? null }, (tx) => tx.expireFactsByIds(sourceId, [row.id]));
    const marked = await recordScopedWithdrawnIdUnlocked(engine, sourceId, row.id);
    return expired.length > 0 || marked;
  }
  const res = await ownerCorrectionTransaction(engine, sourceId, null, (tx) => recordFactWithdrawal(tx, row.id, sourceId, false));
  return res.withdrawn;
}

export async function withdrawScopedCorrection(
  engine: BrainEngine,
  input: WithdrawScopedCorrectionInput,
): Promise<WithdrawScopedCorrectionResult> {
  if (input.remote !== false) {
    return { withdrawn_fact_ids: [], retired_rule_refs: [] };
  }
  const sourceId = input.source_id ?? 'default';
  const withdrawnIds: number[] = [];
  const retiredRefs = new Set<string>();
  const explicitRuleRef = canonicalRuleRef(input.rule_ref) ?? null;
  let resolvedRuleRef = explicitRuleRef;

  const { retireRule, withScopedCaptureLease } = await import('../rules/correct.ts');

  // Perform target inspection + atomic withdrawal INSIDE withScopedCaptureLease so a concurrent
  // captureScopedCorrection cannot supersede target between check and withdrawal (zero TOCTOU).
  await withScopedCaptureLease(engine, sourceId, async () => {
    const { rows: allPrefRows } = await scanPreferenceFacts(engine, sourceId, { unbounded: true, activeOnly: false });
    const rowsToWithdraw: FactRow[] = [];
    const seenIds = new Set<number>();

    if (input.fact_id !== undefined) {
      const target = allPrefRows.find((r) => r.id === input.fact_id);
      const parsed = target ? parseRuleContext(target.context) : null;
      if (target && parsed) {
        rowsToWithdraw.push(target);
        seenIds.add(target.id);
        if (!resolvedRuleRef && parsed.rule_ref && target.superseded_by == null) {
          resolvedRuleRef = canonicalRuleRef(parsed.rule_ref) ?? null;
        }
      }
    }

    if (resolvedRuleRef) {
      const targetAliases = normalizeRuleRefAliases(resolvedRuleRef);
      for (const r of allPrefRows) {
        if (seenIds.has(r.id)) continue;
        const parsed = parseRuleContext(r.context);
        if (!parsed?.rule_ref) continue;
        const rowAliases = normalizeRuleRefAliases(parsed.rule_ref);
        let matches = false;
        for (const alias of rowAliases) {
          if (targetAliases.has(alias)) {
            matches = true;
            break;
          }
        }
        if (matches) {
          rowsToWithdraw.push(r);
          seenIds.add(r.id);
        }
      }
    }

    if (rowsToWithdraw.length > 0) {
      const { trusted: trustedWithdrawRows, enrichmentFailed } = await filterTrustedOwnerRows(engine, rowsToWithdraw);
      if (enrichmentFailed) {
        throw new Error('trust_enrichment_failed: unable to verify row trust before withdrawing scoped rules.');
      }
      const effectiveIds = new Set(trustedWithdrawRows.map((r) => r.id));
      const allActiveAnyKind = trustedWithdrawRows.length > 0 ? await scanActiveFactsAllKinds(engine, sourceId) : [];
      for (const row of trustedWithdrawRows) {
        const withdrew = await withdrawSingleScopedRowUnlocked(engine, sourceId, row, allActiveAnyKind, effectiveIds);
        if (withdrew && !withdrawnIds.includes(row.id)) {
          withdrawnIds.push(row.id);
        }
      }
    }
    if (resolvedRuleRef && withdrawnIds.length > 0) {
      retiredRefs.add(resolvedRuleRef);
    }
  });

  // Retire linked standing rule AFTER releasing withScopedCaptureLease (zero nested locks;
  // retireRule acquires withRuleLease -> withScopedCaptureLease cleanly and idempotently).
  if (resolvedRuleRef) {
    const bareId = resolvedRuleRef.replace(/^rules\//i, '');
    if (ruleSlugOf(bareId)) {
      try {
        const retired = await retireRule(engine, bareId, { sourceId });
        retiredRefs.add(bareId);
        const alreadyWithdrawn = Array.isArray(retired?.withdrawn_fact_ids)
          ? (retired.withdrawn_fact_ids as number[])
          : [];
        for (const id of alreadyWithdrawn) {
          if (!withdrawnIds.includes(id)) withdrawnIds.push(id);
        }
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

async function withdrawScopedFactsByRuleRefUnlocked(
  engine: BrainEngine,
  ruleRef: string | readonly string[],
  sourceId: string,
): Promise<number[]> {
  const targetAliases = normalizeRuleRefAliases(ruleRef);
  if (targetAliases.size === 0) return [];
  const { rows } = await scanPreferenceFacts(engine, sourceId, { unbounded: true, activeOnly: false });
  const matching: FactRow[] = [];
  const batchIds = new Set<number>();
  for (const r of rows) {
    const parsed = parseRuleContext(r.context);
    if (!parsed?.rule_ref) continue;
    const rowAliases = normalizeRuleRefAliases(parsed.rule_ref);
    let matches = false;
    for (const alias of rowAliases) {
      if (targetAliases.has(alias)) {
        matches = true;
        break;
      }
    }
    if (!matches) continue;
    matching.push(r);
    batchIds.add(r.id);
  }
  if (matching.length === 0) return [];
  const { trusted: trustedMatching, enrichmentFailed } = await filterTrustedOwnerRows(engine, matching);
  if (enrichmentFailed) {
    throw new Error('trust_enrichment_failed: unable to verify row trust before withdrawing scoped rules.');
  }
  if (trustedMatching.length === 0) return [];
  const trustedBatchIds = new Set(trustedMatching.map((r) => r.id));
  const allActiveAnyKind = await scanActiveFactsAllKinds(engine, sourceId);
  const withdrawnIds: number[] = [];
  for (const r of trustedMatching) {
    const withdrew = await withdrawSingleScopedRowUnlocked(engine, sourceId, r, allActiveAnyKind, trustedBatchIds);
    if (withdrew) withdrawnIds.push(r.id);
  }
  return withdrawnIds;
}

export async function withdrawScopedFactsByRuleRef(
  engine: BrainEngine,
  ruleRef: string | readonly string[],
  sourceId = 'default',
  remote = true,
): Promise<number[]> {
  if (remote !== false) {
    return [];
  }
  const targetAliases = normalizeRuleRefAliases(ruleRef);
  if (targetAliases.size === 0) return [];
  const { withScopedCaptureLease } = await import('../rules/correct.ts');
  return withScopedCaptureLease(engine, sourceId, () =>
    withdrawScopedFactsByRuleRefUnlocked(engine, ruleRef, sourceId),
  );
}

/** The live fact a rule page's correction was saved as, with the rule page of the correction it replaced, or null. */
export async function findActiveScopedCorrection(engine: BrainEngine, sourceId: string, ruleRef: string): Promise<{ fact_id: number; superseded_rule_ref: string | null } | null> {
  const refOf = (r: FactRow) => canonicalRuleRef(parseRuleContext(r.context)?.rule_ref ?? undefined);
  const { rows } = await scanPreferenceFacts(engine, sourceId, { activeOnly: false, ruleMetaOnly: true });
  const saved = rows.find((r) => !r.expired_at && refOf(r) === canonicalRuleRef(ruleRef));
  if (!saved) return null;
  const replaced = rows.find((r) => r.superseded_by === saved.id);
  return { fact_id: saved.id, superseded_rule_ref: (replaced && refOf(replaced)) ?? null };
}

export interface SimilarCorrection { fact_id: number; claim: string; rule_ref: string | null; entity_slug: string | null; same_words: boolean }

/** The owner's saved corrections that share at least two distinctive words with `claim`, or repeat it. Only listed for the owner; nothing acts on it. */
export async function findSimilarScopedCorrections(engine: BrainEngine, sourceId: string, claim: string): Promise<SimilarCorrection[]> {
  const { wire } = await resolveOwnerDirectRules(engine, {
    source_id: sourceId, max_rules: 500, diagnostic_wildcard_omitted_filters: true,
    session: { room_type: 'owner_direct', remote: false, brain_audience: 'personal' },
  });
  if (wire.outcome !== 'items') return [];
  const words = tokenizeStem(claim);
  return wire.items.flatMap((it) => {
    const same_words = claimFingerprintKey(it.claim) === claimFingerprintKey(sanitizeRuleText(claim));
    if (!same_words && [...tokenizeStem(it.claim)].filter((w) => words.has(w)).length < 2) return [];
    return [{ fact_id: it.fact_id, claim: it.claim, rule_ref: canonicalRuleRef(it.rule_ref ?? undefined) ?? null, entity_slug: it.entity_slug, same_words }];
  });
}

type TenancyCheckDiagnostic = 'non_personal_brain_private_ceiling_blocked' | 'personal_tenancy_lookup_failed';

export type BrainEligibility =
  | { eligible: true }
  | { eligible: false; diagnostic: TenancyCheckDiagnostic; reason: string; why: string };

/** Whether this brain has one owner and no one else a private correction could reach, and if not, what says so. */
export async function personalBrainEligibility(engine: BrainEngine): Promise<BrainEligibility> {
  // Typed config reads only (zero executeRaw); fileCfg=null ignores an ambient host config.json.
  const no = (reason: string, why: string, diagnostic: TenancyCheckDiagnostic = 'non_personal_brain_private_ceiling_blocked'): BrainEligibility => ({ eligible: false, diagnostic, reason, why });
  try {
    const [explicitServes, derivedServes, shared, declaredAudience, owner, classified] = await Promise.all([
      engine.getConfig(SERVES_KEY),
      engine.getConfig(SERVES_DERIVED_KEY),
      brainShared(engine),
      engine.getConfig('brain.audience'),
      engine.getConfig(OWNER_MEMBER_KEY),
      classifyBrainAudience(engine, null),
    ]);
    const serves = servesPolicyFrom({
      [SERVES_KEY]: explicitServes ?? undefined,
      [SERVES_DERIVED_KEY]: derivedServes ?? undefined,
    });
    const audNorm = declaredAudience?.trim().toLowerCase() ?? '';
    if (serves.several) {
      return serves.from === 'config' ? no('serves_several', 'access.serves is set to several') : no('several_members', 'two or more people are enabled as members');
    }
    if (shared) {
      return owner?.trim() ? no('other_member', 'someone other than the owner is a member or holds a live access token')
        : no('owner_not_named', 'it has a member but no owner is named, so that member may not be the owner');
    }
    if (audNorm !== '' && audNorm !== 'personal') return no('audience_declared', 'brain.audience is not set to personal');
    if (classified.audience === 'shared') return no('shared_use', 'several different clients used it in the last 30 days, so it looks shared, and brain.audience is not set');
    if (classified.audience !== 'personal' || classified.unproven) return no('unproven', 'gbrain could not read who uses it', 'personal_tenancy_lookup_failed');
    return { eligible: true };
  } catch (err) { // silent-read-ok: fail closed to not eligible when a tenancy read errors
    rethrowCapabilityRefusal(err);
    return no('unproven', 'gbrain could not read who uses it', 'personal_tenancy_lookup_failed');
  }
}

async function verifyPersonalBrainTenancy(engine: BrainEngine): Promise<TenancyCheckDiagnostic | null> {
  const e = await personalBrainEligibility(engine);
  return e.eligible ? null : e.diagnostic;
}

async function preCheckAndScanRules(
  engine: BrainEngine,
  sourceId: string,
  signal: AbortSignal | undefined,
): Promise<{ kind: 'short_circuit'; diagnostic: ResolveOwnerDirectRulesResult['internal_diagnostic'] } | { kind: 'proceed'; rows: FactRow[]; truncated: boolean }> {
  try {
    const [explicitServes, derivedServes, declaredAudience] = await Promise.all([
      engine.getConfig(SERVES_KEY), engine.getConfig(SERVES_DERIVED_KEY), engine.getConfig('brain.audience'),
    ]);
    const servesPolicy = servesPolicyFrom({ [SERVES_KEY]: explicitServes ?? undefined, [SERVES_DERIVED_KEY]: derivedServes ?? undefined });
    const audNorm = declaredAudience?.trim().toLowerCase() ?? '';
    if (servesPolicy.several || (audNorm !== '' && audNorm !== 'personal')) {
      return { kind: 'short_circuit', diagnostic: 'non_personal_brain_private_ceiling_blocked' };
    }
  } catch (err) { // silent-read-ok: fail closed when shared-declaration read errors
    rethrowCapabilityRefusal(err);
    return { kind: 'short_circuit', diagnostic: 'personal_tenancy_lookup_failed' };
  }
  try {
    const scan = await scanPreferenceFacts(engine, sourceId, { activeOnly: false, ruleMetaOnly: true, signal });
    if (scan.aborted || signal?.aborted) return { kind: 'short_circuit', diagnostic: 'aborted' };
    if (!scan.truncated && !scan.rows.some((r) => !r.expired_at && parseRuleContext(r.context) !== null)) {
      return { kind: 'short_circuit', diagnostic: 'no_active_scoped_rules' };
    }
    return { kind: 'proceed', rows: scan.rows, truncated: scan.truncated };
  } catch (err) { // silent-read-ok: fail closed when preference scan fails
    rethrowCapabilityRefusal(err);
    return { kind: 'short_circuit', diagnostic: 'scan_failed' };
  }
}

export async function resolveOwnerDirectRules(
  engine: BrainEngine,
  input: ResolveOwnerDirectRulesInput,
): Promise<ResolveOwnerDirectRulesResult> {
  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  if (!isOwnerDirectSession(input.session)) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'non_owner_direct_session_blocked',
      active_rule_count: 0,
    };
  }

  const sourceId = input.source_id ?? 'default';
  let preScanned: { rows: FactRow[]; truncated: boolean } | null = null;
  if (input.skip_tenancy_when_no_rules === true && input.every_rule !== true) {
    const pre = await preCheckAndScanRules(engine, sourceId, input.signal);
    if (pre.kind === 'short_circuit') {
      return { wire: CONSTANT_SILENT_WIRE_ENVELOPE, internal_diagnostic: pre.diagnostic, active_rule_count: 0 };
    }
    preScanned = { rows: pre.rows, truncated: pre.truncated };
  }

  const tenancyErr = input.every_rule === true ? null : await verifyPersonalBrainTenancy(engine);
  if (tenancyErr !== null) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: tenancyErr,
      active_rule_count: 0,
    };
  }

  const targetRoom = normalizeRoomKey(input.room_key) ?? normalizeRoomKey(input.session.room_key);
  const queryProject = normalizeOptionalToken(input.project_id);
  const queryEntity = normalizeOptionalToken(input.entity_slug);
  const queryAction = normalizeScopeIdentifier(input.action_class);
  const nowMs = input.now instanceof Date
    ? input.now.getTime()
    : typeof input.now === 'string'
      ? Date.parse(input.now)
      : Date.now();
  if (input.now !== undefined && !Number.isFinite(nowMs)) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'invalid_now_timestamp',
      active_rule_count: 0,
    };
  }
  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  let rawRows: FactRow[];
  let scanTruncated: boolean;
  if (preScanned !== null) {
    rawRows = preScanned.rows;
    scanTruncated = preScanned.truncated;
  } else {
    try {
      const scan = await scanPreferenceFacts(engine, sourceId, { activeOnly: false, ruleMetaOnly: true, signal: input.signal, unbounded: input.every_rule === true });
      if (scan.aborted || input.signal?.aborted) {
        return {
          wire: CONSTANT_SILENT_WIRE_ENVELOPE,
          internal_diagnostic: 'aborted',
          active_rule_count: 0,
        };
      }
      rawRows = scan.rows;
      scanTruncated = scan.truncated;
    } catch (err) { // silent-read-ok: fail closed to CONSTANT_SILENT_WIRE_ENVELOPE when preference scan fails
      rethrowCapabilityRefusal(err);
      return {
        wire: CONSTANT_SILENT_WIRE_ENVELOPE,
        internal_diagnostic: 'scan_failed',
        active_rule_count: 0,
      };
    }
  }
  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  const { ids: scopedWithdrawnIds, failed: scopedWithdrawnFailed } = await readScopedWithdrawnIds(engine, sourceId);
  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  if (scopedWithdrawnFailed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'withdrawal_check_failed',
      active_rule_count: 0,
    };
  }

  const candidateRows = rawRows.filter((r) => {
    if (r.expired_at || scopedWithdrawnIds.has(r.id)) return false;
    if (r.valid_from && r.valid_from.getTime() > nowMs) return false;
    if (r.valid_until && r.valid_until.getTime() <= nowMs) return false;
    const parsed = parseRuleContext(r.context);
    if (!parsed || parsed.quoted === true) return false;
    const rowAudience = parsed.scope.audience_scope;
    if (rowAudience !== 'owner_direct' && rowAudience !== 'project_shared' && rowAudience !== 'world') {
      return false;
    }
    const wildcardOmitted = input.diagnostic_wildcard_omitted_filters === true;
    const includeUnfilteredEntityProject = wildcardOmitted || input.include_unfiltered_entity_and_project === true;
    const rowRoom = normalizeRoomKey(parsed.scope.room_key);
    if (rowRoom !== null && (!wildcardOmitted || targetRoom !== null) && rowRoom !== targetRoom) return false;
    const rowProject = normalizeOptionalToken(parsed.scope.project_id);
    if (rowProject !== null && (!includeUnfilteredEntityProject || queryProject !== null) && rowProject !== queryProject) return false;
    const rowEntity = normalizeOptionalToken(parsed.scope.entity_slug);
    if (rowEntity !== null && (!includeUnfilteredEntityProject || queryEntity !== null) && rowEntity !== queryEntity) return false;
    const rowAction = normalizeScopeIdentifier(parsed.scope.action_class) ?? '*';
    if (rowAction !== '*' && queryAction !== null && rowAction !== queryAction) return false;
    return true;
  });

  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  const { trusted: trustedRows, enrichmentFailed } = await filterTrustedOwnerRows(engine, candidateRows, nowMs);
  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  if (enrichmentFailed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'trust_enrichment_failed',
      active_rule_count: 0,
    };
  }

  const { rows: activeRows, checkFailed, aborted: withdrawAborted } = await filterOutWithdrawnRows(engine, sourceId, trustedRows, input.signal);
  if (withdrawAborted || input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  if (checkFailed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'withdrawal_check_failed',
      active_rule_count: 0,
    };
  }

  if (activeRows.length === 0) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: scanTruncated ? 'scan_cap_exceeded' : 'no_active_scoped_rules',
      active_rule_count: 0,
    };
  }

  activeRows.sort((a, b) => {
    const pa = parseRuleContext(a.context);
    const pb = parseRuleContext(b.context);
    const sa = DISPOSITION_STRICTNESS[pa?.disposition ?? ''] ?? 0;
    const sb = DISPOSITION_STRICTNESS[pb?.disposition ?? ''] ?? 0;
    return sb - sa || b.id - a.id;
  });
  const maxRules = input.every_rule === true ? Infinity : input.max_rules !== undefined && Number.isFinite(input.max_rules)
    ? Math.max(1, Math.min(500, Math.floor(input.max_rules)))
    : MAX_INJECTED_RULES;
  const rulesTruncated = activeRows.length > maxRules;
  const bounded = activeRows.slice(0, maxRules);
  const predBySuccessor = new Map<number, FactRow>();
  for (const hr of rawRows) {
    if (hr.superseded_by != null && !predBySuccessor.has(hr.superseded_by)) {
      predBySuccessor.set(hr.superseded_by, hr);
    }
  }
  if (input.signal?.aborted) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'aborted',
      active_rule_count: 0,
    };
  }
  const resolvedReplacesClaims = await Promise.all(
    bounded.map(async (r) => {
      if (input.signal?.aborted) return null;
      const predRow = predBySuccessor.get(r.id);
      if (!predRow) return null;
      if (scopedWithdrawnIds.has(predRow.id)) return null;
      try {
        const predWd = await engine.isFactWithdrawn(sourceId, predRow.visibility, predRow.fact, predRow.entity_slug ?? null, null);
        if (predWd) return null;
        return sanitizeRuleText(predRow.fact);
      } catch (err) { // silent-read-ok: fail closed by suppressing replaces_claim if withdrawal check errors
        rethrowCapabilityRefusal(err);
        return null;
      }
    }),
  );
  const items: ActiveScopedRuleItem[] = bounded.map((r, idx) => {
    const parsed = parseRuleContext(r.context)!;
    const validFrom = r.valid_from ? r.valid_from.toISOString() : r.created_at.toISOString();
    const safeClaim = sanitizeRuleText(r.fact);
    const safeRep = resolvedReplacesClaims[idx] ?? null;
    const safeRawProv = sanitizeRuleText(r.source || 'owner');
    const safeDisplay = sanitizeRuleText(formatCitationDisplay(validFrom, safeRawProv, r.id, safeClaim));
    const safeDisposition = sanitizeRuleText(parsed.disposition);
    const aud = (parsed.scope.audience_scope ?? 'world') as RuleAudienceScope;
    const rk = normalizeRoomKey(parsed.scope.room_key) ?? aud;
    return {
      id: `fact:${sourceId}:${r.id}`,
      fact_id: r.id,
      claim: safeClaim,
      replaces_claim: safeRep,
      disposition: safeDisposition,
      audience_scope: aud,
      room_key: rk,
      project_id: normalizeOptionalToken(parsed.scope.project_id),
      entity_slug: normalizeOptionalToken(parsed.scope.entity_slug),
      action_class: normalizeScopeIdentifier(parsed.scope.action_class) ?? '*',
      provenance_display: safeDisplay,
      raw_provenance: safeRawProv,
      valid_from: validFrom,
      visibility: r.visibility,
      rule_ref: parsed.rule_ref ?? null,
    };
  });

  return {
    wire: {
      schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
      outcome: 'items',
      provenance_envelope: TURN_CONTEXT_ENVELOPE,
      items,
      text_block: renderActiveRulesBlock(items),
    },
    internal_diagnostic: scanTruncated
      ? 'scan_cap_exceeded'
      : rulesTruncated
        ? 'active_rules_truncated'
        : null,
    active_rule_count: activeRows.length,
    valid_until: new Map(bounded.flatMap(r => r.valid_until ? [[r.id, r.valid_until.toISOString()] as const] : [])),
  };
}
