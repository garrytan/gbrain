/**
 * openclaw-silent-turn-code.ts — the part of the generated OpenClaw plugin (openclaw-skill-plugin-code.ts) for turns no
 * person sent: which rule and pins they keep, and the opt-in read-only suggestions for cron and relay turns.
 */
export const SILENT_TURN_LOADER_JS = String.raw`
// OpenClaw continues a chat by itself: a background command or a subagent finished, a scheduled job reports, a heartbeat
// runs. Claude's thinking is bound to the system prompt, so a rule and pins that come and go there cost it every earlier
// thinking block. Such a turn therefore keeps what the chat's last user turn got, rendered from the current state: the same
// bytes unless the owner changed something. It must be a turn of the same asker (sameAsker): the owner's text never goes to
// somebody else's turn, and the owner's own jobs are never told that they are not the owner's. When in doubt it gets nothing.
const lastUserTurn = new Map();
const askerOfRun = new Map();
const NOTHING_KEPT = { tier: 'silent', shared: false };
// Results of work this chat started itself. Any other message from another session may be somebody else's request.
const OWN_WORK_TOOLS = new Set(['subagent_announce', 'subagent_settle', 'agent_harness_task', 'agent_harness_completion', 'image_generate', 'music_generate', 'video_generate']);

function chatOf(event, ctx) {
  const pick = (k) => String((ctx && ctx[k]) || (event && event[k]) || '').toLowerCase();
  const channel = pick('channel') || pick('messageProvider');
  const chat = pick('chatId') || pick('channelId');
  return chat && chat !== channel && chat !== pick('messageProvider') ? channel + '\0' + pick('accountId') + '\0' + chat : '';
}

// Who a turn counts as, under the owner checks set right now: a turn placed under other settings proves nothing.
function askerOf(a, tier, shared) {
  return JSON.stringify([tier, shared, Array.isArray(a.owner_sender_ids) ? a.owner_sender_ids : [], a.require_owner_sender === true]);
}

// The rule and pins a turn carries: its own on a user turn (recorded for the turns after it), the last user turn's on a silent one.
function systemTurnOf(event, ctx, a, key, tier, shared) {
  const last = lastUserTurn.get(key);
  let kept = NOTHING_KEPT;
  if (tier !== 'silent') {
    const asker = askerOf(a, tier, shared);
    kept = { tier, shared, asker, mixed: !!last && (last.mixed || last.asker !== asker), chat: chatOf(event, ctx) };
    remember(lastUserTurn, key, kept, SESSIONS_MAX);
  } else if (last && last.asker === askerOf(a, last.tier, last.shared) && sameAsker(event, ctx, last)) kept = last;
  const run = String((ctx && ctx.runId) || (event && event.runId) || '');
  if (kept.asker && run) remember(askerOfRun, run, kept.asker, SESSIONS_MAX);
  return kept;
}

// True only when a silent turn belongs to the asker of the chat's last user turn. OpenClaw names the run that started a
// finished command: that run must have been this asker's. Without a name, nobody else may have written in this chat, and a
// chat the answer goes to must be the one the asker wrote from (on session.dmScope main several people share one session).
// Scheduled jobs, heartbeats and outside events are the owner's own, so they never count as somebody else's turn.
function sameAsker(event, ctx, last) {
  const pick = (k) => (ctx && ctx[k] !== undefined ? ctx[k] : event && event[k]);
  const owner = last.tier === 'owner';
  const audience = pick('memoryAudience');
  if (audience && (audience.kind === 'owner-private') !== owner) return false;
  if (owner && pick('senderIsOwner') === false) return false;
  const prov = pick('inputProvenance') || {};
  const trigger = pick('trigger');
  if (prov.kind === 'inter_session' && !OWN_WORK_TOOLS.has(prov.sourceTool)) return false;
  if (trigger === 'event' && prov.kind !== 'internal_system') return false;
  const scheduled = trigger === 'cron' || trigger === 'heartbeat' || prov.sourceTool === 'cron_execution';
  if (scheduled && !owner) return false;
  const asked = pick('execRequestOwners');
  const runs = [...(Array.isArray(asked) ? asked.map((o) => o && o.runId) : []), ...(prov.runId && !scheduled ? [prov.runId] : [])];
  if (runs.length) return runs.every((r) => askerOfRun.get(String(r)) === last.asker);
  if (!owner && (trigger === 'event' || (prov.kind !== 'internal_system' && prov.kind !== 'inter_session'))) return false;
  const chat = chatOf(event, ctx);
  return !last.mixed && (!chat || chat === last.chat);
}

// A turn the plugin did not look at (no state for the agent, or the workspace switched GBrain off) may be anybody's.
function unseenTurn(event, ctx) {
  const agentId = agentIdOf(event, ctx);
  remember(lastUserTurn, agentId + '\0' + sessionOf(event, ctx, agentId), { tier: 'silent', shared: false, mixed: true }, SESSIONS_MAX);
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
