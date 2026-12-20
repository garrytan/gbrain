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
  'not', 'no', 'never', 'always', 'just', 'only', 'it', 'this', 'that', 'my', 'our', 'your',
  'with', 'by', 'from', 'at', 'as', 'every', 'about', 'me', 'we', 'you', 'i', 'please', 'can',
  'go', 'ahead', 'out', 'all', 'now', 'plan', 'change', 'hold', 'off', 'instead', 'anymore',
  'prepare', 'review', 'have', 'approval', 'make', 'sure', 'get', 'take', 'care', 'let',
  'before', 'first', 'without', 'auto', 'automatically', 'ask', 'asking', 'check', 'confirm',
  'draft', 'send', 'email', 'slack', 'message', 'reply', 'rule', 'client', 'dont', 'wait',
]);

const COMM_DOMAIN_STEMS = new Set([
  'update', 'note', 'brief', 'recap', 'statu', 'investor', 'weekly', 'communication',
  'wednesday', 'thursday', 'report', 'summary', 'digest', 'memo', 'newsletter', 'outreach',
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
  now?: string | Date;
}

export interface ResolveOwnerDirectRulesResult {
  wire: ActiveRulesWireEnvelope | ConstantSilentWireEnvelope;
  internal_diagnostic: string | null;
  active_rule_count: number;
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
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  const stems = new Set<string>();
  for (const w of words) {
    let s = w;
    if (s.endsWith('ing') && s.length > 5) s = s.slice(0, -3);
    else if (s.endsWith('ed') && s.length > 4) s = s.slice(0, -2);
    else if (s.endsWith('s') && s.length > 4 && !s.endsWith('ss')) s = s.slice(0, -1);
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
  opts: { unbounded?: boolean; activeOnly?: boolean } = {},
): Promise<{ rows: FactRow[]; truncated: boolean }> {
  const rows: FactRow[] = [];
  const seen = new Set<number>();
  const activeOnly = opts.activeOnly ?? true;
  let offset = 0;
  let pages = 0;
  while (opts.unbounded || pages < MAX_SCAN_PAGES) {
    const batch = await engine.listFactsSince(sourceId, new Date(0), {
      kinds: ['preference'],
      activeOnly,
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
): Promise<{ rows: FactRow[]; checkFailed: boolean }> {
  const out: FactRow[] = [];
  try {
    for (let i = 0; i < rows.length; i += WITHDRAW_BATCH_SIZE) {
      const slice = rows.slice(i, i + WITHDRAW_BATCH_SIZE);
      const flags = await Promise.all(
        slice.map((r) => isFactWithdrawn(engine, sourceId, r.visibility, r.fact, r.entity_slug ?? null)),
      );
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
  if (session.session_key) {
    const classified = classifySessionOwnerScope({ sessionKey: session.session_key });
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

function sanitizeRuleText(raw: string): string {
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
  if (item.project_id) parts.push(`project=${item.project_id}`);
  if (item.entity_slug) parts.push(`entity=${item.entity_slug}`);
  if (item.room_key && !AUDIENCE_ROOM_SENTINELS.has(item.room_key)) parts.push(`room=${item.room_key}`);
  if (item.action_class && item.action_class !== '*') parts.push(`action=${item.action_class}`);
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
  return (
    input.remote !== false ||
    input.quoted === true ||
    input.attributed_to === 'assistant' ||
    input.attributed_to === 'other' ||
    input.content_origin === 'tool_output' ||
    input.content_origin === 'inferred' ||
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
  const rowAudience = rowScope.audience_scope ?? 'world';
  if (rowAudience !== target.audienceScope) return false;
  const rowRoom = normalizeRoomKey(rowScope.room_key);
  if (rowRoom !== target.roomKey) return false;
  const rowProject = normalizeOptionalToken(rowScope.project_id);
  if (rowProject !== target.projectId) return false;
  const rowEntity = normalizeOptionalToken(rowScope.entity_slug);
  if (rowEntity !== target.entitySlug) return false;
  const rowAction = normalizeScopeIdentifier(rowScope.action_class) ?? '*';
  return rowAction === target.actionClass;
}

function scopeCoversTarget(existing: RuleScopeDescriptor, incoming: CaptureScopeKey): boolean {
  const exAud = existing.audience_scope ?? 'world';
  if (exAud === 'owner_direct' && incoming.audienceScope !== 'owner_direct') return false;
  if (exAud === 'project_shared' && incoming.audienceScope === 'world') return false;
  const exRoom = normalizeRoomKey(existing.room_key);
  if (exRoom !== null && exRoom !== incoming.roomKey) return false;
  const exProject = normalizeOptionalToken(existing.project_id);
  if (exProject !== null && exProject !== incoming.projectId) return false;
  const exEntity = normalizeOptionalToken(existing.entity_slug);
  if (exEntity !== null && exEntity !== incoming.entitySlug) return false;
  const exAction = normalizeScopeIdentifier(existing.action_class) ?? '*';
  if (exAction !== '*' && exAction !== incoming.actionClass) return false;
  return true;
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
          claim: r.fact,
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
  coveringRows: FactRow[],
  targetRow: FactRow | null,
): NaturalCaptureResult | null {
  if (input.explicit_loosening_confirmed === true) return null;
  const newStrictness = DISPOSITION_STRICTNESS[input.disposition] ?? 1;
  const candidates = targetRow ? [targetRow, ...coveringRows.filter((r) => r.id !== targetRow.id)] : coveringRows;
  for (const row of candidates) {
    const parsed = parseRuleContext(row.context);
    if (!parsed) continue;
    const prevStrictness = DISPOSITION_STRICTNESS[parsed.disposition] ?? 1;
    if (prevStrictness > newStrictness) {
      return {
        status: 'approval_pending',
        error_code: 'loosening_requires_confirmation',
        message: `Loosening active ${parsed.disposition} rule #${row.id} to ${input.disposition} requires explicit owner confirmation.`,
        candidates: [
          {
            fact_id: row.id,
            claim: row.fact,
            disposition: parsed.disposition,
          },
        ],
        fix: {
          next: 'ask_user',
          why: `Confirm with the owner before loosening active ${parsed.disposition} rule #${row.id} to ${input.disposition}.`,
        },
      };
    }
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

  const ruleRows = rawRows.filter((r) => !r.expired_at && parseRuleContext(r.context) !== null);
  const { trusted: allTrusted, enrichmentFailed } = await filterTrustedOwnerRows(engine, ruleRows);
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
  const coveringRows = allActiveTrusted.filter((r) => {
    const parsed = parseRuleContext(r.context);
    return parsed ? scopeCoversTarget(parsed.scope, targetScope) : false;
  });

  const { targetRow, refusal: targetRefusal } = resolveSupersessionTarget(normalizedInput, exactScopeRows);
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

  const looseningRefusal = checkLooseningGuard(normalizedInput, coveringRows, targetRow);
  if (looseningRefusal) return looseningRefusal;

  if (targetRow && targetRow.visibility !== requestedVis) {
    return {
      status: 'permission_denied',
      error_code: 'visibility_mismatch',
      message: `Cannot replace ${targetRow.visibility} rule #${targetRow.id} with ${requestedVis} rule.`,
      fix: { next: 'ask_user', why: 'Match the existing rule visibility when superseding, or retire it first.' },
    };
  }

  const targetParsed = targetRow ? parseRuleContext(targetRow.context) : null;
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
    const safeReplacesClaim = targetRow
      ? redactFindings(normalizeForGate(targetRow.fact), { highEntropy: true }).text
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

export async function captureScopedCorrection(
  engine: BrainEngine,
  input: NaturalCaptureInput,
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

  const { withScopedCaptureLease } = await import('../rules/correct.ts');
  return withScopedCaptureLease(engine, sourceId, () =>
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
    ),
  );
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

  let resolvedRuleRef = canonicalRuleRef(input.rule_ref) ?? null;
  let targetFactIsRuleMeta = false;
  if (input.fact_id !== undefined) {
    // Scan activeOnly: false so retries after transient retireRule failures still recover rule_ref
    // and we verify fact_id is actually a rule_meta:v1 preference fact before withdrawing it.
    const { rows: allPrefRows } = await scanPreferenceFacts(engine, sourceId, { unbounded: true, activeOnly: false });
    const target = allPrefRows.find((r) => r.id === input.fact_id);
    const parsed = target ? parseRuleContext(target.context) : null;
    if (parsed) {
      targetFactIsRuleMeta = true;
      if (!resolvedRuleRef && parsed.rule_ref) {
        resolvedRuleRef = canonicalRuleRef(parsed.rule_ref) ?? null;
      }
    }
  }

  // Retire linked standing rule FIRST so a transient rule_busy failure never expires the
  // scoped fact while leaving the standing rule active to resurrect.
  if (resolvedRuleRef) {
    const bareId = resolvedRuleRef.replace(/^rules\//i, '');
    if (ruleSlugOf(bareId)) {
      const { retireRule } = await import('../rules/correct.ts');
      try {
        await retireRule(engine, bareId, { sourceId });
        retiredRefs.add(bareId);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code !== 'page_not_found' && code !== 'not_found') {
          throw err;
        }
      }
    }
  }

  if (input.fact_id !== undefined && targetFactIsRuleMeta) {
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
  }

  return {
    withdrawn_fact_ids: withdrawnIds,
    retired_rule_refs: [...retiredRefs],
  };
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
  // Scan activeOnly: false so superseded predecessors sharing rule_ref are also withdrawn
  // against historical as_of queries, and offset pagination stays stable on concurrent expiry.
  const { rows } = await scanPreferenceFacts(engine, sourceId, { unbounded: true, activeOnly: false });
  const withdrawnIds: number[] = [];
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
    const res = await recordFactWithdrawal(engine, r.id, sourceId, false);
    if (res.withdrawn) withdrawnIds.push(r.id);
  }
  return withdrawnIds;
}

export async function resolveOwnerDirectRules(
  engine: BrainEngine,
  input: ResolveOwnerDirectRulesInput,
): Promise<ResolveOwnerDirectRulesResult> {
  if (!isOwnerDirectSession(input.session)) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'non_owner_direct_session_blocked',
      active_rule_count: 0,
    };
  }

  // Verify DB-authoritative single-user personal tenancy (fileCfg=null ignores ambient host config.json).
  try {
    const [serves, shared, declaredAudience, classified] = await Promise.all([
      brainServes(engine),
      brainShared(engine),
      engine.getConfig('brain.audience'),
      classifyBrainAudience(engine, null),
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

  const sourceId = input.source_id ?? 'default';
  const targetRoom = normalizeRoomKey(input.room_key) ?? normalizeRoomKey(input.session.room_key);
  const queryProject = normalizeOptionalToken(input.project_id);
  const queryEntity = normalizeOptionalToken(input.entity_slug);
  const queryAction = normalizeScopeIdentifier(input.action_class);
  const nowMs = input.now instanceof Date
    ? input.now.getTime()
    : typeof input.now === 'string'
      ? Date.parse(input.now)
      : Date.now();
  const { rows: rawRows, truncated: scanTruncated } = await scanPreferenceFacts(engine, sourceId, { activeOnly: true });

  const candidateRows = rawRows.filter((r) => {
    if (r.expired_at) return false;
    if (r.valid_from && r.valid_from.getTime() > nowMs) return false;
    if (r.valid_until && r.valid_until.getTime() <= nowMs) return false;
    const parsed = parseRuleContext(r.context);
    if (!parsed || parsed.quoted === true) return false;
    const rowAudience = parsed.scope.audience_scope;
    if (rowAudience !== 'owner_direct' && rowAudience !== 'project_shared' && rowAudience !== 'world') {
      return false;
    }
    const rowRoom = normalizeRoomKey(parsed.scope.room_key);
    if (rowRoom !== null && rowRoom !== targetRoom) return false;
    const rowProject = normalizeOptionalToken(parsed.scope.project_id);
    if (rowProject !== null && rowProject !== queryProject) return false;
    const rowEntity = normalizeOptionalToken(parsed.scope.entity_slug);
    if (rowEntity !== null && rowEntity !== queryEntity) return false;
    const rowAction = normalizeScopeIdentifier(parsed.scope.action_class) ?? '*';
    if (rowAction !== '*' && queryAction !== null && rowAction !== queryAction) return false;
    return true;
  });

  const { trusted: trustedRows, enrichmentFailed } = await filterTrustedOwnerRows(engine, candidateRows, nowMs);
  if (enrichmentFailed) {
    return {
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
      internal_diagnostic: 'trust_enrichment_failed',
      active_rule_count: 0,
    };
  }

  const { rows: activeRows, checkFailed } = await filterOutWithdrawnRows(engine, sourceId, trustedRows);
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
      internal_diagnostic: 'no_active_scoped_rules',
      active_rule_count: 0,
    };
  }

  activeRows.sort((a, b) => b.id - a.id);
  const rulesTruncated = activeRows.length > MAX_INJECTED_RULES;
  const bounded = activeRows.slice(0, MAX_INJECTED_RULES);
  const items: ActiveScopedRuleItem[] = bounded.map((r) => {
    const parsed = parseRuleContext(r.context)!;
    const validFrom = r.valid_from ? r.valid_from.toISOString() : r.created_at.toISOString();
    const safeClaim = sanitizeRuleText(r.fact);
    const safeRep = parsed.replaces_claim ? sanitizeRuleText(parsed.replaces_claim) : null;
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
  };
}
