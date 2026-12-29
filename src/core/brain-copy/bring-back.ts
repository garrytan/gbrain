/**
 * Brings what was saved on the Rust engine back into the Postgres or PGLite brain it was copied from. The engine says which pages aren't as they were
 * copied; each of them is saved here the way any page is, from its file, so facts, links and the timeline follow. Doing it twice changes nothing, so one
 * that was stopped is simply done again.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { withBeliefBatch } from '../belief/ledger.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, renderFactsTable, replaceOrInsertFactsFence, restoreHiddenFactRows } from '../facts-fence.ts';
import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
import { withEngineScope } from '../engine-scope.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { explicitMarkdownTitle, findTimelineSplitIndex, parseMarkdown, parseMarkdownHead, serializePageToMarkdown } from '../markdown.ts';
import type { Page } from '../types.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { sealPageTextProjection } from '../page-state/text-seal.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite, withTrustKeep } from '../persistence/context.ts';
import { submitForgetMutation } from '../persistence/memory-mutations.ts';
import { submitPageMutation } from '../persistence/page-mutations.ts';
import { rehomeRows } from '../persistence/page-move-rows.ts';
import { readHonorAliases } from '../search/private-visibility.ts';
import { assertFenceRewritable } from '../fence-shared.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END, type ParsedTake } from '../takes-fence.ts';
import { atOneMoment, factsOn, readPages, type Survey } from './read-postgres.ts';

type Raw = Record<string, unknown>;
export interface Change {
  number: number;
  gone?: true;
  fact?: Raw;
  page?: { source: string; slug: string; deleted_at?: string; trust?: string; kept?: { rows?: Record<string, string[]> } };
  private?: boolean;
  file?: string | null;
  versions?: Array<[number, { title?: string; kind?: string; frontmatter?: Raw; at?: string; reason?: string; truth?: string; timeline?: string; open?: [string, string] }]>;
  facts?: Array<[number, Raw]>;
}
/** Reads the whole list from its beginning, as often as it's asked. */
export type Changes = () => AsyncIterable<Change>;
/** `lost`: something is missing or open that was private, which always stops the way back. `text`: the page is here and says something else. `note`: only to know. */
export interface Difference { name: string; how: string; what: 'lost' | 'text' | 'note'; file?: string }
export interface Brought { saved: number; deleted: number; purged: number; moved: number; forgotten: number; versions: number; same: number; differences: Difference[] }
interface Here { id: number; source: string; slug: string; deleted: boolean }

const n = (v: unknown) => Number(v ?? 0);
const s = (v: unknown) => (v == null ? '' : String(v));
const plain = (text: unknown) => s(text).replace(/\s+/g, ' ').trim();
const nameOf = (p: { source: string; slug: string }) => `${p.source}/${p.slug}`;

export async function bringBack(engine: BrainEngine, config: GBrainConfig, seen: Survey, of: { facts?: unknown }, since: string, changes: Changes, say: (line: string) => void): Promise<Brought> {
  const brought: Brought = { saved: 0, deleted: 0, purged: 0, moved: 0, forgotten: 0, versions: 0, same: 0, differences: [] };
  const run = randomUUID().slice(0, 8);
  let writes = 0;
  const ctx = (sourceId: string) => ({ engine, config, logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, dryRun: false, remote: false, sourceId }) as unknown as OperationContext;
  const save = async (operation: string, page: { source: string; slug: string }, params: Raw) => {
    await submitPageMutation(ctx(page.source), { operation, params: { slug: page.slug, source_id: page.source, request_id: `move-back-${run}-${++writes}`, ...params }, waitMs: 120_000 } as never);
  };
  const here = async (): Promise<Here[]> => (await engine.executeRaw<Raw>('SELECT id, source_id AS source, slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY($1::int[]) OR id > $2 ORDER BY id', [[...light.keys()].filter(i => i <= seen.factsAfter), seen.factsAfter]))
    .map(p => ({ id: n(p.id), source: s(p.source), slug: s(p.slug), deleted: p.deleted === true }));

  const light = new Map<number, { gone: boolean; deleted: boolean; name?: string; source?: string }>();
  // One that was deleted and written again, or brought back, is another page there. Here a name is one page, and the one that is there now is it.
  const pageOf = new Map<string, number>();
  for await (const c of changes()) {
    if (c.gone) light.set(c.number, { gone: true, deleted: false });
    if (!c.page) continue;
    const name = nameOf(c.page), other = light.get(pageOf.get(name) ?? 0);
    light.set(c.number, { gone: false, deleted: Boolean(c.page.deleted_at), name, source: c.page.source });
    if (!other || other.deleted) pageOf.set(name, c.number);
  }
  const pages = async function* () { for await (const c of changes()) if (c.page && pageOf.get(nameOf(c.page)) === c.number) yield c as Change & { page: NonNullable<Change['page']> }; };

  // First what is gone or has another place, so that every name is free for the page that has it now.
  for (const old of await here()) {
    const isCopied = old.id <= seen.factsAfter;
    if (isCopied ? light.get(old.id)!.gone : !pageOf.has(nameOf(old))) {
      await save('delete_page', old, { purge: true, force: true });
      if (isCopied) brought.purged++;
    }
  }
  for (const old of await here()) {
    const to = light.get(old.id)?.source;
    if (old.id > seen.factsAfter || !to || to === old.source) continue;
    await move(engine, old, to);
    brought.moved++;
  }

  const read = (id: number) => engine.transaction(tx => withEngineScope(tx, async () => {
    await atOneMoment(tx);
    await readHonorAliases(tx);
    const [p] = await readPages(tx, seen, [id]);
    if (p && p.no_file) p.file = await wholeFile(tx, p);
    return p && { ...p, facts: await factsOn(tx, p.page as { source: string; slug: string }) } as Raw & { body: Body; facts: Awaited<ReturnType<typeof factsOn>> };
  }), { readOnly: true });
  const refused = new Map<string, string>();
  let done = 0;
  for await (const { page, ...c } of pages()) {
    if (++done % 100 === 0) say(`${done} pages are back.`);
    const [was] = await engine.executeRaw<Raw>('SELECT id, deleted_at IS NOT NULL AS deleted FROM pages WHERE (source_id, slug) = ($1, $2)', [page.source, page.slug]);
    const hidden = hiddenOf(page, c.facts);
    if (page.deleted_at && was?.deleted === true) continue;
    if (was?.deleted) await save('restore_page', page, {});
    const before = was ? await read(n(was.id)) : undefined;
    if (!page.deleted_at && before && before.private === c.private && (typeof c.file !== 'string' || differs(c.file, s(before.file), hidden, before.body) === null)) continue;
    if (typeof c.file === 'string') {
      const body = before?.body ?? {};
      const stored = textOf(body);
      const file = withHiddenFacts(c.file, stored, body.open ? body.open.join('\n') : stored, before?.facts ?? [], c.facts ?? []);
      try {
        await save('put_page', page, { content: withHeldTakes(file, stored, hidden.takes), force: true });
      } catch (e) {
        // One page that this brain can't take, such as one that is too long for it, keeps nobody from going back.
        if (!(e instanceof OperationError)) throw e;
        refused.set(nameOf(page), e.message);
        continue;
      }
    }
    if (page.deleted_at) await save('delete_page', page, { force: true });
    if (page.deleted_at) brought.deleted++; else brought.saved++;
  }
  for await (const c of changes()) if (c.page && c.versions?.length) brought.versions += await keepVersions(engine, c.page, c.versions, since, c.number <= seen.factsAfter);

  // A fact that somebody forgot there.
  for await (const c of changes()) {
    const id = c.number - seen.factsAfter;
    if (id <= 0 || id > n(of.facts) || !(c.gone || c.fact?.expired_at)) continue;
    const [fact] = await engine.executeRaw<Raw>('SELECT source_id FROM facts WHERE id = $1 AND expired_at IS NULL', [id]);
    if (!fact) continue;
    await submitForgetMutation(ctx(s(fact.source_id)), 'forget', { id: String(id), request_id: `move-back-${run}-${++writes}`, reason: 'forgotten on the Rust engine' });
    brought.forgotten++;
  }

  for await (const { number, fact } of changes()) {
    if (fact && !fact.page && number > seen.factsAfter + n(of.facts)) brought.differences.push({ name: `${s(fact.source)}/${s(fact.subject)}`, how: `the fact "${s(fact.text)}" belongs to no page`, what: 'lost' });
  }
  for await (const { page, ...c } of pages()) {
    const [now] = await engine.executeRaw<Raw>('SELECT id FROM pages WHERE (source_id, slug) = ($1, $2)', [page.source, page.slug]);
    const p = now ? await read(n(now.id)) : undefined;
    const hidden = hiddenOf(page, c.facts);
    const differ = (how: string, what: Difference['what'], file?: string) => brought.differences.push({ name: nameOf(page), how, what, ...(file === undefined ? {} : { file }) });
    const saysActive = new Set(typeof c.file === 'string' ? parseFactsFence(c.file).facts.filter(f => f.active).map(f => plain(f.claim)) : []);
    const why = refused.get(nameOf(page));
    if (why !== undefined) differ(`this brain doesn't take it: ${why}`, 'text', c.file ?? undefined);
    if (!p) { if (why === undefined) differ('it is missing', 'lost'); continue; }
    if (c.private && p.private !== true) differ('it is private there and open here', 'lost');
    if (!c.private && p.private === true) differ('it is open there and private here', 'note');
    const isDeleted = Boolean((p.page as Raw).deleted_at);
    if (isDeleted !== Boolean(page.deleted_at)) differ(isDeleted ? 'it is deleted here' : 'it is deleted there', isDeleted ? 'lost' : 'text');
    if (typeof c.file === 'string' && !isDeleted) {
      const how = differs(c.file, s(p.file), hidden, p.body);
      if (how && why === undefined) differ(how, 'text', c.file);
      else brought.same++;
    }
    for (const [, f] of c.facts ?? []) {
      const same = p.facts.filter(o => plain(o.text) === plain(f.text));
      // The file of a page that this brain doesn't take has them.
      if (why !== undefined && saysActive.has(plain(f.text)) && same.every(o => o.ended)) continue;
      if (!same.length) differ(`its fact "${s(f.text)}" is missing`, 'lost');
      else if (f.visibility !== 'world' && c.private !== true && same.some(o => o.open)) differ(`its fact "${s(f.text)}" is private there and open here`, 'lost');
      else if (!f.expired_at && same.every(o => o.ended)) differ(`its fact "${s(f.text)}" has ended here`, 'lost');
      else if (f.expired_at && same.some(o => !o.ended)) differ(`its fact "${s(f.text)}" has ended there${saysActive.has(plain(f.text)) ? ', though its page says it' : ''}`, saysActive.has(plain(f.text)) ? 'note' : 'text');
    }
    const claims = now ? await engine.executeRaw<Raw>('SELECT claim, holder, active FROM takes WHERE page_id = $1', [now.id]) : [];
    for (const t of hidden.takes) if (t.active && !claims.some(o => o.active === true && takeKey(o) === takeKey(t))) differ(`what ${t.holder} thinks, "${t.claim}", is missing`, 'lost');
  }
  return brought;
}

interface Body { truth?: string; timeline?: string; open?: [string, string] }
const textOf = (body: Body) => `${s(body.truth)}\n${s(body.timeline)}`;
interface Hidden { facts: ReadonlySet<string>; takes: Array<{ claim: string; holder: string; active: boolean }> }
const takeKey = (t: { claim?: unknown; holder?: unknown }) => `${s(t.holder)} ${plain(t.claim)}`;
/** What the brain there has of a page and its file doesn't say, because others get that file. */
function hiddenOf(page: NonNullable<Change['page']>, facts: Change['facts']): Hidden {
  return {
    facts: new Set((facts ?? []).filter(([, f]) => f.visibility !== 'world').map(([, f]) => plain(f.text))),
    takes: (page.kept?.rows?.takes ?? []).map(row => JSON.parse(row) as Raw).map(t => ({ claim: s(t.claim), holder: s(t.holder), active: t.active === true })),
  };
}

/**
 * The file with those rows of the facts table here that it may not show and that are still in the brain there: the private ones that nobody forgot, and
 * one that Postgres holds back and has no fact of. They keep their numbers.
 */
export function withHiddenFacts(file: string, stored: string, open: string, here: Array<{ text: string; private: boolean }>, there: NonNullable<Change['facts']>): string {
  const now = parseFactsFence(file), was = parseFactsFence(stored);
  const inFile = new Set(now.facts.map(f => plain(f.claim))), isShown = new Set(parseFactsFence(open).facts.map(f => plain(f.claim)));
  const only = there.map(([, f]) => f).filter(f => f.visibility !== 'world');
  const [all, live] = [only, only.filter(f => !f.expired_at)].map(some => new Set(some.map(f => plain(f.text))));
  const chosen = new Set(was.facts.filter(f => {
    const claim = plain(f.claim);
    return !inFile.has(claim) && ((f.active ? live : all)!.has(claim) || (!isShown.has(claim) && !here.some(o => plain(o.text) === claim)));
  }).map(f => f.rowNum));
  if (!chosen.size) return file;
  assertFenceRewritable('facts', now);
  assertFenceRewritable('facts', was);
  const isPrivate = (claim: string) => here.some(o => o.private && plain(o.text) === plain(claim));
  const merged = restoreHiddenFactRows(now, { ...was, facts: was.facts.map(f => (chosen.has(f.rowNum) ? { ...f, visibility: isPrivate(f.claim) ? 'private' : f.visibility } : { ...f, visibility: 'world' })) }, chosen);
  return merged ? replaceOrInsertFactsFence(file, renderFactsTable(merged.merged)) : file;
}

/** The file with those takes of the text here that only their holder or the owner sees. They keep their numbers, and one of the file that has such a number gets a free one. */
export function withHeldTakes(file: string, stored: string, hidden: Hidden['takes']): string {
  const keys = new Set(hidden.map(takeKey));
  const [now, was] = [parseTakesFence(file), parseTakesFence(stored)];
  const there = new Set(now.takes.map(takeKey));
  const held = was.takes.filter(t => keys.has(takeKey(t)) && !there.has(takeKey(t)));
  if (!held.length) return file;
  assertFenceRewritable('takes', now);
  const taken = new Set(held.map(t => t.rowNum));
  let last = Math.max(...taken, ...now.takes.map(t => t.rowNum), ...now.reservedRowNums);
  const all: ParsedTake[] = [...now.takes.map(t => (taken.has(t.rowNum) ? { ...t, rowNum: ++last } : t)), ...held].sort((a, b) => a.rowNum - b.rowNum);
  const table = renderTakesFence(all, now.reservedRowNums);
  const { beginIdx, endIdx } = locateOutsideCode(file, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
  if (beginIdx !== -1) return file.slice(0, beginIdx) + table + file.slice(endIdx + TAKES_FENCE_END.length);
  const { body } = parseMarkdownHead(file);
  const lines = body.split('\n'), at = findTimelineSplitIndex(lines);
  const head = file.slice(0, file.length - body.length);
  if (at === -1 || !file.endsWith(body)) return `${file.trimEnd()}\n\n## Takes\n\n${table}\n`;
  return `${head}${lines.slice(0, at).join('\n').trimEnd()}\n\n## Takes\n\n${table}\n\n${lines.slice(at).join('\n')}`;
}

/** Moves a page with all that hangs on it, as `gbrain pages move` does, but in the database alone. */
async function move(engine: BrainEngine, page: Here, to: string): Promise<void> {
  const attribution = await maintenanceAttribution(engine);
  const publicationId = randomUUID(), beliefs = { appended: 0 };
  await engine.transaction(async tx => {
    const sources = new Map((await tx.executeRaw<Raw>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE', [[page.source, to]])).map(x => [s(x.id), s(x.incarnation)]));
    if (!sources.has(to)) throw opError('config_error', `${nameOf(page)} was moved to the source ${to}, which this brain doesn't have.`, `Add it with gbrain sources add ${to}, and run the command again.`);
    await tx.lockPageKeys([{ sourceId: page.source, slug: page.slug }, { sourceId: to, slug: page.slug }]);
    await withCoordinatedWrite(tx, [page.source, to], () => withBeliefBatch(tx, { sourceId: page.source, slugs: [page.slug], publicationId, op: 'move_back', remote: false, report: beliefs, cause: { moved_to: to } }, () => withTrustKeep(tx, ['pages', 'facts'], async () => {
      const links = await tx.executeRaw<RelationshipKey>(`SELECT from_page_id, to_page_id, link_type FROM links WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1
        UNION SELECT from_page_id, to_page_id, link_type FROM link_transitions WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1`, [page.id]);
      const [sealed] = await tx.executeRaw<{ sealed: boolean }>('SELECT text_projection_revision IS NOT DISTINCT FROM knowledge_revision AS sealed FROM pages WHERE id = $1', [page.id]);
      await rehomeRows(tx, { from: page.source, to, from_incarnation: sources.get(page.source)!, to_incarnation: sources.get(to)!, slug: page.slug, page_id: page.id, opens: false });
      await refreshRelationships(tx, links);
      if (sealed!.sealed) await sealPageTextProjection(tx, page.slug, to);
    })), attribution);
  });
  if (beliefs.appended) await markBeliefCommits(engine, [publicationId]);
}

/** The texts the page had there. The first one is the text as it was copied, which the save here has kept already. */
async function keepVersions(engine: BrainEngine, page: { source: string; slug: string }, all: NonNullable<Change['versions']>, since: string, isCopied: boolean): Promise<number> {
  const [there] = await engine.executeRaw<Raw>('SELECT id FROM pages WHERE (source_id, slug) = ($1, $2)', [page.source, page.slug]);
  if (!there) return 0;
  const old = new Set((await engine.executeRaw<Raw>("SELECT to_char(snapshot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS at, md5(COALESCE(compiled_truth, '')) AS text FROM page_versions WHERE page_id = $1 AND snapshot_at >= $2::timestamptz", [there.id, since])).map(v => `${s(v.at)} ${s(v.text)}`));
  let kept = 0;
  for (const [i, [, v]] of all.entries()) {
    if (i === 0 && isCopied && old.size) continue;
    const at = s(v.at) || since, text = v.truth ?? '';
    if (old.has(`${at.slice(0, 19)} ${new Bun.CryptoHasher('md5').update(text).digest('hex')}`)) continue;
    // Others get only a part of it there, and here a version is theirs or the owner's.
    const isWhole = !v.open || (v.open[0] === text && v.open[1] === (v.timeline ?? ''));
    const fields = JSON.stringify({ ...v.frontmatter, ...(isWhole ? {} : { visibility: 'private' }) });
    await engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type, snapshot_at, change_reason) VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7::timestamptz, $8)`,
      [there.id, text, v.timeline ?? '', fields, v.title ?? null, v.kind ?? null, at, v.reason ?? null]);
    kept++;
  }
  return kept;
}

const NONE: Hidden = { facts: new Set(), takes: [] };
const withoutMarkers = (t: string) => t.replace(/^[ \t]*<!-- gbrain:materialized v1 [0-9a-f]{12} -->[ \t]*\r?\n.*(?:\r?\n|$)/gm, '');

/** All that this brain says on a page, for one that others get only a part of. */
async function wholeFile(tx: BrainEngine, p: Raw): Promise<string> {
  const page = p.page as Raw, body = p.body as Body;
  const tags = await tx.executeRaw<{ tag: string }>('SELECT tag FROM tags WHERE page_id = $1 ORDER BY tag', [p.id]);
  return serializePageToMarkdown({ slug: page.slug, type: page.kind, title: page.title, compiled_truth: s(body.truth), timeline: s(body.timeline), frontmatter: JSON.parse(s(page.frontmatter)) } as Page, tags.map(t => t.tag));
}

/**
 * What the file here doesn't say as the one there does, or null. A dated line that Postgres wrote into the text from its own timeline is none, and
 * neither is a row of `whole`, this brain's own text, that others don't get.
 */
export function differs(there: string, here: string, hidden: Hidden = NONE, whole: Body = {}): string | null {
  const [a, b] = [canonical(there), canonical(here)];
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  if (a.title !== null && a.title !== b.title) return 'its title differs';
  if (a.type !== null && a.type !== b.type) return 'its type differs';
  if (!same(a.tags, b.tags)) return 'its tags differ';
  const field = [...new Set([...Object.keys(a.fields), ...Object.keys(b.fields)])].find(f => !same(a.fields[f], b.fields[f]));
  if (field !== undefined) return `its field ${field} differs`;
  if (!same(a.text, b.text)) return 'its text differs';
  if (!same(a.timeline, b.timeline)) return 'its timeline differs';
  const rows = <T,>(x: T[], shown: T[], all: T[], isHidden: (row: T) => boolean) => {
    const [had, open] = [x, shown].map(some => new Set(some.map(row => JSON.stringify(row))));
    return same(x, (all.length ? all : shown).filter(row => had!.has(JSON.stringify(row)) || (open!.has(JSON.stringify(row)) && !isHidden(row))));
  };
  const all = tablesOf(textOf(whole)), takes = new Set(hidden.takes.map(takeKey));
  if (!rows(a.facts, b.facts, all.facts, f => hidden.facts.has(plain(f.claim)))) return 'its facts differ';
  return rows(a.takes, b.takes, all.takes, t => takes.has(takeKey(t))) ? null : 'its takes differ';
}
function tablesOf(text: string) {
  const sorted = <T extends { rowNum: number }>(rows: T[]) => rows.map(({ rowNum: _, ...row }) => row).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  const own = withoutMarkers(text);
  return { facts: sorted(parseFactsFence(own).facts), takes: sorted(parseTakesFence(own).takes) };
}
function canonical(file: string) {
  const { title, type, typeExplicit, tags, frontmatter, compiled_truth, timeline } = parseMarkdown(file);
  const { trust_tier: _, ...fields } = frontmatter;
  const without = (t: string, begin: string, end: string) => {
    const { beginIdx, endIdx } = locateOutsideCode(t, begin, end);
    return beginIdx < 0 || endIdx < beginIdx ? t : t.slice(0, beginIdx) + t.slice(endIdx + end.length);
  };
  const prose = (t: string) => without(without(withoutMarkers(t), FACTS_FENCE_BEGIN, FACTS_FENCE_END), TAKES_FENCE_BEGIN, TAKES_FENCE_END).split('\n').map(l => l.trimEnd()).filter(l => l && l !== '## Takes' && l !== '## Facts');
  return { title: explicitMarkdownTitle(file) ? title : null, type: typeExplicit ? type : null, tags: [...tags].sort(), fields, text: prose(compiled_truth), timeline: prose(timeline), ...tablesOf(`${compiled_truth}\n${timeline}`) };
}
