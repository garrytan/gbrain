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
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, isHoldingSlug, parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, restoreHiddenFactRows } from '../facts-fence.ts';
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
import { purgeDeletedPagesCoordinated } from '../persistence/purge-deleted.ts';
import { carryPrivate, markPagePrivate } from '../repair/origin-carry.ts';
import { readHonorAliases } from '../search/private-visibility.ts';
import { assertFenceRewritable, FenceRewriteRefusal, fenceRewriteWarnings } from '../fence-shared.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END, type ParsedTake } from '../takes-fence.ts';
import { holdAgainst } from './bring-check.ts';
import { atOneMoment, factsOn, pagesNamed, readPages, versionsOf, type Survey } from './read-postgres.ts';

type Raw = Record<string, unknown>;
interface Version { title?: string; kind?: string; frontmatter?: Raw; at?: string; reason?: string; truth?: string; timeline?: string; open?: [string, string] }
export interface Change {
  number: number;
  gone?: true;
  fact?: Raw;
  page?: { source: string; slug: string; title?: string; kind?: string; frontmatter?: Raw; deleted_at?: string; trust?: string; kept?: { rows?: Record<string, string[]> } };
  private?: boolean;
  /** Whether its name means this page there. */
  current?: boolean;
  file?: string | null;
  /** Text and timeline of one whose name another page has now. */
  said?: [string, string] | null;
  versions?: Array<[number, Version]>;
  /** Those of all its versions that whoever may read the page gets whole. */
  open_versions?: number[];
  facts?: Array<[number, Raw]>;
}
/** `lost`: something is missing or open that was private, which always stops the way back. `text`: the page is here and says something else. `note`: only to know. */
export interface Difference { name: string; how: string; what: 'lost' | 'text' | 'note'; file?: string }
export interface Brought { saved: number; deleted: number; purged: number; moved: number; forgotten: number; versions: number; same: number; differences: Difference[] }
interface Here { id: number; source: string; slug: string; deleted: boolean }

const n = (v: unknown) => Number(v ?? 0);
const s = (v: unknown) => (v == null ? '' : String(v));
const plain = (text: unknown) => s(text).replace(/\s+/g, ' ').trim();
const nameOf = (p: { source: string; slug: string }) => `${p.source}/${p.slug}`;

/** What the brain there says of itself. Each reads its list from the beginning, as often as it's asked. */
export interface There {
  changes: () => AsyncIterable<Change>;
  /** What every name means there, changed or not: number, source, name, whether it's deleted and whether it's private. */
  pages: () => AsyncIterable<[number, string, string, boolean, boolean]>;
  /** The numbers of its private facts. */
  privateFacts: () => AsyncIterable<number>;
}
const BATCH = 'moved-back';
/** Where a page waits while another one has its place. Nobody reads it without being told of it. */
const ASIDE = 'moved-back-aside';

export async function bringBack(engine: BrainEngine, config: GBrainConfig, seen: Survey, of: { facts?: unknown }, since: string, there: There, say: (line: string) => void): Promise<Brought> {
  const brought: Brought = { saved: 0, deleted: 0, purged: 0, moved: 0, forgotten: 0, versions: 0, same: 0, differences: [] };
  const { changes } = there;
  const run = randomUUID().slice(0, 8);
  let writes = 0;
  const ctx = (sourceId: string) => ({ engine, config, logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, dryRun: false, remote: false, sourceId }) as unknown as OperationContext;
  const save = async (operation: string, page: { source: string; slug: string }, params: Raw) => {
    await submitPageMutation(ctx(page.source), { operation, params: { slug: page.slug, source_id: page.source, request_id: `move-back-${run}-${++writes}`, ...params }, waitMs: 120_000 } as never);
  };
  const reading = <T>(what: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withEngineScope(tx, async () => {
    await atOneMoment(tx);
    await readHonorAliases(tx);
    return what(tx);
  }), { readOnly: true });
  const named = async (page: { source: string; slug: string }) => (await reading(tx => pagesNamed(tx, [page])))[0];

  const light = new Map<number, { gone: boolean; deleted: boolean; private: boolean; current: boolean; source: string; slug: string }>();
  // One that was deleted and written again is another page there. Here a name is one page, and the one that is there now is it.
  const pageOf = new Map<string, number>();
  for await (const c of changes()) {
    if (c.gone) light.set(c.number, { gone: true, deleted: false, private: false, current: false, source: '', slug: '' });
    if (!c.page) continue;
    light.set(c.number, { gone: false, deleted: Boolean(c.page.deleted_at), private: c.private === true, current: c.current === true, source: c.page.source, slug: c.page.slug });
    if (c.current) pageOf.set(nameOf(c.page), c.number);
  }
  const isCopied = (id: number) => id <= seen.factsAfter;
  const pages = async function* () { for await (const c of changes()) if (c.page && c.current) yield c as Change & { page: NonNullable<Change['page']> }; };
  const here = async (): Promise<Here[]> => (await engine.executeRaw<Raw>('SELECT id, source_id AS source, slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY($1::int[]) OR id > $2 ORDER BY id', [[...light.keys()].filter(isCopied), seen.factsAfter]))
    .map(p => ({ id: n(p.id), source: s(p.source), slug: s(p.slug), deleted: p.deleted === true }));

  // Before anything goes away, is opened or gets another place: a page that is private only because of it is marked itself.
  const all = await here();
  await carryAll(engine, all.filter(p => {
    const to = light.get(p.id);
    return isCopied(p.id) ? to!.gone || to!.deleted || !to!.private || to!.source !== p.source : !pageOf.has(nameOf(p));
  }), save);

  // What is gone first, so that every name is free for the page that has it now.
  for (const old of all) {
    if (isCopied(old.id) ? light.get(old.id)!.gone : !pageOf.has(nameOf(old))) {
      await save('delete_page', old, { purge: true, force: true });
      if (isCopied(old.id)) brought.purged++;
    }
  }

  const read = (id: number) => reading(async tx => {
    const [p] = await readPages(tx, seen, [id]);
    if (p && (p.no_file || (p.page as Raw).deleted_at)) p.file = await wholeFile(tx, p);
    return p && { ...p, facts: await factsOn(tx, p.page as { source: string; slug: string }) } as Raw & { body: Body; facts: Awaited<ReturnType<typeof factsOn>> };
  });
  const refused = new Map<string, string>();
  let done = 0;
  /** The page as it is there, in the place that it has here. */
  const bring = async ({ page, ...c }: Change & { page: NonNullable<Change['page']> }, at: { source: string; slug: string; id?: number; deleted?: boolean }) => {
    if (++done % 100 === 0) say(`${done} pages are back.`);
    const { file, hidden } = saidOf(page, c);
    const before = at.id === undefined ? undefined : await read(at.id);
    const isSame = before !== undefined && before.private === c.private && (file === undefined || differs(file, s(before.file), hidden, before.body, page.slug) === null);
    if (isSame && at.deleted === Boolean(page.deleted_at)) return;
    let isLive = at.id !== undefined && !at.deleted;
    if (!isSame && file !== undefined) {
      if (at.deleted) { await save('restore_page', at, { force: true }); isLive = true; }
      const body = before?.body ?? {};
      const stored = textOf(body);
      try {
        const whole = withHiddenFacts(file, stored, body.open ? body.open.join('\n') : stored, before?.facts ?? [], c.facts ?? [], page.slug);
        await save('put_page', at, { content: withHeldTakes(whole, stored, hidden.takes), force: true, allow_empty: true });
        isLive = true;
      } catch (e) {
        // One page that this brain can't take, such as one that is too long for it, keeps nobody from going back.
        if (!(e instanceof OperationError || e instanceof FenceRewriteRefusal)) throw e;
        refused.set(nameOf(page), e.message);
      }
    } else if (at.deleted && !page.deleted_at) await save('restore_page', at, { force: true });
    if (page.deleted_at && isLive) await save('delete_page', at, { force: true });
    if (!refused.has(nameOf(page))) brought[page.deleted_at ? 'deleted' : 'saved']++;
  };
  // A page is as private as there before it goes to a place where others may read it.
  const copied = new Map((await here()).filter(p => isCopied(p.id)).map(p => [p.id, p]));
  for await (const c of pages()) { const at = copied.get(c.number); if (at) await bring(c, at); }
  brought.moved = await moveAll(engine, reading, copied, light, save);
  for await (const c of pages()) if (!copied.has(c.number)) await bring(c, await named(c.page) ?? c.page);
  for await (const c of changes()) if (c.page) brought.versions += await keepVersions(engine, reading, c as never, since, isCopied(c.number));

  // A fact that somebody forgot there. One whose page still says it was only written anew there, and is still the same one here.
  const said = new Map<string, Set<string>>();
  for await (const c of pages()) {
    const live = (c.facts ?? []).filter(([, f]) => !f.expired_at).map(([, f]) => plain(f.text));
    if (live.length) said.set(nameOf(c.page), new Set(live));
  }
  for await (const c of changes()) {
    const id = c.number - seen.factsAfter;
    if (id <= 0 || id > n(of.facts) || !(c.gone || c.fact?.expired_at)) continue;
    const [fact] = await engine.executeRaw<Raw>('SELECT source_id, source_markdown_slug, fact FROM facts WHERE id = $1 AND expired_at IS NULL', [id]);
    if (!fact || said.get(`${s(fact.source_id)}/${s(fact.source_markdown_slug)}`)?.has(plain(fact.fact))) continue;
    await submitForgetMutation(ctx(s(fact.source_id)), 'forget', { id: String(id), request_id: `move-back-${run}-${++writes}`, reason: 'forgotten on the Rust engine' });
    brought.forgotten++;
  }
  await holdAgainst(engine, reading, seen, of, there, new Set(refused.keys()), brought.differences);

  for await (const { number, fact } of changes()) {
    if (fact && !fact.page && number > seen.factsAfter + n(of.facts)) brought.differences.push({ name: `${s(fact.source)}/${s(fact.subject)}`, how: `the fact "${s(fact.text)}" belongs to no page`, what: 'lost' });
  }
  for await (const { page, ...c } of pages()) {
    const now = await named(page);
    const p = now ? await read(now.id) : undefined;
    const { file, hidden } = saidOf(page, c);
    const differ = (how: string, what: Difference['what'], text?: string) => brought.differences.push({ name: nameOf(page), how, what, ...(text === undefined ? {} : { file: text }) });
    const saysActive = new Set(file === undefined ? [] : factsIn(file, page.slug).facts.filter(f => f.active).map(f => plain(f.claim)));
    const why = refused.get(nameOf(page));
    if (why !== undefined) differ(`this brain doesn't take it: ${why}`, 'text', c.file ?? undefined);
    if (!p) continue;
    if (!c.private && p.private === true) differ('it is open there and private here', 'note');
    if (file !== undefined) {
      const how = differs(file, s(p.file), hidden, p.body, page.slug);
      if (how && why === undefined) differ(how, 'text', c.file ?? undefined);
      else brought.same++;
    }
    const forAll = new Set((c.facts ?? []).filter(([, f]) => f.visibility === 'world').map(([, f]) => plain(f.text)));
    for (const [, f] of c.facts ?? []) {
      const same = p.facts.filter(o => plain(o.text) === plain(f.text));
      // The file of a page that this brain doesn't take has them.
      if (why !== undefined && saysActive.has(plain(f.text)) && same.every(o => o.ended)) continue;
      if (!same.length) differ(`its fact "${s(f.text)}" is missing`, 'lost');
      else if (f.visibility !== 'world' && c.private !== true && !forAll.has(plain(f.text)) && same.some(o => o.open)) differ(`its fact "${s(f.text)}" is private there and open here`, 'lost');
      else if (!f.expired_at && same.every(o => o.ended)) differ(`its fact "${s(f.text)}" has ended here`, 'lost');
      else if (isHoldingSlug(page.slug) && !f.expired_at && !same.some(o => o.subject === s(f.subject))) differ(`its fact "${s(f.text)}" is about ${s(f.subject) || 'nobody'} there and ${same.map(o => o.subject || 'nobody').join(', ')} here`, 'note');
      else if (f.expired_at && same.some(o => !o.ended) && !(said.get(nameOf(page))?.has(plain(f.text)))) differ(`its fact "${s(f.text)}" has ended there${saysActive.has(plain(f.text)) ? ', though its page says it' : ''}`, saysActive.has(plain(f.text)) ? 'note' : 'text');
    }
    const claims = await engine.executeRaw<Raw>('SELECT claim, holder, active FROM takes WHERE page_id = $1', [now!.id]);
    for (const t of hidden.takes) if (t.active && !claims.some(o => o.active === true && takeKey(o) === takeKey(t))) differ(`what ${t.holder} thinks, "${t.claim}", is missing`, 'lost');
  }
  return brought;
}

type Save = (operation: string, page: { source: string; slug: string }, params: Raw) => Promise<void>;

/** Marks what is private only because of these pages. A deleted one is brought back for that while they still hide it. */
async function carryAll(engine: BrainEngine, origins: Here[], save: Save): Promise<void> {
  for (let at = 0; at < origins.length; at += 200) {
    const some = origins.slice(at, at + 200).map(p => ({ id: p.id, source_id: p.source, slug: p.slug }));
    const tried = new Set<string>();
    for (;;) {
      const blocked = await carryPrivate(engine, some, BATCH);
      const [origin, next] = [...blocked].find(([id, b]) => b.code === 'dependent_soft_deleted' && !tried.has(`${id} ${b.slug}`)) ?? [];
      if (!next) break;
      tried.add(`${origin} ${next.slug}`);
      const page = { source: some.find(o => o.id === origin)!.source_id, slug: next.slug! };
      const [row] = await engine.executeRaw<Raw>('SELECT id FROM pages WHERE (source_id, slug) = ($1, $2)', [page.source, page.slug]);
      await save('restore_page', page, { force: true });
      try { await markPagePrivate(engine, { id: n(row!.id), source_id: page.source, slug: page.slug }, BATCH); } finally { await save('delete_page', page, { force: true }); }
    }
  }
}

/** Every copied page gets the place that it has there. */
async function moveAll(engine: BrainEngine, reading: Reading, copied: Map<number, Here>, light: Map<number, { source: string; current: boolean; private: boolean }>, save: Save): Promise<number> {
  const goes = (id: number) => { const [at, to] = [copied.get(id), light.get(id)]; return at && to!.current && to!.source !== at.source ? to!.source : undefined; };
  let left = [...copied.values()].filter(p => goes(p.id) !== undefined);
  const count = left.length;
  // One whose text this brain didn't take has no mark yet, when only its source kept it from others.
  for (const p of left) {
    const [now] = light.get(p.id)!.private ? await reading(tx => pagesNamed(tx, [p])) : [];
    if (now?.open && !now.deleted) await markPagePrivate(engine, { id: p.id, source_id: p.source, slug: p.slug }, BATCH);
  }
  while (left.length) {
    const stuck: Here[] = [];
    for (const page of left) {
      const to = goes(page.id)!;
      const [other] = await engine.executeRaw<Raw>('SELECT id, deleted_at IS NOT NULL AS deleted FROM pages WHERE (source_id, slug) = ($1, $2)', [to, page.slug]);
      if (other && goes(n(other.id)) !== undefined) { stuck.push(page); continue; }
      if (other) await giveUp(engine, { id: n(other.id), source: to, slug: page.slug, deleted: other.deleted === true }, save);
      await move(engine, page, to);
      page.source = to;
    }
    if (stuck.length === left.length) {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}') ON CONFLICT DO NOTHING`, [ASIDE]);
      await move(engine, stuck[0]!, ASIDE);
      stuck[0]!.source = ASIDE;
    }
    left = stuck;
  }
  await engine.executeRaw('DELETE FROM sources WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM pages WHERE source_id = $1) AND NOT EXISTS (SELECT 1 FROM facts WHERE source_id = $1)', [ASIDE]);
  return count;
}

/** A deleted page whose name another one has now. Its owner's copy stays, as when the nightly cleanup takes it. */
async function giveUp(engine: BrainEngine, page: Here, save: Save): Promise<void> {
  if (!page.deleted) await save('delete_page', page, { force: true });
  await purgeDeletedPagesCoordinated(engine, 0, { only: p => p.source_id === page.source && p.slug === page.slug, allowBulkPurge: true });
  if ((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [page.id])).length) {
    throw opError('config_error', `${nameOf(page)} was deleted, another page has its name on the Rust engine, and this brain doesn't let go of the deleted one.`, 'Run gbrain pages purge-deleted --older-than 0h in the old brain, or give the page on the Rust engine another name, and run gbrain engine back again.');
  }
}

interface Body { truth?: string; timeline?: string; open?: [string, string] }
const textOf = (body: Body) => `${s(body.truth)}\n${s(body.timeline)}`;
interface Hidden { facts: ReadonlySet<string>; takes: Array<{ claim: string; holder: string; active: boolean }> }
const takeKey = (t: { claim?: unknown; holder?: unknown }) => `${s(t.holder)} ${plain(t.claim)}`;
/** `facts` and `takes` are what the brain there has of a page and its file doesn't say, because others get that file. */
function saidOf(page: NonNullable<Change['page']>, { file, facts }: Pick<Change, 'file' | 'facts'>): { file?: string; hidden: Hidden } {
  const texts = (isWanted: (f: Raw) => boolean) => new Set((facts ?? []).filter(([, f]) => isWanted(f)).map(([, f]) => plain(f.text)));
  const [mine, forAll] = [texts(f => f.visibility !== 'world'), texts(f => f.visibility === 'world' && !f.expired_at)];
  return {
    ...(typeof file === 'string' ? { file: withPrivateCells(file, claim => mine.has(claim) && !forAll.has(claim), page.slug) } : {}),
    hidden: { facts: mine, takes: (page.kept?.rows?.takes ?? []).map(row => JSON.parse(row) as Raw).map(t => ({ claim: s(t.claim), holder: s(t.holder), active: t.active === true })) },
  };
}
/** A fact can be private there although its file calls it open: the file is for those who had it. Here the file is all that says it. */
function withPrivateCells(file: string, isPrivate: (claim: string) => boolean, slug: string): string {
  const said = factsIn(file, slug);
  if (!said.facts.some(f => f.visibility === 'world' && isPrivate(plain(f.claim))) || fenceRewriteWarnings(said).length) return file;
  return replaceOrInsertFactsFence(file, renderFactsTable(said.facts.map(f => (isPrivate(plain(f.claim)) ? { ...f, visibility: 'private' as const } : f))));
}
const factsIn = (text: string, slug: string) => parseFactsFenceFor(text, { slug });

/**
 * The file with those rows of the facts table here that it may not show and that are still in the brain there: the private ones that nobody forgot, and
 * one that Postgres holds back and has no fact of. They keep their numbers.
 */
export function withHiddenFacts(file: string, stored: string, open: string, here: Array<{ text: string; private: boolean }>, there: NonNullable<Change['facts']>, slug = ''): string {
  const now = factsIn(file, slug), was = factsIn(stored, slug);
  const inFile = new Set(now.facts.map(f => plain(f.claim))), isShown = new Set(factsIn(open, slug).facts.map(f => plain(f.claim)));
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

/**
 * The texts the page had there. The first one is the text as it was copied, which the save here has kept already. A page whose name another one has by
 * now is only here, as something that one said before.
 */
async function keepVersions(engine: BrainEngine, reading: Reading, c: Change & { page: NonNullable<Change['page']> }, since: string, isCopied: boolean): Promise<number> {
  const versions = textsOf(c);
  if (!versions.length) return 0;
  const [now] = await reading(tx => pagesNamed(tx, [c.page]));
  if (!now) return 0;
  const old = await reading(tx => versionsOf(tx, now.id));
  const isNew = old.some(v => v.at >= since);
  let kept = 0;
  for (const [i, { number, at, text, v }] of versions.entries()) {
    if (old.some(o => o.text === text && (!c.current || o.at.slice(0, 19) === at.slice(0, 19)))) continue;
    if (i === 0 && isCopied && isNew && old.some(o => o.text === text)) continue;
    // Others get only a part of it there, or nothing, and here a version is theirs or the owner's.
    const isOpen = c.current === true && c.open_versions?.includes(number) === true;
    const fields = JSON.stringify({ ...v.frontmatter, ...(isOpen ? {} : { visibility: 'private' }) });
    await engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type, snapshot_at, change_reason) VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7::timestamptz, $8)`,
      [now.id, v.truth ?? '', v.timeline ?? '', fields, v.title ?? null, v.kind ?? null, at || since, v.reason ?? null]);
    kept++;
  }
  return kept;
}
export type Reading = <T>(what: (tx: BrainEngine) => Promise<T>) => Promise<T>;
export const hashOf = (truth: string, timeline: string) => new Bun.CryptoHasher('md5').update(`${truth}\n${timeline}`).digest('hex');
/** What a page said there that isn't its text any more. */
export function textsOf(c: Change): Array<{ number: number; at: string; text: string; v: Version }> {
  const all = (c.versions ?? []).map(([number, v]) => ({ number, at: s(v.at), text: hashOf(v.truth ?? '', v.timeline ?? ''), v }));
  if (c.current || !c.said || !c.page) return all;
  const [truth, timeline] = c.said, { title, kind, frontmatter, deleted_at } = c.page;
  return [...all, { number: 0, at: s(deleted_at), text: hashOf(truth, timeline), v: { title, kind, frontmatter, truth, timeline } }];
}

const NONE: Hidden = { facts: new Set(), takes: [] };
const withoutMarkers = (t: string) => t.replace(/^[ \t]*<!-- gbrain:materialized v1 [0-9a-f]{12} -->[ \t]*\r?\n.*(?:\r?\n|$)/gm, '');

/** All that this brain says on a page, for one that others get only a part of. */
async function wholeFile(tx: BrainEngine, p: Raw): Promise<string> {
  const page = p.page as Raw, body = p.body as Body;
  const tags = await tx.executeRaw<{ tag: string }>('SELECT tag FROM tags WHERE page_id = $1 ORDER BY tag', [p.id]);
  return serializePageToMarkdown({ slug: page.slug, type: page.kind, title: page.title, compiled_truth: s(body.truth), timeline: s(body.timeline), frontmatter: JSON.parse(s(page.frontmatter)) } as Page, tags.map(t => t.tag), p.private ? { frontmatterOverrides: { visibility: 'private' } } : {});
}

/**
 * What the file here doesn't say as the one there does, or null. A dated line that Postgres wrote into the text from its own timeline is none, and
 * neither is a row of `whole`, this brain's own text, that others don't get.
 */
export function differs(there: string, here: string, hidden: Hidden = NONE, whole: Body = {}, slug = ''): string | null {
  const [a, b] = [canonical(there, slug), canonical(here, slug)];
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
  const all = tablesOf(textOf(whole), slug), takes = new Set(hidden.takes.map(takeKey));
  if (!rows(a.facts, b.facts, all.facts, f => hidden.facts.has(plain(f.claim)))) return 'its facts differ';
  return rows(a.takes, b.takes, all.takes, t => takes.has(takeKey(t))) ? null : 'its takes differ';
}
const isRead = (table: Parameters<typeof fenceRewriteWarnings>[0]) => table.warnings.length === 0 && fenceRewriteWarnings(table).length === 0;
function tablesOf(text: string, slug: string) {
  const sorted = <T extends { rowNum: number }>(rows: T[]) => rows.map(({ rowNum: _, ...row }) => row).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  const own = withoutMarkers(text);
  return { facts: sorted(factsIn(own, slug).facts), takes: sorted(parseTakesFence(own).takes) };
}
function canonical(file: string, slug: string) {
  const { title, type, typeExplicit, tags, frontmatter, compiled_truth, timeline } = parseMarkdown(file);
  // Who reads it is held against each other by what it does, not by its word.
  const { trust_tier: _, visibility: _v, ...fields } = frontmatter;
  const without = (t: string, begin: string, end: string) => {
    const { beginIdx, endIdx } = locateOutsideCode(t, begin, end);
    return beginIdx < 0 || endIdx < beginIdx ? t : t.slice(0, beginIdx) + t.slice(endIdx + end.length);
  };
  // A table with a line that can't be read is compared as it is written.
  const prose = (t: string) => {
    let left = withoutMarkers(t);
    if (isRead(factsIn(t, slug))) left = without(left, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
    if (isRead(parseTakesFence(t))) left = without(left, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
    return left.split('\n').map(l => l.trimEnd()).filter(l => l && l !== '## Takes' && l !== '## Facts');
  };
  return { title: explicitMarkdownTitle(file) ? title : null, type: typeExplicit ? type : null, tags: [...tags].sort(), fields, text: prose(compiled_truth), timeline: prose(timeline), ...tablesOf(`${compiled_truth}\n${timeline}`, slug) };
}
