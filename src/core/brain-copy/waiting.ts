/**
 * What waits for the owner's decision when a brain moves to the Rust engine, which has no place for that. The old brain keeps it, to be decided there after
 * `gbrain engine back`. So that nobody has to go back to know what it was, the move writes all of it into a file for the owner alone.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { stripFactsFence } from '../facts-fence.ts';
import { stripLinksSection } from '../links-fence.ts';
import { serializeMarkdown } from '../markdown.ts';
import { stripTakesFence } from '../takes-fence.ts';

type Raw = Record<string, unknown>;
interface Waits { what: string; from: string; /** The texts that a row only has the numbers of. */ texts?: string; by?: string }
const factText = (id: string) => `(SELECT f.fact FROM facts f WHERE f.id = ${id})`;
const rowText = (table: string, id: string) => `CASE ${table} WHEN 'facts' THEN ${factText(id)} WHEN 'takes' THEN (SELECT t.claim FROM takes t WHERE t.id = ${id}) WHEN 'timeline_entries' THEN (SELECT e.summary FROM timeline_entries e WHERE e.id = ${id}) END`;
const pageName = (id: string) => `(SELECT p.source_id || '/' || p.slug FROM pages p WHERE p.id = ${id})`;
const WAITING: readonly Waits[] = [
  { what: 'Edits by an agent of pages that somebody trusted more wrote', from: "trust_proposals w WHERE w.status = 'pending' AND w.action = 'lower_page'" },
  { what: 'Changes of facts, takes and timelines', from: "trust_proposals w WHERE w.status = 'pending' AND w.action <> 'lower_page'", texts: `jsonb_build_object('target', ${rowText('w.target_table', 'w.target_id')}, 'related', ${rowText('w.related_table', 'w.related_id')})` },
  { what: 'Held saves', from: "write_gate_holds w WHERE w.status = 'held'" },
  { what: 'Facts that contradict each other', from: "decide_proposals w WHERE w.status = 'pending'", texts: `jsonb_build_object('new', ${factText('w.new_fact_id')}, 'old', ${factText('w.old_fact_id')})` },
  { what: 'Things that may be the same', from: "decide_review_proposals w WHERE w.status = 'pending'" },
  { what: 'New takes', from: "take_proposals w WHERE w.status = 'pending'", by: 'proposed_at' },
  { what: 'Timeline entries and links that an app proposed', from: "memory_proposals w WHERE w.state = 'awaiting_owner'" },
  { what: 'Links that may have ended', from: "link_edge_proposals w WHERE w.status = 'proposed'", texts: `jsonb_build_object('from', ${pageName('w.from_page_id')}, 'a', ${pageName('w.a_to_page_id')}, 'b', ${pageName('w.b_to_page_id')})` },
];

export async function countWaiting(tx: Pick<BrainEngine, 'executeRaw'>): Promise<number> {
  const [row] = await tx.executeRaw<{ n: string }>(`SELECT (${WAITING.map(w => `(SELECT count(*) FROM ${w.from})`).join(' + ')})::text AS n`);
  return Number(row?.n ?? 0);
}

/** A fence that no line of this text ends. */
const fenced = (text: string, as: string) => { const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1))); return `${fence}${as}\n${text}\n${fence}`; };
/** A text without the tables that its page has now. The Rust engine keeps them when a save comes without them, and a table in a save replaces them. */
const withoutTablesOf = (now: string, text: string) => [stripFactsFence, stripTakesFence, stripLinksSection].reduce((t, strip) => (strip(now) === now ? t : strip(t)), text);
/** The page as it was before the edit that waits. */
async function textBefore(engine: BrainEngine, row: Raw): Promise<string | null> {
  const id = (row.before_state as Raw | null)?.version_id;
  const [page] = await engine.executeRaw<{ slug: string; source: string; type: string; title: string; now: string | null }>('SELECT slug, source_id AS source, type, title, compiled_truth AS now FROM pages WHERE id = $1', [row.target_id]);
  if (id == null || !page) return null;
  const was = (await engine.getVersions(page.slug, { sourceId: page.source })).find(v => Number(v.id) === Number(id));
  return was?.compiled_truth == null || was.body_storage === 'segmented' ? null : serializeMarkdown(was.frontmatter ?? {}, withoutTablesOf(page.now ?? '', was.compiled_truth), '', { type: page.type, title: page.title, tags: await engine.getTags(page.slug, { sourceId: page.source }) }).trimEnd();
}

/** Writes the list, and says how many it has and where it is. Without anything that waits there is none. */
export async function writeWaiting(engine: BrainEngine): Promise<{ count: number; list: string } | null> {
  const list = join(configDir(), 'moved-over', 'waiting.md'), parts: string[] = [];
  let count = 0;
  for (const { what, from, texts, by = 'created_at' } of WAITING) {
    const rows = await engine.executeRaw<{ said: string }>(`SELECT (to_jsonb(w)${texts ? ` || jsonb_build_object('texts', ${texts})` : ''})::text AS said FROM ${from} ORDER BY w.${by}`);
    if (!rows.length) continue;
    count += rows.length;
    parts.push(`## ${what}`);
    for (const { said } of rows) {
      const row = JSON.parse(said) as Raw;
      if (row.action !== 'lower_page') { parts.push(fenced(JSON.stringify(row, null, 2), 'json')); continue; }
      const before = await textBefore(engine, row), name = `${String(row.source_id)}/${String((row.before_state as Raw | null)?.slug)}`;
      parts.push(`### ${name}`, `The edit is saved, and the page on the Rust engine has it (tp${String(row.id)} in the old brain).`,
        ...(before === null ? ['Its earlier text can be read in the old brain.'] : ['If you don\'t want the edit, save the earlier text again with `gbrain put`. This is what it said, with the tags it has now. Its timeline, facts, takes and links stay as they are:', fenced(before, 'markdown')]));
    }
  }
  if (!count) { rmSync(list, { force: true }); return null; }
  mkdirSync(dirname(list), { recursive: true, mode: 0o700 });
  rmSync(list, { force: true });
  writeFileSync(list, `# What waited for your decision when this brain moved\n\nThe Rust engine has no place for these, so they stay in the old brain. After \`gbrain engine back\` you decide them there with \`gbrain trust review\`.\n\n${parts.join('\n\n')}\n`, { mode: 0o600 });
  return { count, list };
}
