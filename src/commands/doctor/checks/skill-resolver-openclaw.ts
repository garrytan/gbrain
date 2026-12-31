/**
 * The OpenClaw half of doctor's `skill_resolver` check: the
 * gbrain-skill-resolver plugin (src/core/setup/openclaw-skill-plugin.ts).
 * Per agent it reports the mode, the catalog's freshness and the pinned
 * count; for the plugin, whether its files exist, OpenClaw's config loads it,
 * and the library the state names is present with that sha256; and from the
 * last 24 hours of its daily logs, the turns, outcomes, error codes, the
 * deadline-miss rate and how often a suggested skill was then read, split
 * by session class, by whether OpenClaw sent a memory audience and by the
 * skill's OpenClaw source, plus the p50, p95 and p99 turn durations against
 * each agent's deadline (50 ms, 100 ms on a catalog over 200 skills). Turn
 * lines from plugin code 10 on say whether the sender was a verified owner
 * sender (owner_sender, never an id); doctor counts them, the group turns
 * from one, and every owner-only skill (by the catalog's audience and the
 * agent's owner_skill_ids) suggested on a turn that was neither the owner's
 * session nor a verified owner sender's group turn, which should stay 0.
 * Older lines without the field count as unrecorded. A live agent on OpenClaw's shared main DM session
 * (session.dmScope main) with no owner sender set warns, unless every turn
 * it logged in that window carried OpenClaw's memory audience. An agent whose
 * OpenClaw prompt lists no skills (maxSkillsPromptChars 0) while the
 * resolver is live reads "listing off, resolver live": skills reach its
 * model only through the suggestions, by path or skills_read.
 *
 * Read-only. Null when nothing of the plugin exists.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { catalogStatus } from '../../../core/skills/resolver/build.ts';
import { LARGE_CATALOG_DEADLINE_MS, LARGE_CATALOG_SKILLS, WARM_DEADLINE_MS, warmDeadlineMs } from '../../../core/skills/resolver/limits.ts';
import { logsDir } from '../../../core/skills/resolver/paths.ts';
import { OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION, OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION, OPENCLAW_POLICY_SCOPE_PLUGIN_VERSION, OPENCLAW_ROUTER_MARGIN_MS, OPENCLAW_ROUTER_PLUGIN_VERSION, OPENCLAW_SKILL_PLUGIN_CODE_VERSION } from '../../../core/setup/openclaw-skill-plugin-code.ts';
import { readResolverSection, routerSettings } from '../../../core/skills/resolver/config.ts';
import { routerTimeoutMs } from '../../../core/skills/resolver/router.ts';
import { OPENCLAW_LOG_WINDOW_MS, readOpenclawLogTail, openclawAgentPolicy, openclawGuardRuns, openclawHostDrift, openclawLoaderVersion, openclawOwnerUnverified, openclawSkillLibDir, openclawSkillPluginDir, openclawSkillPluginRegistered, readOpenclawSkillState, type OpenclawPathReads } from '../../../core/setup/openclaw-skill-plugin.ts';
import { catalogSkillIds, catalogSkills } from '../../../core/setup/skill-pins.ts';
import { effectiveSendGuard, readSendGuardOptin, SEND_GUARD_PLUGIN_VERSION, sendGuardReinstall, type SendGuardMode } from '../../../core/setup/openclaw-send-guard.ts';
import { openclawConfigPath } from '../../../core/setup/brain-first.ts';

/** A deadline-miss rate above this blocks go-live (the plan's bar) and warns here. */
export const OPENCLAW_MISS_RATE_WARN = 0.05;

export const LISTING_OFF_RESOLVER_LIVE = 'listing off, resolver live';
/** Turns that never get pins or suggestions, so they say nothing about whether OpenClaw sends a memory audience on user turns. */
const SILENT = new Set(['relay', 'cron', 'heartbeat', 'webhook', 'internal']);
/** The owner's own session classes, where owner-only skills are always allowed. */
const OWNER_CLASSES = new Set(['owner', 'main']);

interface SplitCounts { turns: number; suggested: number; would_suggest: number; reads: number; reads_of_suggested: number }
interface SourceCounts { suggested: number; would_suggest: number; reads: number; reads_of_suggested: number }

export interface OpenclawSkillView {
  plugin: 'installed' | 'files_only' | 'absent';
  /** The plugin code version in the installed index.js; older than this gbrain's, it ignores newer state fields (the rule line, brief pins, require_owner_sender). */
  loader_version: number | null;
  /** The version the gateway ran on its newest logged turn: older than the installed files until the gateway restarts. */
  running_version: number | null;
  library: 'ok' | 'missing' | 'mismatch' | 'none';
  gbrain_version: string | null;
  /** The gbrain home the plugin state belongs to (the state file's gbrain_home), null for a state written before it was recorded. */
  gbrain_home: string | null;
  agents: Array<{ id: string; mode: string; catalog: string; fresh: boolean | null; stale_reason: string | null; skills: number;
    /** The warm deadline the plugin gives this agent's turns, from its catalog's skill count. */
    deadline_ms: number; pins: number; conversation_pins: number; suggest_in: string[]; listing: 'on' | 'off'; path_reads: OpenclawPathReads; verdict: string | null; host?: { hidden: string[]; cut: string[] } | null;
    /** Live, on dmScope main, with no owner_sender_ids and no require_owner_sender, and not every recent turn had a memory audience: another person's DM may count as the owner's. */
    owner_unverified: boolean;
    /** --require-owner-sender is set in state (enforced only once a logged turn shows the gateway running version 6 or later). */
    require_owner_sender: boolean;
    /** GST-4377: the send guard the plugin applies (off unless set or opted in) and the tools scheduled runs may use without asking. */
    send_guard: SendGuardMode; send_guard_allow: string[] }>;
  recent: { turns: number; outcomes: Record<string, number>; errors: Record<string, number>; deadline_misses: number; miss_rate: number | null;
    /** Nearest-rank percentiles of the resolved turns' logged durations across every agent, null with none logged. */
    latency: { p50_ms: number; p95_ms: number; p99_ms: number } | null;
    /** The deadlines the missed turns logged (deadline_ms); empty when they came from plugin code that did not log one. */
    missed_deadlines_ms: number[]; reads: number; reads_of_suggested: number;
    by_session_class: Record<string, SplitCounts>; by_source: Record<string, SourceCounts>;
    /** Turns by whether OpenClaw sent a memory audience (host), the plugin verified the owner by sender id with none (sender), or the class came from the session key (unknown). */
    by_audience: Record<string, number>;
    /** The same split per agent. */
    by_agent_audience: Record<string, Record<string, number>>;
    /** Turns by whether the plugin verified the sender as an owner sender (owner_sender true: owner, false: other); unrecorded for lines from plugin code before version 10. */
    by_owner_sender: { owner: number; other: number; unrecorded: number };
    /** Group turns from a verified owner sender: the only conversation turns that may get owner-only suggestions. */
    group_owner_turns: number;
    /** Owner-only skills (by the catalog's audience now, and owner_skill_ids) suggested or shadow-suggested on a turn that was neither the owner's session nor a verified owner sender's group turn; should be 0. */
    owner_skills_outside_owner: number;
    /** The skill ids behind that count (at most 20). */
    owner_skills_outside_owner_ids: string[];
    /** Index rebuild events logged in the last 24 hours, and their breakdown by structured rebuild_cause (unrecorded for pre-v14 lines). */
    rebuilds: number;
    rebuilds_by_cause: Record<string, number>;
    /** The plugin code version the gateway ran on the newest turn it logged (0: a version from before turns recorded it), null with no turn logged. */
    running_version: number | null };
}

/** `configSince`: when OpenClaw's config last changed; a memory audience logged before it says nothing about the gateway the config now describes (GST-4004). `ownerOnly`: per agent, whether a skill id is kept to the owner. */
function recentOpenclaw(home: string, now: number, configSince: number, ownerOnly: Map<string, (id: string) => boolean>): OpenclawSkillView['recent'] {
  const recent: OpenclawSkillView['recent'] = { turns: 0, outcomes: {}, errors: {}, deadline_misses: 0, miss_rate: null, latency: null, missed_deadlines_ms: [], reads: 0, reads_of_suggested: 0, by_session_class: {}, by_source: {}, by_audience: {}, by_agent_audience: {},
    by_owner_sender: { owner: 0, other: 0, unrecorded: 0 }, group_owner_turns: 0, owner_skills_outside_owner: 0, owner_skills_outside_owner_ids: [], rebuilds: 0, rebuilds_by_cause: {}, running_version: null };
  const cls = (v: unknown) => (recent.by_session_class[typeof v === 'string' && v ? v : 'unknown'] ??= { turns: 0, suggested: 0, would_suggest: 0, reads: 0, reads_of_suggested: 0 });
  const src = (v: unknown) => (recent.by_source[typeof v === 'string' && v ? v : 'unknown'] ??= { suggested: 0, would_suggest: 0, reads: 0, reads_of_suggested: 0 });
  const dir = logsDir(home);
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => /^openclaw-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-2); } catch { return recent; }
  let resolved = 0;
  const durations: number[] = [];
  for (const f of files) {
    let text = '';
    try {
      text = readOpenclawLogTail(join(dir, f));
    } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let j: { at?: unknown; agent?: unknown; plugin?: unknown; outcome?: unknown; rebuild_cause?: unknown; code?: unknown; ms?: unknown; deadline_ms?: unknown; suggested?: unknown; session_class?: unknown; audience?: unknown; owner_sender?: unknown; source?: unknown; sources?: unknown };
      try { j = JSON.parse(line); } catch { continue; }
      if (typeof j.outcome !== 'string' || typeof j.at !== 'string' || now - Date.parse(j.at) > OPENCLAW_LOG_WINDOW_MS) continue;
      if (typeof j.agent === 'string') recent.running_version = Number(j.plugin) || 0;
      if (j.outcome === 'read') {
        const c = cls(j.session_class), s = src(j.source);
        recent.reads++; c.reads++; s.reads++;
        if (j.suggested === true) { recent.reads_of_suggested++; c.reads_of_suggested++; s.reads_of_suggested++; }
        continue;
      }
      if (j.outcome === 'rebuilt') {
        recent.rebuilds++;
        const cause = typeof j.rebuild_cause === 'string' && j.rebuild_cause ? j.rebuild_cause : 'unrecorded';
        recent.rebuilds_by_cause[cause] = (recent.rebuilds_by_cause[cause] ?? 0) + 1;
        continue;
      }
      if (['compaction', 'refreshed'].includes(j.outcome)) continue;
      if (j.session_class !== undefined || j.outcome !== 'error') {
        const c = cls(j.session_class);
        c.turns++;
        if (j.audience === 'host' || j.audience === 'unknown' || j.audience === 'sender') {
          recent.by_audience[j.audience] = (recent.by_audience[j.audience] ?? 0) + 1;
          if (typeof j.agent === 'string' && !SILENT.has(String(j.session_class)) && Date.parse(j.at) >= configSince) { const m = (recent.by_agent_audience[j.agent] ??= {}); m[j.audience] = (m[j.audience] ?? 0) + 1; }
        }
        const verified = j.owner_sender === true;
        recent.by_owner_sender[j.owner_sender === true ? 'owner' : j.owner_sender === false ? 'other' : 'unrecorded']++;
        if (verified && j.session_class === 'group') recent.group_owner_turns++;
        const names = Array.isArray(j.suggested) ? j.suggested : [];
        const field = j.outcome === 'would_suggest' ? 'would_suggest' : j.outcome === 'suggested' ? 'suggested' : null;
        if (field) {
          c[field]++;
          names.forEach((_, i) => { src(Array.isArray(j.sources) ? j.sources[i] : undefined)[field]++; });
          const restricted = typeof j.agent === 'string' ? ownerOnly.get(j.agent) : undefined;
          if (restricted && !OWNER_CLASSES.has(String(j.session_class)) && !(verified && j.session_class === 'group')) {
            for (const n of names) {
              if (typeof n !== 'string' || !restricted(n)) continue;
              recent.owner_skills_outside_owner++;
              if (recent.owner_skills_outside_owner_ids.length < 20 && !recent.owner_skills_outside_owner_ids.includes(n)) recent.owner_skills_outside_owner_ids.push(n);
            }
          }
        }
      }
      recent.turns++;
      recent.outcomes[j.outcome] = (recent.outcomes[j.outcome] ?? 0) + 1;
      if (typeof j.code === 'string') recent.errors[j.code] = (recent.errors[j.code] ?? 0) + 1;
      if (j.outcome === 'timeout' || j.code === 'skill_resolve_timeout') {
        recent.deadline_misses++;
        if (typeof j.deadline_ms === 'number' && !recent.missed_deadlines_ms.includes(j.deadline_ms)) recent.missed_deadlines_ms.push(j.deadline_ms);
      }
      if (!j.outcome.startsWith('skipped_') && j.outcome !== 'retry') {
        resolved++;
        if (typeof j.ms === 'number' && Number.isFinite(j.ms)) durations.push(j.ms);
      }
    }
  }
  recent.miss_rate = resolved ? recent.deadline_misses / resolved : null;
  recent.missed_deadlines_ms.sort((x, y) => x - y);
  if (durations.length) {
    durations.sort((x, y) => x - y);
    const at = (q: number) => durations[Math.min(durations.length - 1, Math.ceil(q * durations.length) - 1)]!;
    recent.latency = { p50_ms: at(0.5), p95_ms: at(0.95), p99_ms: at(0.99) };
  }
  return recent;
}

export async function openclawSkillView(home: string, now = Date.now()): Promise<OpenclawSkillView | null> {
  const state = readOpenclawSkillState(home);
  const dir = openclawSkillPluginDir();
  const files = existsSync(join(dir, 'index.js'));
  if (!state && !files) return null;
  let library: OpenclawSkillView['library'] = 'none';
  if (state) {
    const p = join(openclawSkillLibDir(home), `${state.library_sha256}.mjs`);
    try { library = createHash('sha256').update(readFileSync(p)).digest('hex') === state.library_sha256 ? 'ok' : 'mismatch'; } catch { library = 'missing'; }
  }
  const agents: OpenclawSkillView['agents'] = [];
  const loader = files ? openclawLoaderVersion() : null;
  let configSince = 0;
  try { configSince = statSync(openclawConfigPath()).mtimeMs; } catch { /* silent-read-ok: with no OpenClaw config file there is no later config to date the logged audiences against */ }
  const ownerOnly = new Map<string, (id: string) => boolean>();
  for (const [id, a] of Object.entries(state?.agents ?? {})) {
    const marked = catalogSkills(home, a.catalog)?.ownerOnly ?? new Set<string>();
    const names = a.owner_skill_ids ?? [];
    ownerOnly.set(id, (skill) => marked.has(skill) || names.some((n) => skill === n || skill.endsWith(':' + n)));
  }
  const recent = recentOpenclaw(home, now, configSince, ownerOnly);
  const guardRuns = openclawGuardRuns(loader, recent.running_version);
  const optin = readSendGuardOptin(home);
  const rs = routerSettings(readResolverSection(home), 'openclaw');
  const routerLive = rs.on && loader !== null && loader >= OPENCLAW_ROUTER_PLUGIN_VERSION && (recent.running_version === null || recent.running_version >= OPENCLAW_ROUTER_PLUGIN_VERSION);
  const routerExtra = routerLive ? routerTimeoutMs('openclaw', rs) + OPENCLAW_ROUTER_MARGIN_MS : 0;
  const legacyLargeThreshold = 500; // pregate-literal: LARGE_CATALOG_SKILLS=500 pre-v16 OpenClaw plugin threshold
  const largeThresholdV16 = loader !== null && loader >= OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION && (recent.running_version === null || recent.running_version >= OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION);
  const baseDeadlineMs = (skills: number) => (largeThresholdV16 ? warmDeadlineMs(skills) : (skills > legacyLargeThreshold ? LARGE_CATALOG_DEADLINE_MS : WARM_DEADLINE_MS));
  for (const [id, a] of Object.entries(state?.agents ?? {})) {
    const s = existsSync(join(home, 'skill-index', a.catalog, 'receipt.json')) ? await catalogStatus(a.catalog, { home }) : null;
    const ids = a.mode !== 'off' && s ? catalogSkillIds(home, a.catalog) : null;
    const host = ids ? openclawHostDrift(id, [...ids], a.exclude_ids ?? []) : null;
    const policy = openclawAgentPolicy(id);
    agents.push({ id, mode: a.mode, catalog: a.catalog, fresh: s ? s.fresh : null, stale_reason: s?.stale_reason ?? (s ? null : 'missing'), skills: s?.receipt?.skill_count ?? 0, deadline_ms: baseDeadlineMs(s?.receipt?.skill_count ?? 0) + routerExtra, pins: a.pinned_ids.length,
      conversation_pins: a.conversation_pinned_ids?.length ?? 0, suggest_in: a.suggest_classes ?? ['owner', 'conversation'],
      listing: policy.listing, path_reads: policy.path_reads, verdict: null, ...(ids ? { host } : {}), owner_unverified: openclawOwnerUnverified(id, guardRuns ? a : { ...a, require_owner_sender: false }), require_owner_sender: !!a.require_owner_sender,
      send_guard: effectiveSendGuard(a.send_guard, optin === 'unreadable' || !!optin?.has(id)).mode, send_guard_allow: Array.isArray(a.send_guard_allow) ? a.send_guard_allow : [] });
  }
  for (const a of agents) {
    const seen = recent.by_agent_audience[a.id];
    if (seen && (seen.host ?? 0) > 0 && !seen.unknown && !seen.sender) a.owner_unverified = false;
  }
  const plugin = files ? (openclawSkillPluginRegistered(dir) ? 'installed' : 'files_only') : 'absent';
  for (const a of agents) if (a.listing === 'off' && a.mode === 'live' && plugin === 'installed') a.verdict = LISTING_OFF_RESOLVER_LIVE;
  return { plugin, loader_version: loader, running_version: recent.running_version, library, gbrain_version: state?.gbrain_version ?? null, gbrain_home: state?.gbrain_home ?? null, agents, recent };
}

/** One line for doctor's message, and the problem to warn about (null when healthy). */
export function describeOpenclawSkill(v: OpenclawSkillView): { line: string; problem: { code: string; what: string; agent?: string } | null } {
  const on = v.agents.filter((a) => a.mode !== 'off');
  const agents = v.agents.map((a) => `${a.id} ${a.mode}, ${a.skills} skills, ${a.fresh === null ? 'no catalog' : a.fresh ? 'fresh' : `stale (${a.stale_reason})`}, ${a.pins} pinned${a.conversation_pins ? ` (+${a.conversation_pins} for conversations)` : ''}${a.verdict ? `, ${a.verdict}` : ''}${a.send_guard !== 'off' ? `, send guard ${a.send_guard}${a.send_guard_allow.length ? ` (scheduled runs may use ${a.send_guard_allow.join(', ')})` : ''}` : ''}`).join('; ');
  const r = v.recent;
  const miss = r.miss_rate === null ? '' : `, deadline misses ${(r.miss_rate * 100).toFixed(1)}%`;
  const latency = r.latency ? `, p50/p95/p99 ${r.latency.p50_ms}/${r.latency.p95_ms}/${r.latency.p99_ms} ms` : '';
  const reads = r.reads ? `, ${r.reads_of_suggested}/${r.reads} skill reads were suggested` : '';
  const errs = Object.entries(r.errors).map(([c, n]) => `${c} x${n}`).join(', ');
  const keyed = (r.by_audience.sender ? `, ${r.by_audience.sender} owner turns verified by sender id` : '') + (r.by_audience.unknown ? `, ${r.by_audience.unknown} without a memory audience (classed by session key)` : '')
    + (r.group_owner_turns ? `, ${r.group_owner_turns} group turns from a verified owner sender` : '') + (r.owner_skills_outside_owner ? `, ${r.owner_skills_outside_owner} owner-only suggestions outside the owner's turns` : '');
  const line = `openclaw plugin ${v.plugin}, library ${v.library}; ${agents || 'no agent'}${r.turns ? `; last 24h ${r.turns} turns${keyed}${miss}${latency}${reads}${errs ? `, ${errs}` : ''}` : ''}`;
  let problem: { code: string; what: string; agent?: string } | null = null;
  const exposed = on.find((a) => a.owner_unverified);
  const reachableByPath = (a: OpenclawSkillView['agents'][number]) => a.verdict === LISTING_OFF_RESOLVER_LIVE && a.path_reads === 'any';
  const drift = on.find((a) => a.host && ((a.host.cut.length && !reachableByPath(a)) || a.host.hidden.length));
  const names = (ids: string[]) => `${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''}`;
  const guarded = v.agents.find((a) => a.send_guard !== 'off');
  const guardBehind = (n: number | null) => n === null || n < SEND_GUARD_PLUGIN_VERSION;
  if (on.length && v.plugin !== 'installed') problem = { code: 'skill_resolver_plugin_not_installed', what: v.plugin === 'absent' ? 'the plugin files are missing' : "OpenClaw's config does not load, enable and allow the plugin" };
  else if (guarded && (guardBehind(v.loader_version) || (v.running_version !== null && guardBehind(v.running_version)))) {
    const which = guardBehind(v.loader_version) ? `the installed plugin code (${v.loader_version === null ? 'no readable version' : `version ${v.loader_version}`})` : `the plugin code the gateway ran on its newest logged turn (version ${v.running_version})`;
    problem = { code: 'skill_resolver_send_guard_outdated', agent: guarded.id, what: `agent ${guarded.id}: --send-guard ${guarded.send_guard} is set${guarded.send_guard_allow.length ? ` (--send-guard-allow ${guarded.send_guard_allow.join(', ')})` : ''}, but ${which} predates the send guard (version ${SEND_GUARD_PLUGIN_VERSION}), so no send, spend, delete or publish asks yet; run ${sendGuardReinstall(guarded.id, guarded.mode)} (keep the --workspace and --name flags you installed with), then restart the OpenClaw gateway once` };
  }
  else if (on.length && (v.loader_version === null || v.loader_version < OPENCLAW_SKILL_PLUGIN_CODE_VERSION)) problem = {
    code: 'skill_resolver_plugin_outdated',
    what: v.loader_version === 20
      ? `the installed plugin code (version 20) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so it follows a change to an agent's skill list in OpenClaw only after the next refresh, and it leaves the operator rule and pins out when OpenClaw continues a chat by itself, which costs Claude its earlier thinking; on a slow gateway it can restart the resolver worker while it is still loading, which delays skill suggestions after a gateway start`
    : v.loader_version === 21
      ? `the installed plugin code (version 21) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so it leaves the operator rule and pins out when OpenClaw continues a chat by itself, which costs Claude its earlier thinking; on a slow gateway it can restart the resolver worker while it is still loading, which delays skill suggestions after a gateway start`
    : v.loader_version === 22
      ? `the installed plugin code (version 22) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so on a slow gateway it can restart the resolver worker while it is still loading, which delays skill suggestions after a gateway start`
    : v.loader_version === 23
      ? `the installed plugin code (version 23) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so the first turn after a gateway start is slower and may get no skill suggestions`
    : v.loader_version === 24
      ? `the installed plugin code (version 24) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so a turn OpenClaw retries after its first skill lookup failed can carry the session-start brief or the suggestions twice`
    : v.loader_version === 25 || v.loader_version === 26
      ? `the installed plugin code (version ${v.loader_version}) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so each tool call the agent policy covers stops every agent twice while the gateway starts gbrain (about 160 ms each time in a gateway that uses 5 GB)${v.loader_version === 25 ? ', and a new conversation (/new, a reset) gets no suggestion the old one already had' : ''}`
    : v.loader_version !== null && v.loader_version >= OPENCLAW_POLICY_SCOPE_PLUGIN_VERSION
      ? `the installed plugin code (version ${v.loader_version}) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so its policyGuard misses updated bare-main, unprefixed-agent, and 9-slot lineage scope handling for draft_only send narrowing`
      : v.loader_version !== null && v.loader_version >= OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION
        ? `the installed plugin code (version ${v.loader_version}) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so its policyGuard does not forward OpenClaw host-scope signals for draft_only send narrowing and it may miss skill-activated.json activation tracking`
      : v.loader_version !== null && v.loader_version >= OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION
        ? `the installed plugin code (version ${v.loader_version}) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so it still respawns the resolver worker synchronously on library updates instead of pre-warming replacements asynchronously and does not record skill activations into skill-activated.json`
        : `the installed plugin code (${v.loader_version === null ? 'no readable version' : `version ${v.loader_version}`}) is older than this gbrain's (${OPENCLAW_SKILL_PLUGIN_CODE_VERSION}), so it ignores newer settings (the operator rule, --brief pins, --require-owner-sender, --owner-skill, opt-in skills.resolver.per_harness.openclaw.router), keeps the ${WARM_DEADLINE_MS} ms deadline on catalogs over ${LARGE_CATALOG_SKILLS} skills (now ${LARGE_CATALOG_DEADLINE_MS} ms), may not withdraw the owner's context on another person's turn, and its turn lines do not say whether the sender was a verified owner sender (owner_sender)`,
  };
  else if (on.length && v.running_version !== null && v.running_version < OPENCLAW_SKILL_PLUGIN_CODE_VERSION) problem = { code: 'skill_resolver_plugin_outdated', what: `the gateway still runs older plugin code (${v.running_version ? `version ${v.running_version}` : 'from before version 6'}) on its newest logged turn, so it ignores newer settings until it restarts (the warning clears after the first turn on the new code)` };
  else if (on.length && v.library !== 'ok') problem = { code: v.library === 'mismatch' ? 'skill_resolver_library_mismatch' : 'skill_resolver_library_missing', what: `the library the state names is ${v.library}` };
  else if (on.some((a) => a.fresh === null)) problem = { code: 'skill_index_missing', what: 'an agent has no catalog' };
  else if (exposed) problem = { code: 'skill_resolver_owner_unverified', agent: exposed.id, what: `agent ${exposed.id}: OpenClaw puts every direct message on this agent's main session (session.dmScope main), no owner sender is set, and its turns in the last 24 hours did not all carry OpenClaw's memory audience, so anyone who messages the agent directly gets the owner's pins, brief, operator rule and owner-only skill suggestions${exposed.require_owner_sender ? ' (--require-owner-sender is set, but no turn in the last 24 hours shows the gateway running the plugin code that enforces it; the warning clears after the first such turn)' : ''}` };
  else if (r.owner_skills_outside_owner) problem = { code: 'skill_resolver_owner_skill_outside_owner', what: `${r.owner_skills_outside_owner} owner-only skill suggestion(s) in the last 24 hours went to a turn that was neither the owner's session nor a verified owner sender's group turn: ${names(r.owner_skills_outside_owner_ids)} (a skill marked audience: owner or --owner-skill only after it was suggested also counts, and clears once those lines are a day old)` };
  else if (drift?.host) {
    const { hidden } = drift.host;
    const cut = reachableByPath(drift) ? [] : drift.host.cut;
    problem = cut.length
      ? { code: 'skill_resolver_host_load_cut', what: `agent ${drift.id}: OpenClaw no longer lists ${cut.length} skill(s) the plugin still suggests (dropped at load by skills.limits.maxCandidatesPerRoot or skills.limits.maxSkillsLoadedPerSource), so skills_read cannot open them: ${names(cut)}` }
      : { code: 'skill_resolver_host_hidden', what: `agent ${drift.id}: OpenClaw now hides ${hidden.length} skill(s) the plugin still suggests from this agent's model (ineligible on this host, outside its skill filter, or model invocation off): ${names(hidden)}` };
  }
  else if (r.miss_rate !== null && r.miss_rate > OPENCLAW_MISS_RATE_WARN && r.turns >= 20) {
    const deadlines = r.missed_deadlines_ms.length ? r.missed_deadlines_ms : [...new Set(on.map((a) => a.deadline_ms))].sort((x, y) => x - y);
    problem = { code: 'skill_resolve_timeout', what: `${(r.miss_rate * 100).toFixed(1)}% of turns missed the ${(deadlines.length ? deadlines : [WARM_DEADLINE_MS]).map((d) => `${d} ms`).join(' or ')} deadline and got no suggestions${r.latency ? ` (p50/p95/p99 ${r.latency.p50_ms}/${r.latency.p95_ms}/${r.latency.p99_ms} ms)` : ''}` };
  }
  return { line, problem };
}
