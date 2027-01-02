/**
 * Holds this brain against the one on the Rust engine once everything is back. It asks both about all their pages and knows nothing of the steps before,
 * so a step that forgot something is found here. What is private there and still open here is closed first. If that fails, it's named.
 */
import type { BrainEngine } from '../engine.ts';
import { hashOf, textsOf, type Change, type Difference, type Reading, type There } from './bring-back.ts';
import { closeFacts, closePages, sealAgain, sealedOf, writeRows } from './bring-close.ts';
import { isMadeFromOthers, LIMITED } from './limited.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import type { Page } from '../types.ts';
import { openFacts, pagesNamed, versionsOf, type Survey } from './read-postgres.ts';

const AT_ONCE = 1000;

async function* batches<T>(all: AsyncIterable<T>): AsyncGenerator<T[]> {
  let some: T[] = [];
  for await (const one of all) if (some.push(one) === AT_ONCE) { yield some; some = []; }
  if (some.length) yield some;
}

/**
 * While pages were brought back, those made from them were marked private too, so that nothing was open in between. Now what they were made from is in place and
 * closes them itself, for as long as it is private. So the mark is taken off every one that doesn't have it there, `but` those that can't be brought back or were closed here before for another reason.
 */
export async function openAgain(engine: BrainEngine, there: There, but: ReadonlySet<string>): Promise<void> {
  for await (const some of batches(there.pages())) {
    const names = some.filter(([, source, slug, , , says]) => says !== 'private' && !but.has(`${source}/${slug}`)).map(([, source, slug, , , says]) => ({ source, slug, label: says == null ? {} : { visibility: says } }));
    const rows = await engine.executeRaw<{ id: number; type: string; frontmatter: Record<string, unknown>; label: Record<string, unknown> }>(`SELECT p.id, p.type, p.frontmatter, n.label FROM jsonb_to_recordset($1::text::jsonb) AS n(source text, slug text, label jsonb)
      JOIN pages p ON (p.source_id, p.slug) = (n.source, n.slug) WHERE p.frontmatter->>'visibility' = 'private' AND NOT ${LIMITED}`, [JSON.stringify(names)]);
    const made = rows.filter(isMadeFromOthers).map(({ id, label }) => ({ id: Number(id), label }));
    if (!made.length) continue;
    await writeRows(engine, async tx => {
      const sealed = await sealedOf(tx, made.map(p => p.id));
      await tx.executeRaw(`UPDATE pages p SET frontmatter = p.frontmatter - 'visibility' || n.label FROM jsonb_to_recordset($1::text::jsonb) AS n(id int, label jsonb) WHERE p.id = n.id`, [JSON.stringify(made)]);
      for (const page of sealed) await sealAgain(tx, page);
    });
  }
}

/** Pages that are closed there only for what they were made from and open here. Asked before anything is brought back, that is who read them before the move. */
export async function openBefore(reading: Reading, there: There): Promise<Set<number>> {
  const open = new Set<number>();
  for await (const some of batches(there.pages())) {
    const names = some.filter(([, , , , , , lineage]) => lineage).map(([, source, slug]) => ({ source, slug }));
    if (names.length) for (const p of await reading(tx => pagesNamed(tx, names))) if (p.open) open.add(p.id);
  }
  return open;
}

/** `untouched` are among the changes there although nothing of the page itself is another. Gives the names of the pages that it marked private for what they were made from. */
export async function holdAgainst(engine: BrainEngine, reading: Reading, seen: Survey, of: { facts?: unknown }, there: There, refused: ReadonlySet<string>, out: Difference[], wasOpen: ReadonlySet<number>, untouched: ReadonlySet<number>): Promise<Set<string>> {
  const lost = (name: string, how: string) => out.push({ name, how, what: 'lost' });
  const nameOf = (p: { source: string; slug: string }) => `${p.source}/${p.slug}`;

  let changed: Set<number> | undefined;
  /**
   * Everybody read it here before the move, and neither it nor anything it was made from was changed there since. So they read it again: the engine goes by other labels than this brain.
   * A new fact on it was never open to them.
   */
  const isAsBefore = async (id: number, lineage: number[]) => {
    if (!wasOpen.has(id)) return false;
    if (!changed) {
      changed = new Set();
      for await (const c of there.changes()) {
        if (!untouched.has(c.number)) changed.add(c.number);
        if (c.fact?.page && c.number > seen.factsAfter + Number(of.facts ?? 0)) changed.add(Number(c.fact.page));
      }
    }
    return !lineage.some(p => changed!.has(p));
  };
  const matched = new Set<number>(), marked = new Set<string>();
  for await (const some of batches(there.pages())) {
    const names = some.map(([, source, slug, deleted, isPrivate, , lineage]) => ({ source, slug, deleted, isPrivate, lineage }));
    const here = new Map((await reading(tx => pagesNamed(tx, names))).map(p => [nameOf(p), p]));
    const closed: Awaited<ReturnType<typeof pagesNamed>> = [];
    for (const page of names) {
      const p = here.get(nameOf(page));
      if (p) matched.add(p.id);
      if (refused.has(nameOf(page)) && (!p || !page.isPrivate)) continue;
      if (!p) { lost(nameOf(page), 'it is missing'); continue; }
      if (p.deleted && !page.deleted) lost(nameOf(page), 'it is deleted here');
      if (!p.deleted && page.deleted && !p.hidden) lost(nameOf(page), 'it is deleted there');
      if (!page.isPrivate || !p.open || page.lineage && await isAsBefore(p.id, page.lineage)) continue;
      closed.push(p);
      if (!page.lineage) continue;
      marked.add(nameOf(page));
      out.push({ name: nameOf(page), how: 'on the Rust engine only the owner of the brain read it, because of a page that it was made from. Here it would be open, so it is marked private now', what: 'note' });
    }
    await closePages(engine, closed.map(p => p.id));
    if (closed.length) for (const p of await reading(tx => pagesNamed(tx, closed))) if (p.open) lost(nameOf(p), 'it is private there and open here');
  }
  for (let after = 0; ;) {
    const rows = await engine.executeRaw<{ id: number; source: string; slug: string }>(`SELECT id, source_id AS source, slug FROM pages WHERE deleted_at IS NULL AND id > $1 ORDER BY id LIMIT ${AT_ONCE}`, [after]);
    const left = rows.filter(p => !matched.has(Number(p.id)));
    if (left.length) for (const p of await reading(tx => pagesNamed(tx, left))) if (!p.hidden) lost(nameOf(p), 'it isn\'t there any more');
    if (rows.length < AT_ONCE) break;
    after = Number(rows.at(-1)!.id);
  }

  for await (const some of batches(there.privateFacts())) {
    const ids = some.map(number => number - seen.factsAfter).filter(id => id > 0 && id <= Number(of.facts ?? 0));
    const open = await reading(tx => openFacts(tx, ids));
    if (!open.length) continue;
    await closeFacts(engine, reading, open);
    for (const id of await reading(tx => openFacts(tx, open))) lost(`fact ${id}`, 'it is private there and open here');
  }

  for await (const c of there.changes()) if (c.page) await versionsAgainst(engine, reading, c as Change & { page: NonNullable<Change['page']> }, lost, out);
  return marked;
}

/** Every text that a page had there is here, and none is open that wasn't. */
async function versionsAgainst(engine: BrainEngine, reading: Reading, c: Change & { page: NonNullable<Change['page']> }, lost: (name: string, how: string) => void, out: Difference[]): Promise<void> {
  const name = `${c.page.source}/${c.page.slug}`;
  const said = textsOf(c);
  const hold = (i: number, how: string) => {
    const { v } = said[i]!;
    const file = serializePageToMarkdown({ slug: c.page.slug, type: v.kind ?? 'note', title: v.title ?? '', compiled_truth: v.truth ?? '', timeline: v.timeline ?? '', frontmatter: v.frontmatter ?? {} } as Page, []);
    out.push({ name: `${name}.before-${i + 1}`, how, what: 'held', file });
  };
  const [now] = await reading(tx => pagesNamed(tx, [c.page]));
  if (!now) {
    // This brain didn't take the page, so what it said before goes where its text goes.
    for (const i of said.keys()) hold(i, 'what this page said before isn\'t here either');
    return;
  }
  const versions = await reading(tx => versionsOf(tx, now.id));
  const there = new Set(versions.map(v => v.text));
  for (const [i, v] of said.entries()) if (!there.has(v.text)) hold(i, 'what this page said before is missing');
  if (!c.current || !now.open) return;
  const isNew = new Set(said.map(v => v.number));
  const [open, copied] = [new Set(c.open_versions), new Set(c.open_versions?.filter(id => !isNew.has(id)))];
  const texts = new Set([...said.filter(v => open.has(v.number)).map(v => v.text), ...versions.filter(v => v.open && copied.has(v.id)).map(v => v.text)]);
  if (typeof c.file === 'string') { const { compiled_truth, timeline } = parseMarkdown(c.file); texts.add(hashOf(compiled_truth, timeline)); }
  const wrong = versions.filter(v => v.open && !copied.has(v.id) && !texts.has(v.text)).map(v => v.id);
  if (!wrong.length) return;
  await writeRows(engine, tx => tx.executeRaw(`UPDATE page_versions SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility": "private"}'::jsonb WHERE id = ANY($1::int[])`, [wrong]));
  if ((await reading(tx => versionsOf(tx, now.id))).some(v => v.open && wrong.includes(v.id))) lost(name, 'something that it said before is private there and open here');
}
