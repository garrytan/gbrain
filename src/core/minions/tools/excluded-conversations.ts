/**
 * gbrain#13603: what a dream synthesis child's read tools return goes to the
 * model, so nothing of an excluded conversation page may be in it. The
 * exclusions are read before the tool runs; a failure there or in the page
 * lookup fails the call, and its result is never returned. A conversation page
 * that changed while the tool ran is left out too: the text it returned may
 * not be the text that was tested.
 */
import type { BrainEngine } from '../../engine.ts';
import { conversationRevisions, excludedConversationSlugs, loadConversationExclusions } from '../../cycle/conversation-exclusions.ts';
import { opError } from '../../ops/contract.ts';
import type { ToolDef } from '../types.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const MAX_SLUG_CHARS = 512;

/** Every string that could be a slug, wherever the tool puts it (a slug need not have a `/`). */
function slugsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') { if (value.length <= MAX_SLUG_CHARS && !value.includes('\n')) found.add(value); }
  else if (Array.isArray(value)) for (const item of value) slugsIn(item, found);
  else if (isRecord(value)) for (const [key, item] of Object.entries(value)) { slugsIn(key, found); slugsIn(item, found); }
  return found;
}

/** Whether this value is about an excluded page: it names one itself or in a nested object, not only inside a list. */
function names(value: unknown, excluded: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return excluded.has(value);
  return isRecord(value) && Object.values(value).some(item => names(item, excluded));
}

function without(value: unknown, excluded: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.filter(item => !names(item, excluded)).map(item => without(item, excluded));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !excluded.has(key)).map(([key, item]) => [key, without(item, excluded)]));
}

export function hideExcludedConversations(engine: BrainEngine, tool: ToolDef): ToolDef {
  return { ...tool, async execute(input, ctx) {
    if ((await loadConversationExclusions(engine)).length === 0) return tool.execute(input, ctx);
    const before = await conversationRevisions(engine);
    const raw = await tool.execute(input, ctx);
    const output = raw === undefined ? raw : JSON.parse(JSON.stringify(raw)) as unknown;
    const slugs = [...slugsIn(output)];
    const excluded = await excludedConversationSlugs(engine, slugs);
    const after = await conversationRevisions(engine, slugs);
    for (const slug of slugs) if (before.get(slug) !== after.get(slug)) excluded.add(slug);
    if (excluded.size === 0) return raw;
    if (names(output, excluded)) throw opError('page_not_found', 'No page is available for this request.', 'Continue without it.');
    return without(output, excluded);
  } };
}
