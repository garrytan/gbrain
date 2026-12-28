/**
 * Shared post-upgrade warning for retired and retiring off-by-default features.
 *
 * One declarative registry covers every feature announced for removal or removed
 * after an upgrade. Only brains that actually have one of these settings switched
 * on see a warning — brains that left them off (or explicitly set an opt-out like
 * `memory.auto_writeback off`) see nothing.
 *
 * Lifecycle per entry:
 *   - `state: 'announced'`: feature still runs until its removal PR lands; warns
 *     that the setting will be ignored from the version that removes the feature.
 *   - `state: 'removed'`: feature code is gone and the setting is ignored; warns
 *     once more after upgrading into the removal version if still switched on.
 *
 * Delivered on four surfaces:
 *   1. `gbrain post-upgrade` (immediate plain-English warning block + report.warnings)
 *   2. CLI one-time notice per (brain × active id:state set) on stderr
 *   3. MCP one-time notice on stdio and per-client on HTTP (remote-redacted)
 *   4. `gbrain doctor --only behavior_changes` (read-only `warn` while active)
 */
import { createHash } from 'node:crypto';
import type { Action, Notice } from './agent-output.ts';
import type { GBrainConfig } from './config.ts';

export type RetiredFeatureState = 'announced' | 'removed';
export type RetiredFeaturePlane = 'db' | 'file' | 'env' | 'setup-ledger';

export interface RetiredFeatureContext {
  getDb: (key: string) => Promise<string | null>;
  hostCfg: GBrainConfig | null;
  env: Readonly<Record<string, string | undefined>>;
  skillLoadingLedger: ReadonlyArray<{ mode?: unknown; status?: unknown; harness?: unknown }> | null;
}

export type RetiredFeatureMatch = boolean | { plane: RetiredFeaturePlane; clearCommand: string };

export interface RetiredFeatureSpec {
  id: string;
  row: number;
  setting: string;
  plane: RetiredFeaturePlane;
  state: RetiredFeatureState;
  replacement: string;
  clearCommand: string;
  detect: (ctx: RetiredFeatureContext) => Promise<RetiredFeatureMatch>;
}

export interface ActiveRetiredFeature {
  id: string;
  row: number;
  setting: string;
  plane: RetiredFeaturePlane;
  state: RetiredFeatureState;
  replacement: string;
  clearCommand: string;
}

export const RETIRED_NOTICE_CODE = 'retired_features';
export const RETIRED_HTTP_SHOWN_KEY = 'notices.retired_features.http';
export const RETIRED_HTTP_SHOWN_CAP = 500;
export const CLIENT_ID_MAX = 128;
const DOCTOR_ARGV = ['gbrain', 'doctor', '--only', 'behavior_changes', '--json'];

function parseBoolFlag(raw: string | null | undefined): boolean | null {
  if (raw == null) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'on' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'off' || v === 'no') return false;
  return null;
}

function isTruthyFlag(raw: string | null | undefined): boolean {
  return parseBoolFlag(raw) === true;
}

function isDecideModeOnOrShadow(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  const v = raw.trim().toLowerCase();
  return v === 'on' || v === 'shadow';
}

function isPositiveInt(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0;
}

function isPositiveUnitFloat(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  const t = raw.trim().toLowerCase();
  if (!t || t === 'off' || t === 'null') return false;
  const n = Number.parseFloat(t);
  return Number.isFinite(n) && n > 0 && n <= 1;
}

function isNonEmptyJsonArray(raw: string | null | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function dbTruthy(key: string) {
  return async (ctx: RetiredFeatureContext): Promise<boolean> => isTruthyFlag(await ctx.getDb(key));
}

function dbExactTrue(key: string) {
  return async (ctx: RetiredFeatureContext): Promise<boolean> => (await ctx.getDb(key)) === 'true';
}

function dbOrEnvTruthy(dbKey: string, envKey: string) {
  return async (ctx: RetiredFeatureContext): Promise<RetiredFeatureMatch> => {
    const envParsed = parseBoolFlag(ctx.env[envKey]);
    if (envParsed === false) return false;
    const dbActive = isTruthyFlag(await ctx.getDb(dbKey));
    if (envParsed === true) {
      return {
        plane: 'env',
        clearCommand: dbActive ? `unset ${envKey} && gbrain config unset ${dbKey}` : `unset ${envKey}`,
      };
    }
    return dbActive;
  };
}

function decideSlotSpec(slot: string, row: number, replacement: string): RetiredFeatureSpec {
  const key = `decide.slots.${slot}.mode`;
  return {
    id: `decide_slot_${slot}`,
    row,
    setting: key,
    plane: 'db',
    state: 'announced',
    replacement,
    clearCommand: `gbrain config unset ${key}`,
    detect: async (ctx) => isDecideModeOnOrShadow(await ctx.getDb(key)),
  };
}

function removedSearchOption(name: string, row: number, replacement: string, envKey?: string): RetiredFeatureSpec {
  const key = `search.${name}`;
  return { id: `search_${name}`, row, setting: key, plane: 'db', state: 'removed', replacement, clearCommand: `gbrain config unset ${key}`, detect: envKey ? dbOrEnvTruthy(key, envKey) : dbTruthy(key) };
}

/**
 * The 28 off-by-default removals approved on 2026-12-23, and the removals since.
 *
 * Intentionally excluded:
 *   - `search.relational_rerank_pin` (default 3 in every search mode; not off)
 *   - `decide.slots.triage.*`, `decide.slots.conflict.*`, general `decide.*`,
 *     and `search.reranker.model typesafe:*` (all stay)
 *   - `memory.auto_writeback off` (explicit opt-out that stays)
 *   - `secrets.on_push` (different setting; stays)
 *   - `dream.drift.auto_update`, `lookback_days`, `max_per_cycle`, `budget`,
 *     `model`, and `models.drift` alone (no-ops while `dream.drift.enabled` is off)
 */
export const RETIRED_FEATURE_WARNINGS: readonly RetiredFeatureSpec[] = [
  // Row 3 & Rows 17–19 (GBRA-1848 / GBRA-2118)
  {
    id: 'memory_moment_select_or_silent',
    row: 3,
    setting: 'memory_moment.select_or_silent',
    plane: 'db',
    state: 'announced',
    replacement: 'The select-or-silent memory switch had no live caller and is going away; default turn context keeps working without it.',
    clearCommand: 'gbrain config unset memory_moment.select_or_silent',
    detect: dbOrEnvTruthy('memory_moment.select_or_silent', 'GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT'),
  },
  // Row 15 (GBRA-2079)
  decideSlotSpec(
    'recall_needed',
    15,
    'The System One recall_needed gate is going away; let the agent query GBrain directly instead of gating each turn.',
  ),
  // Row 16 (GBRA-2079 — six uncalibrated System One slots; triage & conflict stay)
  decideSlotSpec('rerank', 16, 'The System One rerank gate is going away; standard search reranking (including search.reranker.model) stays.'),
  decideSlotSpec('intent', 16, 'The System One intent gate is going away; callers pass explicit search filters and types directly.'),
  decideSlotSpec('evidence', 16, 'The System One evidence gate is going away; normal search excerpts stay.'),
  decideSlotSpec('answerable', 16, 'The System One answerable gate is going away; the agent decides whether retrieved notes answer the question.'),
  decideSlotSpec('injection', 16, 'The System One injection gate is going away; standard trust checks stay.'),
  decideSlotSpec('grounding', 16, 'The System One grounding gate is going away; standard dream quote verification stays.'),
  // Rows 17–19 (GBRA-1848 / GBRA-2118)
  {
    id: 'memory_moment_bounded_response',
    row: 17,
    setting: 'memory_moment.bounded_response',
    plane: 'db',
    state: 'announced',
    replacement: 'The bounded-memory turn-context switch had no live producer and is going away; private-page visibility helpers and default turn context stay.',
    clearCommand: 'gbrain config unset memory_moment.bounded_response',
    detect: dbOrEnvTruthy('memory_moment.bounded_response', 'GBRAIN_MEMORY_MOMENT_BOUNDED_RESPONSE'),
  },
  {
    id: 'memory_moment_pre_action_check',
    row: 18,
    setting: 'memory_moment.pre_action_check',
    plane: 'db',
    state: 'announced',
    replacement: 'The pre-action check hook switch is going away; the task ledger and correction mode keep calling the underlying check directly.',
    clearCommand: 'gbrain config unset memory_moment.pre_action_check',
    detect: dbOrEnvTruthy('memory_moment.pre_action_check', 'GBRAIN_MEMORY_MOMENT_PRE_ACTION_CHECK'),
  },
  {
    id: 'memory_moment_rule_resolution',
    row: 19,
    setting: 'memory_moment.rule_resolution',
    plane: 'db',
    state: 'announced',
    replacement: 'The scoped rule-resolution toggle is going away; default-on correction mode and the task ledger keep reading rules directly.',
    clearCommand: 'gbrain config unset memory_moment.rule_resolution',
    detect: dbOrEnvTruthy('memory_moment.rule_resolution', 'GBRAIN_MEMORY_MOMENT_RULE_RESOLUTION'),
  },
  // Row 20 (GBRA-2087)
  {
    id: 'cycle_enrich_thin',
    row: 20,
    setting: 'cycle.enrich_thin.enabled',
    plane: 'db',
    state: 'removed',
    replacement: 'Your agent fills in thin pages from your notes and keeps every line you wrote; gbrain learned names them.',
    clearCommand: 'gbrain config unset cycle.enrich_thin.enabled',
    detect: dbTruthy('cycle.enrich_thin.enabled'),
  },
  // Row 21 (GBRA-2123)
  {
    id: 'dream_drift',
    row: 21,
    setting: 'dream.drift.enabled',
    plane: 'db',
    state: 'announced',
    replacement: 'GBrain stops writing the nightly drift report. Ask your agent which of your predictions and opinions newer notes contradict. Reports already saved stay.',
    clearCommand: 'gbrain config unset dream.drift.enabled',
    detect: dbExactTrue('dream.drift.enabled'),
  },
  // Row 22 (GBRA-2087)
  {
    id: 'dream_attribution_checks',
    row: 22,
    setting: 'dream.attribution_checks',
    plane: 'db',
    state: 'announced',
    replacement: 'Nothing to do; the normal quote check stays.',
    clearCommand: 'gbrain config unset dream.attribution_checks',
    detect: dbExactTrue('dream.attribution_checks'),
  },
  // Row 23 (GBRA-2087)
  {
    id: 'cycle_synthesize_people',
    row: 23,
    setting: 'cycle.synthesize_people.enabled',
    plane: 'db',
    state: 'announced',
    replacement: 'gbrain people still lists the candidates; the agent judges them.',
    clearCommand: 'gbrain config unset cycle.synthesize_people.enabled',
    detect: dbExactTrue('cycle.synthesize_people.enabled'),
  },
  // Row 24 (GBRA-2087)
  {
    id: 'conversation_parser_llm_fallback',
    row: 24,
    setting: 'conversation_parser.llm_fallback_enabled',
    plane: 'db',
    state: 'announced',
    replacement: 'The agent reads the transcript itself.',
    clearCommand: 'gbrain config unset conversation_parser.llm_fallback_enabled',
    detect: dbExactTrue('conversation_parser.llm_fallback_enabled'),
  },
  // Row 25 (GBRA-1848)
  {
    id: 'skillopt',
    row: 25,
    setting: 'skillopt.capture_enabled / skillopt.allowed_skills',
    plane: 'db',
    state: 'announced',
    replacement: 'The built-in skill optimizer and rollout capture are going away; edit skill files directly or optimize them in your agent harness.',
    clearCommand: 'gbrain config unset skillopt.capture_enabled && gbrain config unset skillopt.allowed_skills',
    detect: async (ctx) =>
      isTruthyFlag(await ctx.getDb('skillopt.capture_enabled')) || isNonEmptyJsonArray(await ctx.getDb('skillopt.allowed_skills')),
  },
  // Row 26 (GBRA-2098)
  {
    id: 'search_autocut',
    row: 26,
    setting: 'search.autocut',
    plane: 'db',
    state: 'announced',
    replacement: 'Score-drop autocut is going away (evals showed it hurts recall); use normal limit/budget parameters instead.',
    clearCommand: 'gbrain config unset search.autocut',
    detect: dbTruthy('search.autocut'),
  },
  // Row 27 (GBRA-2098)
  {
    id: 'search_expansion',
    row: 27,
    setting: 'search.expansion',
    plane: 'db',
    state: 'announced',
    replacement: 'Model-based query expansion inside search is going away; have the agent issue follow-up queries when needed.',
    clearCommand: 'gbrain config unset search.expansion',
    detect: dbTruthy('search.expansion'),
  },
  // Row 28 (GBRA-2098)
  {
    id: 'search_crag',
    row: 28,
    setting: 'search.crag_escalation / search.crag_think',
    plane: 'db',
    state: 'announced',
    replacement: 'CRAG search escalation and deep-think retries inside search are going away; have the agent run follow-up queries or gbrain think directly.',
    clearCommand: 'gbrain config unset search.crag_escalation && gbrain config unset search.crag_think',
    detect: async (ctx) =>
      isTruthyFlag(await ctx.getDb('search.crag_escalation')) || isTruthyFlag(await ctx.getDb('search.crag_think')),
  },
  // Row 29 (GBRA-2098)
  {
    id: 'search_reranker_gate',
    row: 29,
    setting: 'search.reranker.gate',
    plane: 'db',
    state: 'announced',
    replacement: 'The shadow reranker confidence gate is going away; normal reranking continues without it.',
    clearCommand: 'gbrain config unset search.reranker.gate',
    detect: async (ctx) => {
      const raw = (await ctx.getDb('search.reranker.gate'))?.trim().toLowerCase();
      return !!raw && raw !== 'off' && raw !== 'false' && raw !== '0';
    },
  },
  // Row 30 (GBRA-2098 — supports both host config.json search.adaptive_return and DB search.adaptive_return, file > DB)
  {
    id: 'search_adaptive_return',
    row: 30,
    setting: 'search.adaptive_return',
    plane: 'db',
    state: 'announced',
    replacement: 'Adaptive search return capping is going away; pass explicit limit or token budget per call instead.',
    clearCommand: 'gbrain config unset search.adaptive_return',
    detect: async (ctx) => {
      const fromFile = ctx.hostCfg?.search?.adaptive_return;
      if (fromFile === false) return false;
      const dbActive = isTruthyFlag(await ctx.getDb('search.adaptive_return'));
      if (fromFile === true) {
        return {
          plane: 'file',
          clearCommand: dbActive
            ? 'remove search.adaptive_return from ~/.gbrain/config.json && gbrain config unset search.adaptive_return'
            : 'remove search.adaptive_return from ~/.gbrain/config.json',
        };
      }
      return dbActive;
    },
  },
  // Row 32 (GBRA-2098)
  {
    id: 'search_relational_orient_onehop',
    row: 32,
    setting: 'search.relational_orient_onehop',
    plane: 'db',
    state: 'announced',
    replacement: 'Bidirectional one-hop orientation is going away; standard relational search stays.',
    clearCommand: 'gbrain config unset search.relational_orient_onehop',
    detect: dbTruthy('search.relational_orient_onehop'),
  },
  // Row 33 (GBRA-2098)
  {
    id: 'search_diverse_pool_depth',
    row: 33,
    setting: 'search.diverse_pool_depth',
    plane: 'db',
    state: 'announced',
    replacement: 'Session-diverse pre-rerank pooling is going away; default search ranking stays.',
    clearCommand: 'gbrain config unset search.diverse_pool_depth',
    detect: async (ctx) => isPositiveInt(await ctx.getDb('search.diverse_pool_depth')),
  },
  // Row 34 (GBRA-2098)
  {
    id: 'search_keyword_arm_confidence_floor',
    row: 34,
    setting: 'search.keyword_arm_confidence_floor',
    plane: 'db',
    state: 'announced',
    replacement: 'The keyword-arm confidence floor knob is going away; default hybrid search ranking stays.',
    clearCommand: 'gbrain config unset search.keyword_arm_confidence_floor',
    detect: async (ctx) => isPositiveUnitFloat(await ctx.getDb('search.keyword_arm_confidence_floor')),
  },
  // Row 35 (GBRA-2098)
  {
    id: 'search_floor_ratio',
    row: 35,
    setting: 'search.floor_ratio',
    plane: 'db',
    state: 'announced',
    replacement: 'The metadata-boost floor ratio knob is going away; default hybrid search ranking stays.',
    clearCommand: 'gbrain config unset search.floor_ratio',
    detect: async (ctx) => isPositiveUnitFloat(await ctx.getDb('search.floor_ratio')),
  },
  // Row 36 (GBRA-2098 — also handled at runtime in #14217 retired-config.ts)
  {
    id: 'search_cross_modal_llm_intent',
    row: 36,
    setting: 'search.cross_modal.llm_intent',
    plane: 'db',
    state: 'announced',
    replacement: `Search looks for pictures only when the call passes ${'-'}-cross-modal image (cross_modal: "image" or "both" over MCP).`,
    clearCommand: 'gbrain config unset search.cross_modal.llm_intent',
    detect: dbTruthy('search.cross_modal.llm_intent'),
  },
  // Row 37 (GBRA-1848)
  {
    id: 'setup_skill_loading',
    row: 37,
    setting: `gbrain setup ${'-'}-skill-loading / GBRAIN_SKILL_LOADING`,
    plane: 'setup-ledger',
    state: 'announced',
    replacement: 'Separate setup skill-loading modes (spring/resolve) are going away alongside the skill resolver hook; load skills normally through your harness or gbrain bundled-skill.',
    clearCommand: `gbrain setup <harness> ${'-'}-skill-loading off`,
    detect: async (ctx) => {
      const envVal = ctx.env.GBRAIN_SKILL_LOADING?.trim().toLowerCase();
      const envActive = envVal === 'spring' || envVal === 'resolve';
      const ledgerActive = (ctx.skillLoadingLedger ?? []).some((entry) => {
        const mode = typeof entry.mode === 'string' ? entry.mode.trim().toLowerCase() : '';
        const status = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : '';
        return mode === 'spring' || mode === 'resolve' || status === 'installed';
      });
      if (envActive) {
        return {
          plane: 'env',
          clearCommand: ledgerActive
            ? `unset GBRAIN_SKILL_LOADING && gbrain setup <harness> ${'-'}-skill-loading off`
            : 'unset GBRAIN_SKILL_LOADING',
        };
      }
      return ledgerActive;
    },
  },
  // Row 38 (GBRA-2087 — NEVER warn for 'off')
  {
    id: 'memory_auto_writeback',
    row: 38,
    setting: 'memory.auto_writeback',
    plane: 'db',
    state: 'announced',
    replacement: 'The agent saves facts with remember.',
    clearCommand: 'gbrain config set memory.auto_writeback off',
    detect: async (ctx) => {
      const v = (await ctx.getDb('memory.auto_writeback'))?.trim().toLowerCase();
      return v === 'salient' || v === 'all';
    },
  },
  // Row 39 (GBRA-1848)
  {
    id: 'line_grammar',
    row: 39,
    setting: 'line_grammar.enabled',
    plane: 'db',
    state: 'announced',
    replacement: 'Typed line-grammar relation extraction is going away; use explicit links (gbrain add-link / ## Links) instead.',
    clearCommand: 'gbrain config unset line_grammar.enabled',
    detect: dbTruthy('line_grammar.enabled'),
  },
  // Row 40 (GBRA-1848)
  {
    id: 'writer_lint_on_put_page',
    row: 40,
    setting: 'writer.lint_on_put_page',
    plane: 'db',
    state: 'announced',
    replacement: 'Post-save lint advisory on put_page is going away; run gbrain lint directly when you want a lint pass.',
    clearCommand: 'gbrain config unset writer.lint_on_put_page',
    detect: dbTruthy('writer.lint_on_put_page'),
  },
  // Row 41 (GBRA-2081)
  {
    id: 'gmail_redact_credentials',
    row: 41,
    setting: 'google.gmail.redact_credentials',
    plane: 'db',
    state: 'announced',
    replacement: 'GBrain will stop hiding or refusing passwords and keys in new mail and saved pages. Text that is already hidden stays hidden.',
    clearCommand: 'gbrain config unset google.gmail.redact_credentials',
    detect: dbTruthy('google.gmail.redact_credentials'),
  },
  // Row 42 (GBRA-2081 — host config file only; NEVER secrets.on_push; unknown non-off value counts as active/block)
  {
    id: 'secrets_on_write',
    row: 42,
    setting: 'secrets.on_write',
    plane: 'file',
    state: 'announced',
    replacement: 'GBrain will stop hiding or refusing passwords and keys in new mail and saved pages. Text that is already hidden stays hidden.',
    clearCommand: 'gbrain config set secrets.on_write off',
    detect: async (ctx) => {
      const raw = (ctx.hostCfg?.secrets as { on_write?: unknown } | undefined)?.on_write;
      if (raw == null) return false;
      const v = String(raw).trim().toLowerCase();
      return v !== '' && v !== 'off';
    },
  },
  // Rows 43–48 (GBRA-2304): switched on, none of them made search clearly better in the December 2026 retest.
  removedSearchOption('alias_token_hop', 43, 'One word of a question no longer moves the page it is an alias of to the front; a question that is only the alias still finds it.'),
  removedSearchOption('keyword_phrase', 44, 'Search no longer raises text that repeats the whole question word for word; to find a passage word for word, use gbrain search --exact (search_exact over MCP).'),
  removedSearchOption('title_qualified', 45, 'A person or company named inside a longer question gets no extra raise; a question about its title still finds it.'),
  removedSearchOption('supersession_promote', 46, 'Search no longer moves the page that replaced an older one up to first place; it still ranks a replaced page lower and names the page that replaced it.', 'GBRAIN_SEARCH_SUPERSESSION_PROMOTE'),
  removedSearchOption('entity_anchoring', 47, 'Search no longer moves the page of a named person or company, and the newest pages about it, to the front when a question asks about now; normal search still finds those pages.'),
  removedSearchOption('qualified_aliases', 48, 'A phrase of several words inside a longer question no longer moves the page it is an alias of to the front; a question that is only the alias still finds it.'),
];

/** The line for a setting whose feature is gone, or null for any other key. */
export function removedSettingLine(key: string): string | null {
  const spec = RETIRED_FEATURE_WARNINGS.find(s => s.state === 'removed' && s.setting === key);
  return spec ? `${key} was removed and nothing reads it: ${spec.replacement}` : null;
}

/** Pure, read-only evaluation of retired/retiring feature specs against a caller-supplied context. */
export async function detectActiveRetiredFeaturesFromContext(
  ctx: RetiredFeatureContext,
  specs: readonly RetiredFeatureSpec[] = RETIRED_FEATURE_WARNINGS,
): Promise<ActiveRetiredFeature[]> {
  const active: ActiveRetiredFeature[] = [];
  for (const spec of specs) {
    try {
      const match = await spec.detect(ctx);
      if (match) {
        active.push({
          id: spec.id,
          row: spec.row,
          setting: spec.setting,
          plane: typeof match === 'object' ? match.plane : spec.plane,
          state: spec.state,
          replacement: spec.replacement,
          clearCommand: typeof match === 'object' ? match.clearCommand : spec.clearCommand,
        });
      }
    } catch { // silent-read-ok: one failed advisory probe never hides other retired-feature warnings
    }
  }
  return active;
}

export function retiredFeatureSignature(active: readonly Pick<ActiveRetiredFeature, 'id' | 'state'>[]): string {
  const canonical = [...active].map(a => `${a.id}:${a.state}`).sort().join(',');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function formatRetiredFeatureLine(item: ActiveRetiredFeature, opts: { remote?: boolean } = {}): string {
  const verb = item.state === 'removed'
    ? 'was removed and is ignored'
    : 'will be removed and ignored from the version that removes the feature';
  const clear = opts.remote ? '' : ` Clear: ${item.clearCommand}.`;
  return `${item.setting} ${verb}: ${item.replacement}${clear}`;
}

export function retiredFeaturesNotice(
  active: readonly ActiveRetiredFeature[],
  opts: { remote?: boolean } = {},
): Notice | null {
  if (active.length === 0) return null;
  const lines = active.map((item, idx) => `(${idx + 1}) ${formatRetiredFeatureLine(item, opts)}`);
  const why = `${active.length} retired or retiring setting${active.length === 1 ? ' is' : 's are'} switched on for this brain. `
    + lines.join(' ')
    + ' Run gbrain doctor --only behavior_changes to review this list again.';
  const fix: Action = {
    argv: DOCTOR_ARGV,
    consent: [],
    actor: opts.remote ? 'host_admin' : 'agent',
    requires_exclusive: false,
    why: 'Lists active retired settings and what to do instead; read-only.',
  };
  return { code: RETIRED_NOTICE_CODE, kind: 'safety', why, fix };
}

export type RetiredHttpShown = Record<string, { sig: string; at: string }>;

export function readRetiredHttpShown(raw: string | null): RetiredHttpShown {
  const out: RetiredHttpShown = {};
  try {
    const parsed = raw ? JSON.parse(raw) as { clients?: Record<string, unknown> } : null;
    for (const [client, entry] of Object.entries(parsed?.clients && typeof parsed.clients === 'object' ? parsed.clients : {})) {
      const e = entry as { sig?: unknown; at?: unknown };
      if (typeof e?.sig === 'string' && typeof e?.at === 'string') out[client] = { sig: e.sig, at: e.at };
    }
  } catch { /* unreadable: start fresh */ }
  return out;
}

export function recordRetiredHttpShown(raw: string | null, clientId: string, sig: string, at: string): string {
  const shown = readRetiredHttpShown(raw);
  shown[clientId] = { sig, at };
  const kept = Object.entries(shown)
    .sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0))
    .slice(0, RETIRED_HTTP_SHOWN_CAP);
  return JSON.stringify({ clients: Object.fromEntries(kept) });
}
