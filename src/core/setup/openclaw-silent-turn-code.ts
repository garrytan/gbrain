/**
 * openclaw-silent-turn-code.ts — the part of the generated OpenClaw plugin (openclaw-skill-plugin-code.ts) for turns no
 * person sent: which rule and pins they keep, and the opt-in read-only suggestions for cron and relay turns.
 */
export const SILENT_TURN_LOADER_JS = String.raw`
// OpenClaw continues a chat by itself: a background command or a subagent finished, a scheduled job reports, a heartbeat
// runs. Claude's thinking is bound to the system prompt, so a rule and pins that come and go there cost it every earlier
// thinking block. Such a turn therefore keeps what the chat's last user turn got, rendered from the current state: the same
// bytes unless the owner changed something. Only a turn proven to be the same asker's gets it (sameAsker): the owner's text
// never goes to somebody else's turn or chat, and the owner's own jobs are never told that they are not the owner's.
const lastUserTurn = new Map();
// The latest turn of each chat, and the turn behind each run or subagent: {asker, chat}, or nothing when it is unproven.
const latestTurn = new Map();
const turnBehind = new Map();
const NOTHING_KEPT = { tier: 'silent', shared: false };
const JOB_TOOLS = new Set(['cron', 'cron_execution', 'hook']);
const RUN_TOOLS = new Set(['exec', 'node', 'task', 'tool_handoff']);
const NEXT_STEP_TOOLS = new Set(['session_goal_continue', 'plan_completion_check']);

// The outside chat a turn's answer goes to; empty when there is none (the command line, the web chat).
function chatOf(event, ctx) {
  const pick = (k) => String((ctx && ctx[k]) || (event && event[k]) || '').toLowerCase();
  const channel = pick('channel') || pick('messageProvider');
  if (!channel || channel === 'webchat') return '';
  const chat = pick('channelId') || pick('chatId');
  return channel + '\0' + pick('accountId') + '\0' + (chat === channel ? '' : chat);
}

// Who a turn counts as, under the owner checks set right now: a turn placed under other settings proves nothing.
function askerOf(a, tier, shared) {
  return JSON.stringify([tier, shared, Array.isArray(a.owner_sender_ids) ? a.owner_sender_ids : [], a.require_owner_sender === true]);
}

// The rule and pins a turn carries: its own on a user turn (recorded for the turns after it), the last user turn's on a silent one.
// An owner turn without a sender id (the command line) can name the chat another person wrote from, so its chat is not recorded.
function systemTurnOf(event, ctx, a, key, tier, shared) {
  const last = lastUserTurn.get(key);
  let kept = NOTHING_KEPT;
  let chat = chatOf(event, ctx);
  if (tier !== 'silent') {
    const asker = askerOf(a, tier, shared);
    const sender = senderOf(event, ctx);
    const same = !!last && last.asker === asker;
    if (tier === 'owner' && sender === null) chat = same ? last.chat : '';
    const toldApart = !!((ctx && ctx.memoryAudience) || (event && event.memoryAudience)) || (Array.isArray(a.owner_sender_ids) && a.owner_sender_ids.length > 0) || a.require_owner_sender === true;
    kept = { tier, shared, asker, sender, chat, othersGoals: shared && toldApart, mixed: !!last && (last.mixed || !same) };
    remember(lastUserTurn, key, kept, SESSIONS_MAX);
  } else if (last && last.asker === askerOf(a, last.tier, last.shared) && sameAsker(event, ctx, last, key, chat)) kept = last;
  const turn = kept.asker ? { asker: kept.asker, chat: chat || kept.chat } : null;
  remember(latestTurn, key, turn, SESSIONS_MAX);
  const run = String((ctx && ctx.runId) || (event && event.runId) || '');
  if (turn && run) remember(turnBehind, key + '\0' + run, turn, SESSIONS_MAX);
  return kept;
}

// True only when OpenClaw's own turn is proven to be work of the chat's last user turn's asker, answered to nobody else:
// - a finished command: every run it names was that asker's;
// - a subagent's result: that asker's turn started this subagent run (onSubagentSpawned);
// - the next step of a goal or plan: it follows a turn of that asker and carries the same sender. OpenClaw doesn't say who
//   set the goal, so on a session the owner shares with others (othersGoals) the owner's text never goes to one;
// - a scheduled job, heartbeat or outside event is the owner's own: only while nobody else has written in this chat.
// Everything else gets nothing: a button click or form (plugin events), a message from another session, an unknown source.
function sameAsker(event, ctx, last, key, chat) {
  const pick = (k) => (ctx && ctx[k] !== undefined ? ctx[k] : event && event[k]);
  const owner = last.tier === 'owner';
  const audience = pick('memoryAudience');
  if (audience && (audience.kind === 'owner-private') !== owner) return false;
  if (owner && pick('senderIsOwner') === false) return false;
  const sender = senderOf(event, ctx);
  if (sender !== null && sender !== last.sender) return false;
  const prov = pick('inputProvenance') || {};
  const trigger = pick('trigger');
  const internal = prov.kind === 'internal_system';
  const relayed = prov.kind === 'inter_session';
  const tool = prov.sourceTool;
  const proven = (t) => !!t && t.asker === last.asker && (!chat || chat === t.chat);
  const behind = (id) => proven(turnBehind.get(key + '\0' + id));
  if (trigger === 'cron' || trigger === 'heartbeat' || (internal && JOB_TOOLS.has(tool))) return owner && !relayed && !last.mixed && proven(last);
  if (internal && NEXT_STEP_TOOLS.has(tool)) return !(owner && last.othersGoals) && sender === last.sender && proven(latestTurn.get(key));
  if ((internal && RUN_TOOLS.has(tool)) || (relayed && tool === 'exec_approval_followup')) {
    const asked = pick('execRequestOwners');
    const runs = [...(Array.isArray(asked) ? asked.map((o) => o && o.runId) : []), ...(prov.runId ? [prov.runId] : [])];
    return runs.length > 0 && runs.every(behind);
  }
  if (relayed && tool === 'subagent_announce') return behind(pick('runId'));
  // A settle wake names only the first of the subagents it reports.
  return relayed && tool === 'subagent_settle' && !last.mixed && behind(prov.sourceSessionKey);
}

// OpenClaw gives a subagent's result the run id announce:v1:<child session>:<child run>.
function onSubagentSpawned(event, ctx) {
  const parent = ctx && ctx.requesterSessionKey;
  const child = event && event.childSessionKey;
  if (typeof parent !== 'string' || !child || !event.runId) return;
  const key = agentIdOf(null, { sessionKey: parent }) + '\0' + parent.slice(0, 256);
  const turn = latestTurn.get(key);
  if (!turn) return;
  remember(turnBehind, key + '\0' + child, turn, SESSIONS_MAX);
  remember(turnBehind, key + '\0announce:v1:' + child + ':' + event.runId, turn, SESSIONS_MAX);
}

// A turn the plugin did not look at (no state for the agent, or the workspace switched GBrain off) may be anybody's.
function unseenTurn(event, ctx) {
  const agentId = agentIdOf(event, ctx);
  const key = agentId + '\0' + sessionOf(event, ctx, agentId);
  remember(lastUserTurn, key, { tier: 'silent', shared: false, mixed: true }, SESSIONS_MAX);
  latestTurn.delete(key);
}

// Opt-in fail-closed read-only eligibility for non-person agentTurn cron and relay turns (default off).
// cron requires explicit 'cron' opt-in, trigger === 'cron', an isolated ':cron:' session key (never main/group/direct),
// and absent or internal_system/cron provenance. relay requires explicit 'relay' opt-in, a non-subagent/non-webhook/non-cron
// session key, and either authoritative inter_session provenance or a ':relay' session key with no contradictory trigger/provenance.
function automatedEligible(cls, event, ctx, sessionKey, suggestIn) {
  if (cls !== 'cron' && cls !== 'relay') return false;
  if (!suggestIn.includes(cls)) return false;
  const pick = (k) => (ctx && ctx[k] !== undefined ? ctx[k] : event && event[k]);
  const trigger = pick('trigger');
  const prov = pick('inputProvenance');
  const kind = prov && typeof prov === 'object' ? prov.kind : undefined;
  const keyed = keyClassOf(sessionKey);
  if (cls === 'cron') {
    if (trigger !== 'cron' || keyed !== 'cron') return false;
    return kind === undefined || kind === 'internal_system' || kind === 'cron';
  }
  if (keyed === 'internal' || keyed === 'webhook' || keyed === 'cron') return false;
  if (kind === 'inter_session') return trigger === undefined || trigger === 'user' || trigger === 'relay' || trigger === 'inter_session';
  if (keyed === 'relay') return (trigger === undefined || trigger === 'user') && kind === undefined;
  return false;
}
`;
