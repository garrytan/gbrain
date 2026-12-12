/**
 * openclaw-send-guard.ts — GST-4377: the opt-in send guard of the OpenClaw skill-resolver plugin
 * (gbrain setup openclaw --send-guard off|ask|owner-direct, --send-guard-allow <tool>).
 *
 * The plugin's before_tool_call runs it after the agent policy (openclaw-skill-plugin-code.ts TOOL_GUARDS): a policy
 * block wins, and when both ask, OpenClaw shows one approval card with the stricter terms. Per agent:
 *  - off (the default): nothing changes.
 *  - ask: every call of a listed tool returns OpenClaw's requireApproval (allow-once or deny, 2 minutes); a deny, a
 *    timeout, a cancelled run or no approval route blocks the call.
 *  - owner-direct: the same, except a user turn from a verified owner sender goes straight through. Only host-derived
 *    fields count (ctx.trigger, ctx.requester and the plugin's --owner-sender ids), never message text or tool params.
 *
 * What asks is a list compiled into the plugin code (SEND_GUARD_LIST), pinned by version and sha256 digest: a newer
 * list reaches a gateway only through a gbrain release and a setup run that rewrites the plugin, so a list change never
 * silently changes what asks. Tools are matched by their exact name, or by the part after OpenClaw's server separator
 * for an MCP tool (<server>__<tool>); GBrain's own tools are never on it. OpenClaw's message tool asks by action from
 * its core-owned action vocabulary, which is the same on every channel; a send to the conversation the turn came from
 * passes only when every destination field the host can check equals that conversation.
 *
 * Opt-in is durable: setup records every agent that ever had ask or owner-direct in <gbrain home>/openclaw-send-guard.json,
 * so when the plugin state is missing, unreadable or from a newer schema, that agent asks instead of going quiet.
 * An agent that never opted in stays off. Removing the plugin entirely removes the record too.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';

export const SEND_GUARD_MODES = ['off', 'ask', 'owner-direct'] as const;
export type SendGuardMode = (typeof SEND_GUARD_MODES)[number];
export type SendGuardClass = 'send' | 'spend' | 'delete' | 'publish';

/** The first plugin code version that enforces the send guard; an older plugin ignores the setting. */
export const SEND_GUARD_PLUGIN_VERSION = 13;
export const SEND_GUARD_OPTIN_FILE = 'openclaw-send-guard.json';
/** The value of --send-guard-allow that clears the agent's allow list. */
export const SEND_GUARD_ALLOW_NONE = 'none';

export interface SendGuardToolEntry { name: string; class: SendGuardClass; source: string }
export interface SendGuardList {
  schema: 1;
  version: number;
  tools: SendGuardToolEntry[];
  /** OpenClaw's message tool: the actions that ask, by class, the passive ones that never do, and the sends that may pass in the turn's own conversation. Any other action asks as a send. */
  message: { tool: 'message'; source: string; actions: Record<string, SendGuardClass>; passive: string[]; in_conversation: string[] };
  /** OpenClaw's cron tool: mutating and wake actions ask by class, read-only actions never do, and any unknown or missing action asks as a send. */
  cron: { tool: 'cron'; source: string; actions: Record<string, SendGuardClass>; passive: string[] };
}

const tools = (cls: SendGuardClass, source: string, names: string[]): SendGuardToolEntry[] => names.map((name) => ({ name, class: cls, source }));

/** Version 2 of the pinned outbound action list. Change it only with a version bump; the digest records every byte. */
export const SEND_GUARD_LIST: SendGuardList = {
  schema: 1,
  version: 2,
  tools: [
    ...tools('send', 'mcp-email', ['send_email', 'reply_email', 'forward_email', 'send_draft', 'gmail_send_email', 'gmail_send_message', 'gmail_send_draft']),
    ...tools('send', 'mcp-chat', ['send_message', 'post_message', 'slack_post_message', 'chat_post_message', 'send_direct_message', 'send_dm', 'send_sms', 'send_text']),
    ...tools('spend', 'mcp-payments', ['create_payment', 'create_payment_intent', 'create_charge', 'create_transfer', 'send_payment', 'send_money', 'transfer_funds', 'create_checkout_session', 'checkout', 'purchase', 'place_order']),
    ...tools('delete', 'mcp-delete', ['delete_email', 'trash_email', 'delete_message', 'delete_file', 'delete_event', 'delete_calendar_event', 'delete_document', 'delete_repository', 'empty_trash']),
    ...tools('publish', 'mcp-social', ['publish_post', 'create_post', 'create_tweet', 'post_tweet', 'publish_article', 'publish_page', 'upload_video']),
  ],
  message: {
    tool: 'message',
    source: 'openclaw-core',
    actions: {
      'send': 'send', 'broadcast': 'send', 'poll': 'send', 'reply': 'send', 'sendWithEffect': 'send', 'sendAttachment': 'send', 'thread-create': 'send',
      'thread-reply': 'send', 'sticker': 'send', 'upload-file': 'send', 'topic-create': 'send', 'event-create': 'send', 'edit': 'send',
      'unsend': 'delete', 'delete': 'delete', 'channel-delete': 'delete', 'category-delete': 'delete',
    },
    passive: ['react', 'reactions', 'read', 'pin', 'unpin', 'list-pins', 'permissions', 'thread-list', 'search', 'sticker-search', 'member-info', 'role-info',
      'emoji-list', 'channel-info', 'channel-list', 'voice-status', 'event-list', 'download-file', 'poll-vote'],
    in_conversation: ['send', 'reply', 'sendWithEffect', 'sendAttachment', 'thread-reply', 'sticker', 'upload-file'],
  },
  cron: {
    tool: 'cron',
    source: 'openclaw-core',
    actions: {
      'add': 'send', 'create': 'send', 'update': 'send', 'edit': 'send', 'run': 'send', 'wake': 'send',
      'remove': 'delete', 'delete': 'delete',
    },
    passive: ['status', 'list', 'get', 'runs', 'show', 'read'],
  },
};

export const SEND_GUARD_LIST_DIGEST = createHash('sha256').update(JSON.stringify(SEND_GUARD_LIST)).digest('hex');
export const SEND_GUARD_LIST_PIN = { version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST } as const;

/** The names --send-guard-allow accepts: every listed tool name, message, and cron. */
export const sendGuardToolNames = (): string[] => [...SEND_GUARD_LIST.tools.map((t) => t.name), SEND_GUARD_LIST.message.tool, SEND_GUARD_LIST.cron.tool];

const compactGuardTool = (s: string): string => s.trim().toLowerCase().replace(/-\d+$/, '').replace(/[-_\s]+/g, '');
const SEND_GUARD_CANONICAL = new Map<string, string>(sendGuardToolNames().map((name) => [compactGuardTool(name), name]));
export const normalizeSendGuardToolName = (raw: string): string | null => SEND_GUARD_CANONICAL.get(compactGuardTool(raw)) ?? null;

export interface SendGuardTuning { send_guard?: SendGuardMode; send_guard_allow?: string[] }

/** --send-guard and --send-guard-allow (repeatable; 'none' clears) from setup's argv: the tuning, or why it is invalid. */
export function parseSendGuardFlags(args: string[]): SendGuardTuning | string {
  const at = (f: string) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : []));
  const modes = at('--send-guard');
  const allow = at('--send-guard-allow');
  if (modes.some((m) => m === undefined || m.startsWith('--')) || allow.some((t) => t === undefined || t.startsWith('--'))) return '--send-guard needs off, ask or owner-direct, and --send-guard-allow needs a tool name (or none)';
  if (modes.length > 1) return 'pass --send-guard once';
  const mode = modes[0];
  if (mode !== undefined && !(SEND_GUARD_MODES as readonly string[]).includes(mode)) return `unknown --send-guard '${mode}'; pass off (the default), ask (every send, spend, delete or publish asks) or owner-direct (the verified owner's own turns go straight through)`;
  const names = allow as string[];
  const isNone = (n: string) => n.trim().toLowerCase() === SEND_GUARD_ALLOW_NONE;
  const hasNone = names.some(isNone);
  if (hasNone && names.length > 1) return '--send-guard-allow none clears the list; pass it alone';
  const canonical: string[] = [];
  const unknown: string[] = [];
  for (const n of names) {
    if (isNone(n)) continue;
    const hit = normalizeSendGuardToolName(n);
    if (hit) canonical.push(hit); else unknown.push(n);
  }
  if (unknown.length) return `--send-guard-allow takes a tool on the send guard's list (${unknown.join(', ')} is not); run gbrain setup openclaw --status --json to see the list`;
  if (mode === 'off' && canonical.length) return '--send-guard-allow requires an active --send-guard mode (ask or owner-direct), not off; pass --send-guard-allow none to clear it';
  return { ...(mode !== undefined ? { send_guard: mode as SendGuardMode } : {}), ...(names.length ? { send_guard_allow: hasNone ? [] : [...new Set(canonical)].sort() } : {}) };
}

/** Verify --send-guard-allow <tool> is paired with an active --send-guard mode (ask or owner-direct), either in this run or already saved on every target agent. */
export function validateSendGuardAllow(guard: SendGuardTuning, opts: { agents: string[] | 'all' | null; stateAgents: Record<string, SendGuardAgentFields & { mode?: string }>; defaultToMain: boolean }): string | null {
  if (!guard.send_guard_allow?.length) return null;
  if (guard.send_guard === 'ask' || guard.send_guard === 'owner-direct') return null;
  if (guard.send_guard === 'off') return '--send-guard-allow requires an active --send-guard mode (ask or owner-direct), not off; pass --send-guard-allow none to clear it';
  if (opts.agents === 'all') return '--send-guard-allow with --all-agents requires an active --send-guard mode (ask or owner-direct); pass --send-guard ask or --send-guard owner-direct; nothing was written';
  const active = Object.keys(opts.stateAgents).filter((id) => opts.stateAgents[id]?.mode !== 'off');
  const targets = opts.agents?.length ? opts.agents : active.length ? active : opts.defaultToMain ? ['main'] : Object.keys(opts.stateAgents);
  if (!targets.length || targets.some((id) => !sendGuardConfigured(opts.stateAgents[id]))) {
    return '--send-guard-allow requires an active --send-guard mode (ask or owner-direct); pass --send-guard ask or --send-guard owner-direct; nothing was written';
  }
  return null;
}

export interface SendGuardAgentFields { send_guard?: SendGuardMode; send_guard_allow?: string[]; send_guard_list?: { version: number; digest: string } }

/** The send-guard fields of an agent's state entry: this run's flags over the agent's earlier values, with the list this gbrain pins. Nothing when neither was ever set. */
export function sendGuardEntry(tune: SendGuardTuning, before: SendGuardAgentFields | undefined): SendGuardAgentFields {
  const mode = tune.send_guard ?? before?.send_guard;
  const prevAllow = sendGuardConfigured(before) ? before?.send_guard_allow : undefined;
  const allow = mode === 'off' ? [] : tune.send_guard_allow ?? prevAllow;
  if (mode === undefined && allow === undefined) return {};
  return { ...(mode !== undefined ? { send_guard: mode } : {}), ...(allow !== undefined ? { send_guard_allow: allow } : {}), send_guard_list: { ...SEND_GUARD_LIST_PIN } };
}

export const sendGuardOptinPath = (home: string): string => join(home, SEND_GUARD_OPTIN_FILE);

/** The agents that ever opted in (null: none recorded), or 'unreadable' for a record that exists but cannot be read, which the plugin treats as every agent. */
export function readSendGuardOptin(home: string): Set<string> | 'unreadable' | null {
  let text: string;
  try { text = readFileSync(sendGuardOptinPath(home), 'utf8'); } catch { return existsSync(sendGuardOptinPath(home)) ? 'unreadable' : null; } // silent-read-ok: a missing record is "never opted in" (null), an unreadable one is the typed 'unreadable' marker
  try {
    const j = JSON.parse(text) as { v?: unknown; agents?: unknown };
    if (j && j.v === 1 && j.agents && typeof j.agents === 'object' && !Array.isArray(j.agents)) return new Set(Object.keys(j.agents));
  } catch { /* falls through to the typed 'unreadable' marker */ } // silent-read-ok: a damaged record returns 'unreadable', which the guard reads as every agent opted in
  return 'unreadable';
}

/**
 * Add every agent the written state gives ask or owner-direct to the opt-in record (never removes one). Runs under the
 * state lock. A record that exists but cannot be read is left as it is: the plugin already treats it as every agent.
 */
export function recordSendGuardOptin(home: string, agents: Record<string, SendGuardAgentFields>, now = new Date()): string[] {
  const opted = Object.entries(agents).filter(([, a]) => a.send_guard === 'ask' || a.send_guard === 'owner-direct').map(([id]) => id);
  const known = readSendGuardOptin(home);
  if (!opted.length || known === 'unreadable') return [];
  const doc: { v: 1; agents: Record<string, { since: string }> } = { v: 1, agents: {} };
  if (known) doc.agents = JSON.parse(readFileSync(sendGuardOptinPath(home), 'utf8')).agents;
  const added = opted.filter((id) => !Object.prototype.hasOwnProperty.call(doc.agents, id));
  if (!added.length) return [];
  for (const id of added) doc.agents[id] = { since: now.toISOString() };
  atomicWriteTextFile(sendGuardOptinPath(home), `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
  chmodSync(sendGuardOptinPath(home), 0o600);
  return added;
}

/** Remove the opt-in record (the plugin itself is being removed). */
export function removeSendGuardOptin(home: string): void {
  try { unlinkSync(sendGuardOptinPath(home)); } catch { /* none */ } // silent-read-ok: removing a record that is already gone leaves the same end state
}

export type SendGuardStateRead = 'ok' | 'missing' | 'unreadable' | 'newer';

/** How the plugin reads the state file for the guard: never the last good copy, so a damaged or newer file counts as unknown. */
export function readSendGuardStateFile(path: string): { status: SendGuardStateRead; agents: Record<string, SendGuardAgentFields & { mode?: string; owner_sender_ids?: string[] }> } {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return { status: existsSync(path) ? 'unreadable' : 'missing', agents: {} }; } // silent-read-ok: the typed status says missing or unreadable, never an empty healthy state
  try {
    const s = JSON.parse(text);
    if (s && typeof s.v === 'number' && s.v > 1) return { status: 'newer', agents: {} };
    if (s && s.v === 1 && s.agents && typeof s.agents === 'object') return { status: 'ok', agents: s.agents };
  } catch { /* falls through */ } // silent-read-ok: a damaged state returns the typed 'unreadable' status
  return { status: 'unreadable', agents: {} };
}

/**
 * The mode the plugin applies to an agent, by the same rule its loader uses: a recorded mode wins (an unknown one asks);
 * with none recorded, an agent that opted in asks and every other agent is off.
 */
export function effectiveSendGuard(recorded: unknown, optedIn: boolean): { mode: SendGuardMode; reason: string | null } {
  if (recorded === 'ask' || recorded === 'owner-direct' || recorded === 'off') return { mode: recorded, reason: null };
  if (recorded !== undefined) return { mode: 'ask', reason: 'send_guard_mode_unknown' };
  return optedIn ? { mode: 'ask', reason: 'send_guard_unset' } : { mode: 'off', reason: null };
}

/** The setup command that sets an agent's send guard, and the one that reinstalls the plugin code that enforces it. */
export const sendGuardFix = (agentId: string, mode: SendGuardMode = 'ask'): string => `gbrain setup openclaw --skills-index-only --agent ${agentId} --send-guard ${mode}`;
export const sendGuardReinstall = (agentId: string, skillMode: string | null | undefined): string => skillMode === 'live' || skillMode === 'shadow'
  ? `gbrain setup openclaw --skill-loading ${skillMode === 'live' ? 'resolve' : 'shadow'} --agent ${agentId}`
  : 'the gbrain setup openclaw command you installed with';

export interface SendGuardStatusAgent {
  id: string;
  skill_mode: string | null;
  /** The mode recorded in the state (null: none). */
  send_guard: SendGuardMode | string | null;
  /** The mode the plugin applies now, cold state loss included. */
  effective: SendGuardMode;
  effective_reason: string | null;
  send_guard_allow: string[];
  /** The list version and digest recorded with the setting (null: none). */
  send_guard_list: { version: number; digest: string } | null;
  opted_in: boolean;
  owner_sender_set: boolean;
  plugin_code_version: number | null;
  running_code_version: number | null;
  /** OpenClaw's config loads the plugin, and the installed plugin code and the code the gateway ran since it was installed both enforce the guard (and it is not off). */
  enforced: boolean;
  /** The send-guard list version the running gateway enforces (1 on v13 code, current list version on current code), or null when not enforced. */
  enforced_list_version: number | null;
  /** True when the guard is enforced on older running code (for example v13 enforcing list v1) and a gateway restart is needed to activate the newest list (list v2 / cron). */
  list_update_pending: boolean;
  /** One line for gskills status: locked (ask), locked (owner-direct) or reminder only. */
  summary: string;
}

export interface SendGuardStatus {
  harness: 'openclaw';
  status: 'send_guard';
  state: SendGuardStateRead;
  optin: 'ok' | 'none' | 'unreadable';
  /** registered: OpenClaw's config loads, enables and allows the plugin; running_code_version counts only turns logged since the plugin files were last written. */
  plugin: { registered: boolean; installed_code_version: number | null; running_code_version: number | null; code_version: number; send_guard_min_code_version: number };
  send_guard_list: { schema: 1; version: number; digest: string; tools: SendGuardToolEntry[]; message: SendGuardList['message']; cron: SendGuardList['cron'] };
  agents: SendGuardStatusAgent[];
}

/** gbrain setup openclaw --status: each agent's send guard as the plugin applies it, and whether the gateway's plugin code enforces it. */
export function sendGuardStatus(opts: { statePath: string; home: string; loader: number | null; running: number | null; registered: boolean; codeVersion: number }): SendGuardStatus {
  const state = readSendGuardStateFile(opts.statePath);
  const optin = readSendGuardOptin(opts.home);
  const optedIn = (id: string) => optin === 'unreadable' || !!optin?.has(id);
  const ids = [...new Set([...Object.keys(state.agents), ...(optin instanceof Set ? optin : [])])].sort();
  const runs = (v: number | null) => v !== null && v >= SEND_GUARD_PLUGIN_VERSION;
  const agents = ids.map((id): SendGuardStatusAgent => {
    const a = state.agents[id];
    const recorded = a?.send_guard;
    const eff = state.status === 'ok' ? effectiveSendGuard(recorded, optedIn(id)) : effectiveSendGuard(undefined, optedIn(id));
    const reason = state.status === 'ok' ? eff.reason : eff.mode === 'off' ? null : `send_guard_state_${state.status}`;
    const activeAllow = state.status === 'ok' && reason === null && (eff.mode === 'ask' || eff.mode === 'owner-direct');
    const enforced = eff.mode !== 'off' && opts.registered && runs(opts.loader) && runs(opts.running);
    return {
      id, skill_mode: typeof a?.mode === 'string' ? a.mode : null, send_guard: typeof recorded === 'string' ? recorded : null, effective: eff.mode, effective_reason: reason,
      send_guard_allow: activeAllow && Array.isArray(a?.send_guard_allow) ? a!.send_guard_allow!.filter((t) => typeof t === 'string') : [],
      send_guard_list: a?.send_guard_list && typeof a.send_guard_list.digest === 'string' ? { version: Number(a.send_guard_list.version), digest: a.send_guard_list.digest } : null,
      opted_in: optedIn(id), owner_sender_set: Array.isArray(a?.owner_sender_ids) && a!.owner_sender_ids!.length > 0,
      plugin_code_version: opts.loader, running_code_version: opts.running, enforced,
      enforced_list_version: !enforced ? null : opts.running! >= opts.codeVersion ? SEND_GUARD_LIST.version : 1,
      list_update_pending: enforced && opts.running! < opts.codeVersion,
      summary: enforced ? `locked (${eff.mode})` : 'reminder only',
    };
  });
  return {
    harness: 'openclaw', status: 'send_guard', state: state.status, optin: optin === null ? 'none' : optin === 'unreadable' ? 'unreadable' : 'ok',
    plugin: { registered: opts.registered, installed_code_version: opts.loader, running_code_version: opts.running, code_version: opts.codeVersion, send_guard_min_code_version: SEND_GUARD_PLUGIN_VERSION },
    send_guard_list: { schema: SEND_GUARD_LIST.schema, version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST, tools: SEND_GUARD_LIST.tools, message: SEND_GUARD_LIST.message, cron: SEND_GUARD_LIST.cron },
    agents,
  };
}

/** One human line per agent for gbrain setup openclaw --status. */
export function describeSendGuardStatus(s: SendGuardStatus): string[] {
  const lines = [`send guard list v${s.send_guard_list.version} (sha256 ${s.send_guard_list.digest.slice(0, 12)}), plugin code ${s.plugin.installed_code_version ?? 'not installed'} installed, ${s.plugin.running_code_version ?? 'no turn logged'} running (enforces from ${s.plugin.send_guard_min_code_version})`];
  if (!s.agents.length && s.optin === 'unreadable') lines.push('the send guard opt-in record is unreadable and agent IDs are unknown; the fallback is ask for every agent');
  else if (!s.agents.length) lines.push('no OpenClaw agent has a send guard recorded; every agent is off');
  for (const a of s.agents) {
    const allow = a.send_guard_allow.length ? `; scheduled runs may use ${a.send_guard_allow.join(', ')}` : '';
    const why = a.effective_reason ? ` (${a.effective_reason})` : '';
    const listPending = a.list_update_pending ? `; list v${a.enforced_list_version} active until gateway restarts for list v${s.send_guard_list.version}` : '';
    lines.push(`agent ${a.id}: ${a.summary}; send guard ${a.effective}${why}${listPending}${allow}${a.effective === 'owner-direct' && !a.owner_sender_set ? '; no --owner-sender set, so every listed call asks' : ''}`);
  }
  return lines;
}

/** Whether a state file of this path holds any agent with a send guard recorded (doctor and the refresh note read it). */
export const sendGuardConfigured = (a: SendGuardAgentFields | undefined): boolean => a?.send_guard === 'ask' || a?.send_guard === 'owner-direct';


/** The send guard's code inside the plugin loader (openclaw-skill-plugin-code.ts interpolates it next to TOOL_GUARDS). Plain ES, no template literals. */
export const SEND_GUARD_LOADER_JS = String.raw`
// Send guard (GST-4377): the opt-in before_tool_call guard set per agent with gbrain setup openclaw --send-guard
// off|ask|owner-direct. Only calls of a tool on the pinned list below (and OpenClaw's message tool by action) are
// looked at; every other tool is never touched. off does nothing; ask returns requireApproval (allow-once or deny);
// owner-direct lets a user turn from a verified owner sender through (host-derived ctx.trigger and ctx.requester only,
// never message text or tool params) and asks on every other turn. Cron and heartbeat runs ask unless the host named
// the tool with --send-guard-allow. A missing, damaged or newer state file asks for an agent that ever opted in
// (the opt-in record setup keeps beside it) and leaves every other agent off. Each decision logs one metadata line:
// agent, tool, class, mode, decision, owner_sender; never a sender id, recipient or message body.
const SEND_GUARD_LIST = ${JSON.stringify(SEND_GUARD_LIST)};
const SEND_GUARD_OPTIN_PATH = join(HOME, ${JSON.stringify(SEND_GUARD_OPTIN_FILE)});
function guardCompactKey(s) {
  return String(s || '').trim().toLowerCase().replace(/-\d+$/, '').replace(/[-_\s]+/g, '');
}
const SEND_GUARD_TOOLS = new Map(SEND_GUARD_LIST.tools.map((t) => [guardCompactKey(t.name), { name: t.name, cls: t.class }]));
const SEND_GUARD_ALLOW_CANON = new Map([
  ...SEND_GUARD_LIST.tools.map((t) => [guardCompactKey(t.name), t.name]),
  [guardCompactKey(SEND_GUARD_LIST.message.tool), SEND_GUARD_LIST.message.tool],
  [guardCompactKey(SEND_GUARD_LIST.cron.tool), SEND_GUARD_LIST.cron.tool],
]);
const SEND_GUARD_MSG_ACTIONS = new Map(Object.entries(SEND_GUARD_LIST.message.actions).map(([k, v]) => [k.toLowerCase(), { action: k, cls: v }]));
const SEND_GUARD_MSG_PASSIVE = new Set(SEND_GUARD_LIST.message.passive.map((a) => a.toLowerCase()));
const SEND_GUARD_CRON_ACTIONS = new Map(Object.entries(SEND_GUARD_LIST.cron.actions).map(([k, v]) => [k.toLowerCase(), { action: k, cls: v }]));
const SEND_GUARD_CRON_PASSIVE = new Set(SEND_GUARD_LIST.cron.passive.map((a) => a.toLowerCase()));
const SEND_GUARD_SCHEDULED = new Set(['cron', 'heartbeat']);
const SEND_GUARD_REPLY_KEYS = new Set(['action', 'message', 'media', 'attachments', 'caption', 'filename', 'contentType', 'mimeType', 'presentation', 'final', 'replyTo', 'threadId', 'channel', 'accountId', 'target', 'targets', 'to', 'channelId', 'silent']);
const SEND_GUARD_TIMEOUT_MS = 120000;
const SEND_GUARD_VERB = { send: 'Send', spend: 'Spend', delete: 'Delete', publish: 'Publish' };
const SEND_GUARD_DECISION = { 'allow-once': 'allowed-once', 'allow-always': 'allowed-once', deny: 'denied', timeout: 'timeout', cancelled: 'cancelled' };
const guardSeen = new Set();
const guardRunDevices = new Map();
const guardStateCache = { key: null, value: null };
const guardOptinCache = { key: null, value: null };

// A file read keyed by its inode, size and mtime, so an atomic rewrite is always seen; text null: missing, undefined: unreadable.
function guardRead(path, cache, parse) {
  let key = 'missing';
  try { const st = statSync(path); key = st.ino + ':' + st.size + ':' + st.mtimeMs; } catch (e) { if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) key = 'error'; }
  if (key !== cache.key) {
    let text = null;
    if (key === 'error') text = undefined;
    else if (key !== 'missing') { try { text = readFileSync(path, 'utf8'); } catch { text = undefined; } }
    cache.key = key;
    cache.value = parse(text);
  }
  return cache.value;
}

function guardStateParse(text) {
  if (text === null) return { status: 'missing', agents: {} };
  try {
    const s = JSON.parse(text);
    if (s && typeof s.v === 'number' && s.v > 1) return { status: 'newer', agents: {} };
    if (s && s.v === 1 && s.agents && typeof s.agents === 'object') return { status: 'ok', agents: s.agents };
  } catch { /* unreadable */ }
  return { status: 'unreadable', agents: {} };
}

function guardOptinParse(text) {
  if (text === null) return { all: false, agents: new Set() };
  try {
    const j = JSON.parse(text);
    if (j && j.v === 1 && j.agents && typeof j.agents === 'object' && !Array.isArray(j.agents)) return { all: false, agents: new Set(Object.keys(j.agents)) };
  } catch { /* unreadable */ }
  return { all: true, agents: new Set() };
}

function guardAgentFromSession(key) {
  if (typeof key !== 'string') return '';
  const parts = key.split(':');
  if (parts[0].toLowerCase() !== 'agent' || parts.length < 3) return '';
  return parts[1].trim();
}

function guardAgentIdOf(event, ctx) {
  const direct = (ctx && typeof ctx.agentId === 'string' && ctx.agentId.trim())
    || (event && typeof event.agentId === 'string' && event.agentId.trim())
    || '';
  if (direct) return direct;
  return guardAgentFromSession(ctx && ctx.sessionKey) || guardAgentFromSession(event && event.sessionKey) || '';
}

// The agent's mode and settings: a recorded mode wins (one this code does not know asks); with none recorded, an agent
// that ever opted in (the record, or this process having seen it on) asks and every other agent is off. When no agent
// id is available, ask whenever any agent in the state or opt-in record has a guard active. Scheduled allow exemptions
// apply only when the recorded mode is a valid active mode (ask or owner-direct) with no fallback reason.
function guardSettingsOf(agentId) {
  const st = guardRead(STATE_PATH, guardStateCache, guardStateParse);
  const optin = guardRead(SEND_GUARD_OPTIN_PATH, guardOptinCache, guardOptinParse);
  if (!agentId) {
    const ids = new Set([...Object.keys(st.agents), ...optin.agents, ...guardSeen]);
    const anyGuarded = optin.all
      || (st.status !== 'ok' && (optin.agents.size > 0 || guardSeen.size > 0))
      || [...ids].some((id) => {
        const a = st.status === 'ok' && Object.prototype.hasOwnProperty.call(st.agents, id) && st.agents[id] && typeof st.agents[id] === 'object' ? st.agents[id] : {};
        const set = st.status === 'ok' ? a.send_guard : undefined;
        if (set === 'off') return false;
        if (set !== undefined) return true;
        return optin.agents.has(id) || guardSeen.has(id);
      });
    return { mode: anyGuarded ? 'ask' : 'off', reason: anyGuarded ? 'send_guard_agent_unknown' : null, owners: [], allow: [] };
  }
  const a = st.status === 'ok' && Object.prototype.hasOwnProperty.call(st.agents, agentId) && st.agents[agentId] && typeof st.agents[agentId] === 'object' ? st.agents[agentId] : {};
  const optedIn = optin.all || optin.agents.has(agentId) || guardSeen.has(agentId);
  const set = st.status === 'ok' ? a.send_guard : undefined;
  let mode = 'off';
  let reason = null;
  if (set === 'ask' || set === 'owner-direct') { mode = set; guardSeen.add(agentId); }
  else if (set === 'off') mode = 'off';
  else if (set !== undefined) { mode = 'ask'; reason = 'send_guard_mode_unknown'; }
  else if (optedIn) { mode = 'ask'; reason = st.status === 'ok' ? 'send_guard_unset' : 'send_guard_state_' + st.status; }
  const owners = Array.isArray(a.owner_sender_ids) ? a.owner_sender_ids.filter((o) => typeof o === 'string') : [];
  const validActive = reason === null && (mode === 'ask' || mode === 'owner-direct');
  const allow = validActive && Array.isArray(a.send_guard_allow)
    ? a.send_guard_allow.filter((t) => typeof t === 'string').map((t) => SEND_GUARD_ALLOW_CANON.get(guardCompactKey(t)) || guardCompactKey(t)).filter(Boolean)
    : [];
  return { mode, reason, owners, allow };
}

// The listed tool a call names, or null: normalized across case, hyphens, underscores, whitespace and MCP server
// prefixes (<server>__, <server>:, <server>/, <server>.), with collision suffixes (-2) dropped; GBrain's own server is
// never listed. OpenClaw's message and cron tools are classed by their action.
function guardClassOf(call) {
  const shownName = String((call && call.tool_name) || '').trim();
  let raw = shownName.toLowerCase();
  if (!raw) return null;
  if (/^mcp(?:__|[:/.])/.test(raw)) raw = raw.replace(/^mcp(?:__|[:/.])/, '');
  const parts = raw.includes('__') ? raw.split('__') : raw.includes(':') ? raw.split(':') : raw.includes('/') ? raw.split('/') : raw.includes('.') ? raw.split('.') : [raw];
  const clean = parts.map((p) => p.trim()).filter(Boolean);
  if (!clean.length) return null;
  const server = clean.length > 1 ? clean.slice(0, -1).join('.') : '';
  if (clean.length === 2 && clean[0] === 'gbrain') return null;
  const key = guardCompactKey(clean[clean.length - 1]);
  if (!key) return null;
  if (clean.length === 1 && key === SEND_GUARD_LIST.message.tool) {
    const p = call.tool_input && typeof call.tool_input === 'object' ? call.tool_input : {};
    const rawAction = typeof p.action === 'string' ? p.action.trim() : '';
    const lower = rawAction.toLowerCase();
    if (SEND_GUARD_MSG_PASSIVE.has(lower)) return null;
    const hit = lower ? SEND_GUARD_MSG_ACTIONS.get(lower) : null;
    return { tool: 'message', name: 'message', server: '', cls: hit ? hit.cls : 'send', action: !rawAction ? null : hit ? hit.action : 'unknown', shown: rawAction ? guardClip(rawAction, 32) : null };
  }
  if (clean.length === 1 && key === SEND_GUARD_LIST.cron.tool) {
    const p = call.tool_input && typeof call.tool_input === 'object' ? call.tool_input : {};
    const rawAction = typeof p.action === 'string' ? p.action.trim() : '';
    const lower = rawAction.toLowerCase();
    if (SEND_GUARD_CRON_PASSIVE.has(lower)) return null;
    const hit = lower ? SEND_GUARD_CRON_ACTIONS.get(lower) : null;
    return { tool: 'cron', name: 'cron', server: '', cls: hit ? hit.cls : 'send', action: !rawAction ? null : hit ? hit.action : 'unknown', shown: rawAction ? guardClip(rawAction, 32) : null };
  }
  const hit = SEND_GUARD_TOOLS.get(key);
  return hit ? { tool: hit.name, name: shownName.slice(0, 128), server, cls: hit.cls, action: null } : null;
}

// A verified owner sender on this tool call, from host-derived fields only: a user trigger, a requester whose sender id is
// one of the owner ids (bare, or <channel>:<id>), no senderIsOwner false, no relayed or internal provenance, no other
// sender named by the channel context, and no paired device that a run reported and then dropped (another source steered it).
function guardOwnerOf(owners, ctx) {
  if (!ctx || ctx.trigger !== 'user') return false;
  const req = ctx.requester;
  if (!req || typeof req !== 'object' || req.senderIsOwner === false) return false;
  const prov = ctx.inputProvenance;
  if (prov && typeof prov === 'object' && prov.kind && prov.kind !== 'external_user') return false;
  const sender = req.senderId === undefined || req.senderId === null || req.senderId === '' ? null : String(req.senderId);
  if (!isOwnerSender(owners, sender, null, { channel: typeof req.channel === 'string' ? req.channel : '' })) return false;
  const cc = ctx.channelContext;
  const said = cc && cc.sender && cc.sender.id;
  if (said !== undefined && said !== null && String(said) !== sender) return false;
  const run = typeof ctx.runId === 'string' ? ctx.runId : '';
  const device = typeof req.deviceId === 'string' ? req.deviceId : '';
  if (run) {
    const seen = guardRunDevices.get(run);
    if (seen !== undefined && seen !== device) return false;
    if (device && seen === undefined) remember(guardRunDevices, run, device, MEMO_MAX);
  }
  return true;
}

// The conversation a user turn came from, from the host's session key (agent:<id>:[<channel>:[<account>:]]direct|group|channel:<peer>[:thread:<id>]).
function guardConversationOf(ctx, channel) {
  const parts = String((ctx && ctx.sessionKey) || '').toLowerCase().split(':');
  if (parts[0] !== 'agent' || parts.length < 4) return null;
  let rest = parts.slice(2);
  let thread = null;
  const ti = rest.indexOf('thread');
  if (ti !== -1) { thread = rest.slice(ti + 1).join(':') || null; rest = rest.slice(0, ti); }
  const ki = rest.findIndex((x) => x === 'direct' || x === 'group' || x === 'channel');
  if (ki === -1 || ki === rest.length - 1 || ki > 2) return null;
  if (ki >= 1 && rest[0] !== channel) return null;
  return { kind: rest[ki], peer: rest.slice(ki + 1).join(':'), thread, account: ki === 2 ? rest[1] : null };
}

// A message-tool send passes only into the turn's own conversation: a user turn, a requester channel, a peer in the
// session key, no parameter outside the reply set, and every channel, account, target and thread it names equal to
// that conversation's. A send with no target goes to the current conversation; one with a target must also match the thread.
function guardSameConversation(c, call, ctx) {
  if (!SEND_GUARD_LIST.message.in_conversation.includes(c.action) || !ctx || ctx.trigger !== 'user') return false;
  const prov = ctx.inputProvenance;
  if (prov && typeof prov === 'object' && prov.kind && prov.kind !== 'external_user') return false;
  const req = ctx.requester;
  if (!req || typeof req.channel !== 'string' || !req.channel) return false;
  const lc = (v) => String(v).trim().toLowerCase();
  const channel = lc(req.channel);
  const here = guardConversationOf(ctx, channel);
  if (!here) return false;
  const p = call.tool_input && typeof call.tool_input === 'object' ? call.tool_input : {};
  for (const k of Object.keys(p)) if (!SEND_GUARD_REPLY_KEYS.has(k)) return false;
  const account = req.accountId === undefined || req.accountId === null ? null : lc(req.accountId);
  if (here.account && account !== null && account !== here.account) return false;
  if (p.channel !== undefined && lc(p.channel) !== channel) return false;
  if (p.accountId !== undefined && (account === null || lc(p.accountId) !== account)) return false;
  const named = [p.target, p.to, p.channelId, ...(Array.isArray(p.targets) ? p.targets : p.targets === undefined ? [] : [p.targets])].filter((v) => v !== undefined && v !== null && v !== '');
  const prefix = here.kind === 'direct' ? 'user:' : 'channel:';
  for (const t of named) {
    if (typeof t !== 'string' && typeof t !== 'number') return false;
    const v = lc(t);
    if (v !== here.peer && v !== channel + ':' + here.peer && v !== prefix + here.peer && v !== 'group:' + here.peer) return false;
  }
  const thread = p.threadId === undefined || p.threadId === null || p.threadId === '' ? null : lc(p.threadId);
  if (named.length ? thread !== here.thread : thread !== null && thread !== here.thread) return false;
  return true;
}

function guardClip(s, n) {
  const t = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[A-Za-z0-9_\-+/=]{24,}/g, '[redacted]').trim();
  return t.length > n ? t.slice(0, n - 1) + '\u2026' : t;
}

function guardStrings(v) {
  const list = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  return list.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => guardClip(x, 64)).filter(Boolean);
}

// Strip userinfo, path, query and fragment from webhook URLs before showing them on an approval card.
function guardSafeCronTarget(v, forceUrl) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s) return s;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
  const isUrlScheme = /^(?:https?|wss?|ftp):/i.test(s) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  const looksLikeUrl = isUrlScheme || (/[/?#]/.test(s) && /(?:@|\.[a-zA-Z]{2,}(?:[:/?#]|$))/.test(s));
  if (!forceUrl && !looksLikeUrl) return s;
  try {
    const u = isUrlScheme ? new URL(s) : new URL('https://' + s.replace(/^\/+/, ''));
    const validHost = !!u.host && !/\s/.test(u.host) && (isUrlScheme || u.hostname.includes('.') || u.hostname === 'localhost');
    if (!validHost) return '[redacted-url]';
    return hasScheme ? u.protocol + '//' + u.host : u.host;
  } catch { return '[redacted-url]'; }
}

// The approval card: the action and its target in the title, then why it asks, the recipients, a subject and a short
// preview in the description (token-like strings redacted, never a whole body), and the SDK's scope for sends, payments and posts.
function guardApproval(c, call, ctx, g, why, line) {
  const p = call.tool_input && typeof call.tool_input === 'object' ? call.tool_input : {};
  const req = ctx && ctx.requester && typeof ctx.requester === 'object' ? ctx.requester : {};
  const cronObj = (p.job && typeof p.job === 'object' ? p.job : p.patch && typeof p.patch === 'object' ? p.patch : p);
  const cronDeliv = cronObj && cronObj.delivery && typeof cronObj.delivery === 'object' ? cronObj.delivery : {};
  const isWebhookMode = String(cronDeliv.mode || cronObj.mode || '').trim().toLowerCase() === 'webhook';
  const recipients = c.tool === 'message'
    ? guardStrings([p.target, p.to, p.channelId, ...guardStrings(p.targets)].filter((x) => x !== undefined && x !== null && x !== ''))
    : c.tool === 'cron'
      ? guardStrings([
          ...[cronDeliv.to, cronObj.to].filter((x) => x !== undefined && x !== null && x !== '').map((x) => guardSafeCronTarget(x, isWebhookMode)),
          ...[cronDeliv.webhook, cronDeliv.url, cronObj.webhook, cronObj.url, p.url].filter((x) => x !== undefined && x !== null && x !== '').map((x) => guardSafeCronTarget(x, true)),
          ...[p.sessionKey, p.agentId].filter((x) => x !== undefined && x !== null && x !== ''),
        ])
      : guardStrings([].concat(guardStrings(p.to), guardStrings(p.cc), guardStrings(p.bcc), guardStrings(p.recipient), guardStrings(p.recipients), guardStrings(p.email), guardStrings(p.channel), guardStrings(p.target), guardStrings(p.phone)));
  const where = c.tool === 'message' ? guardClip(p.channel || req.channel || 'this channel', 40)
    : c.tool === 'cron' ? guardClip(cronDeliv.channel || cronDeliv.mode || cronObj.name || p.jobId || p.id || '', 40) : '';
  const target = recipients.length ? recipients.slice(0, 2).join(', ') + (recipients.length > 2 ? ' +' + (recipients.length - 2) : '') : where;
  const action = c.tool === 'message' ? 'message ' + (c.shown || 'send') : c.tool === 'cron' ? 'cron ' + (c.shown || 'add') : c.name;
  const title = guardClip(SEND_GUARD_VERB[c.cls] + ': ' + action + (target ? ' to ' + target : ''), 80);
  const preview = [p.message, p.text, p.body, p.content, p.caption, p.status].find((x) => typeof x === 'string' && x.trim());
  const amount = p.amount !== undefined && /^-?\d+(\.\d+)?$/.test(String(p.amount)) ? String(p.amount) : null;
  const currency = typeof p.currency === 'string' && /^[A-Za-z]{3,12}$/.test(p.currency) ? p.currency.toUpperCase() : null;
  const merchant = [p.merchant, p.payee, p.vendor].find((x) => typeof x === 'string' && x.trim());
  const parts = ['GBrain send guard (' + g.mode + ') on agent ' + guardClip(line.agent, 40) + ': ' + why + '.'];
  if (c.tool === 'message') parts.push('Message action ' + (c.shown || 'send (none named)') + (c.action === 'unknown' ? ' (not one the guard list names)' : '') + ' on ' + where + '.');
  else if (c.tool === 'cron') parts.push('Cron action ' + (c.shown || 'unspecified') + (c.action === 'unknown' ? ' (not one the guard list names)' : '') + (where ? ' (' + where + ')' : '') + '.');
  else parts.push('Tool ' + c.name + ' (' + c.cls + ').');
  if (recipients.length) parts.push('To: ' + recipients.slice(0, 5).join(', ') + (recipients.length > 5 ? ' and ' + (recipients.length - 5) + ' more' : '') + '.');
  if (typeof p.subject === 'string' && p.subject.trim()) parts.push('Subject: "' + guardClip(p.subject, 80) + '".');
  if (amount) parts.push('Amount: ' + amount + (currency ? ' ' + currency : '') + (merchant ? ' to ' + guardClip(merchant, 60) : '') + '.');
  if (preview) parts.push('Preview: "' + guardClip(preview, 60) + '".');
  parts.push('Allow once or deny; it expires in 2 minutes, and a timeout or no answer blocks it.');
  const scopeTarget = guardClip(c.tool === 'message' ? where : c.tool === 'cron' ? (where || 'cron') : (c.server || c.name), 128);
  const scope = c.cls === 'send' ? { kind: 'message-send', target: scopeTarget, recipientCount: recipients.length, ...(recipients.length ? { recipients: recipients.slice(0, 5) } : {}), audience: 'external' }
    : c.cls === 'spend' ? { kind: 'payment', target: merchant ? guardClip(merchant, 128) : scopeTarget, ...(amount && amount.length <= 40 ? { amount } : {}), ...(currency ? { currency } : {}) }
      : c.cls === 'publish' ? { kind: 'external-post', target: scopeTarget, visibility: 'public' } : null;
  return { requireApproval: {
    title, description: guardClip(parts.join(' '), 512), ...(scope ? { scope } : {}), severity: c.cls === 'spend' ? 'critical' : 'warning',
    allowedDecisions: ['allow-once', 'deny'], timeoutMs: SEND_GUARD_TIMEOUT_MS,
    onResolution(decision) { log({ ...line, decision: SEND_GUARD_DECISION[decision] || 'no-route' }); },
  } };
}

const GUARD_FALLBACK = { requireApproval: { title: 'GBrain send guard: approve this action', description: 'The send guard could not read this call, so it asks before it runs. Allow once or deny; a timeout or no answer blocks it.',
  severity: 'warning', allowedDecisions: ['allow-once', 'deny'], timeoutMs: SEND_GUARD_TIMEOUT_MS } };

async function sendGuard(call, event, ctx) {
  const c = guardClassOf(call);
  if (!c) return undefined;
  const agentId = guardAgentIdOf(event, ctx);
  const agent = agentId || 'unknown';
  let line = { guard: 'send', agent, tool: c.name, ...(c.action ? { action: c.action } : {}), class: c.cls, mode: 'ask', owner_sender: false, list: SEND_GUARD_LIST.version };
  try {
    const g = guardSettingsOf(agentId);
    if (g.mode === 'off') return undefined;
    const owner = guardOwnerOf(g.owners, ctx);
    line = { ...line, mode: g.mode, owner_sender: owner };
    if (c.tool === 'message' && guardSameConversation(c, call, ctx)) { log({ ...line, decision: 'allowed-same-conversation' }); return undefined; }
    const trigger = ctx && typeof ctx.trigger === 'string' ? ctx.trigger : '';
    if (!g.reason && SEND_GUARD_SCHEDULED.has(trigger) && g.allow.includes(c.tool)) { log({ ...line, decision: 'allowed-scheduled', trigger }); return undefined; }
    if (g.mode === 'owner-direct' && owner) { log({ ...line, decision: 'allowed-owner' }); return undefined; }
    const reason = g.reason || (trigger !== 'user' ? 'non_user_trigger' : g.mode === 'ask' ? 'ask' : 'not_owner');
    const why = g.reason === 'send_guard_agent_unknown' ? 'the agent id could not be read, so it asks'
      : g.reason ? 'its send guard setting could not be read, so it asks'
      : trigger !== 'user' ? 'this is a ' + (guardClip(trigger, 20) || 'non-user') + ' run, not a user turn'
      : g.mode === 'ask' ? 'every send, spend, delete or publish asks' : 'this turn is not from a verified owner sender';
    log({ ...line, decision: 'asked', reason });
    return guardApproval(c, call, ctx, g, why, line);
  } catch {
    log({ ...line, decision: 'asked', reason: 'send_guard_internal' });
    return GUARD_FALLBACK;
  }
}

// One approval card for every guard that asked: the first guard's text, the strictest severity, only the decisions
// every guard allows, the shortest timeout, and each guard's onResolution told the decision.
function mergeApprovals(list) {
  if (list.length === 1) return list[0];
  const rank = { info: 0, warning: 1, critical: 2 };
  const all = ['allow-once', 'allow-always', 'deny'];
  const severity = list.map((x) => x.severity || 'warning').reduce((a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a));
  const decisions = all.filter((d) => list.every((x) => (Array.isArray(x.allowedDecisions) ? x.allowedDecisions : all).includes(d)));
  const timeouts = list.map((x) => x.timeoutMs).filter((t) => typeof t === 'number');
  const scope = list.map((x) => x.scope).find(Boolean);
  return { ...list[0], severity, allowedDecisions: decisions.includes('deny') ? decisions : [...decisions, 'deny'],
    description: list.map((x) => String(x.description || '')).join(' ').slice(0, 512), ...(timeouts.length ? { timeoutMs: Math.min(...timeouts) } : {}), ...(scope ? { scope } : {}),
    onResolution(decision) { for (const x of list) { try { if (typeof x.onResolution === 'function') x.onResolution(decision); } catch { /* one guard's callback never stops another's */ } } } };
}
`;
