/**
 * openclaw-skill-list-code.ts — the part of the generated OpenClaw plugin (openclaw-skill-plugin-code.ts) that
 * applies the agent's current OpenClaw skill list to suggestions and pins on every turn.
 */
export const SKILL_LIST_LOADER_JS = String.raw`
let hostConfig = () => null;
const agentKey = (v) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

function sourceOf(a, path) {
  if (typeof path !== 'string' || !path) return null;
  for (const r of Array.isArray(a.skill_roots) ? a.skill_roots : []) {
    if (r && typeof r.dir === 'string' && (path === r.dir || path.startsWith(r.dir.endsWith('/') ? r.dir : r.dir + '/'))) return r.source;
  }
  return null;
}

// The agent's skill list in OpenClaw's current config, resolved the way OpenClaw does (src/skills/discovery/agent-filter.ts):
// the agent's own list, else agents.defaults.skills; agents.list counts only without agents.entries; null is no limit.
function hostSkillList(agentId) {
  let agents;
  try { agents = hostConfig()?.agents; } catch { return null; }
  const roster = agents?.entries !== undefined ? Object.entries(agents.entries ?? {}) : (Array.isArray(agents?.list) ? agents.list : []).map((e) => [e?.id, e]);
  const own = roster.find(([id]) => agentKey(id) === agentKey(agentId))?.[1];
  const list = own && Object.hasOwn(own, 'skills') ? own.skills : agents?.defaults?.skills;
  return Array.isArray(list) ? new Set(list.map((n) => String(n).trim())) : null;
}

// offList: OpenClaw keeps this skill from the agent (its list never limits workshop skills). unlisted: the known skills it keeps.
function skillLimitOf(a, agentId) {
  const allowed = hostSkillList(agentId);
  if (!allowed) return { offList: () => false, unlisted: [] };
  const offList = (id, path) => !allowed.has(id) && sourceOf(a, path || (a.skill_files && a.skill_files[id])) !== 'openclaw-workshop';
  return { offList, unlisted: Object.keys(a.skill_files || {}).filter((id) => offList(id)) };
}

function withoutPins(block, ids) {
  if (typeof block !== 'string' || !ids.length) return block;
  const kept = block.split('\n').filter((l) => !ids.some((id) => l.startsWith('- id: ' + JSON.stringify(id))));
  return kept.some((l) => l.startsWith('- id: ')) ? kept.join('\n') : '';
}

// A skill the worker indexed after the state was written is not in msg.hidden yet. If a reply names one the agent may not
// use, the reply is discarded and the turn asked again without it, so the allowed skills still come through. The repeat
// stays within the turn's deadline and never calls the router again.
async function askListed(slot, msg, ms, offList) {
  const end = performance.now() + ms;
  for (let left = ms; left > 0; left = Math.floor(end - performance.now())) {
    const reply = await ask(slot, { ...msg, deadlineMs: left - 5 }, left);
    const off = (Array.isArray(reply.names) ? reply.names : []).filter((n, i) => offList(n, reply.paths && reply.paths[i]));
    if (!off.length) return reply;
    try { slot.w.postMessage({ type: 'discard', id: reply.id }); } catch { /* retiring worker closed */ }
    msg = { ...msg, hidden: [...msg.hidden, ...off], router: false };
  }
  return { late: true };
}
`;
