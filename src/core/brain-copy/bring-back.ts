/**
 * Brings what was saved on the Rust engine back into the Postgres or PGLite brain it was copied from. The engine says which pages aren't as they were
 * copied; each of them is saved here the way any page is, from its file, so facts, links and the timeline follow. Doing it twice changes nothing, so one
 * that was stopped is simply done again.
 */
import { heldFenceFactRows } from '../facts/unfenced-facts.ts';
import { withdrawnFact } from '../facts/withdrawal-overlay.ts';
import { withdrawalCoversRowSql } from '../facts/withdrawal-schema.ts';
import { insertWithdrawals, type FiledWithdrawal } from '../facts/withdrawal-files.ts';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { withBeliefBatch } from '../belief/ledger.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, isHoldingSlug, parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, restoreHiddenFactRows, type ParsedFact } from '../facts-fence.ts';
import { readPageLinksFence, type LinksFenceRow } from '../links-fence.ts';
import { projectLinksFence } from '../links-fence-projection.ts';
import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { withEngineScope } from '../engine-scope.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { explicitMarkdownTitle, findTimelineSplitIndex, parseMarkdown, parseMarkdownHead, serializePageToMarkdown } from '../markdown.ts';
import type { Page } from '../types.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite, withTrustKeep } from '../persistence/context.ts';
import { sha256, stableJson } from '../persistence/digest.ts';
import { savesClaimFolders } from '../persistence/claim-origins.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';
import { submitPageMutation } from '../persistence/page-mutations.ts';
import { rehomeRows } from '../persistence/page-move-rows.ts';
import { purgeDeletedPagesCoordinated } from '../persistence/purge-deleted.ts';
import { readHonorAliases } from '../search/private-visibility.ts';
import { assertFenceRewritable, FenceRewriteRefusal, fenceRewriteWarnings } from '../fence-shared.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END, type ParsedTake } from '../takes-fence.ts';
import { holdAgainst, openAgain, openBefore } from './bring-check.ts';
import { finishSaves } from './closed.ts';
import { Folders, type Keep } from './bring-files.ts';
import { closedInFile, giveBack, wasClosedItself } from './limited.ts';
import type { Committed } from './own-checkouts.ts';
import { closeFacts, closeFirst, sealAgain, sealedOf, writeRows } from './bring-close.ts';
import { atOneMoment, factsOn, openFacts, pagesNamed, readPages, versionsOf, type Survey } from './read-postgres.ts';

type Raw = Record<string, unknown>;
interface Version { title?: string; kind?: string; frontmatter?: Raw; at?: string; reason?: string; truth?: string; timeline?: string; open?: [string, string] }
export interface Change {
  number: number;
  gone?: true;
  fact?: Raw;
  page?: { source: string; slug: string; path?: string; title?: string; kind?: string; frontmatter?: Raw; created_at?: string; deleted_at?: string; trust?: string; kept?: { postgres?: string; rows?: Record<string, string[]> } };
  private?: boolean;
  /** Only certain readers may read it here, and they get it back at the end. */
  limited?: true;
  /** Whether its name means this page there. */
  current?: boolean;
  file?: string | null;
  /** That file isn't UTF-8, and the text has a sign where a letter can't be read. */
  garbled?: boolean;
  /** Text and timeline of one whose name another page has now. */
  said?: [string, string] | null;
  versions?: Array<[number, Version]>;
  /** Those of all its versions that whoever may read the page gets whole. */
  open_versions?: number[];
  facts?: Array<[number, Raw]>;
}
/** `lost`: a page is missing, a purged one is here or something private is open, which always stops the way back. `held`: this brain doesn't have it as it is there, so somebody has to decide. `note`: only to know. */
export interface Difference { name: string; how: string; what: 'lost' | 'held' | 'note'; file?: string }
export interface Brought { saved: number; deleted: number; purged: number; moved: number; forgotten: number; versions: number; same: number; differences: Difference[] }
interface Here { id: number; source: string; slug: string; deleted: boolean }

const n = (v: unknown) => Number(v ?? 0);
const s = (v: unknown) => (v == null ? '' : String(v));
const plain = (text: unknown) => s(text).replace(/\s+/g, ' ').trim();
const nameOf = (p: { source: string; slug: string }) => `${p.source}/${p.slug}`;

/** What the brain there says of itself. Each reads its list from the beginning, as often as it's asked. */
export interface There {
  changes: () => AsyncIterable<Change>;
  /**
   * What every name means there, changed or not: number, source, name, whether it's deleted, whether only its owner reads it, and its `visibility`. It can be the owner's alone
   * without saying so, for what it was made from. Then the last are its number and those of everything it was made from, whether that closes it or not.
   */
  pages: () => AsyncIterable<[number, string, string, boolean, boolean, unknown, number[]?]>;
  /** The numbers of its private facts. */
  privateFacts: () => AsyncIterable<number>;
  /** Everything that was forgotten there. Of the words it has only a print. */
  withdrawals: () => AsyncIterable<FiledWithdrawal & { source: string }>;
  /** Whether each of these was forgotten there or before, for those readers. */
  areForgotten: (claims: Array<{ source: string; subject: string; visibility: string; text: string }>) => Promise<boolean[]>;
  /** What saves there say that nobody reads, because the file has another text. No text: the save deletes it. */
  held: () => Promise<Array<{ source: string; path: string; text: string | number[] | null }>>;
}
/** Where a page waits while another one has its place. Nobody reads it without being told of it. */
const ASIDE = 'moved-back-aside';

export async function bringBack(engine: BrainEngine, config: GBrainConfig, seen: Survey, of: { facts?: unknown }, since: string, said: There, git: Committed, keep: Keep, say: (line: string) => void): Promise<Brought> {
  const brought: Brought = { saved: 0, deleted: 0, purged: 0, moved: 0, forgotten: 0, versions: 0, same: 0, differences: [] };
  const isCopied = (id: number) => id <= seen.highestPage;
  // It's the same for every step, so none of them opens a page that only certain readers may read.
  const there: There = !seen.limitedAsPrivate ? said : { ...said, changes: async function* () { for await (const c of said.changes()) yield closedInFile(c, isCopied); } };
  const { changes } = there;
  const run = randomUUID().slice(0, 8);
  let writes = 0;
  const ctx = (sourceId: string) => ({ engine, config, logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, dryRun: false, remote: false, sourceId }) as unknown as OperationContext;
  /** `inFile`: its text has lines now that the committed file lacks, and the next full sync would take them out. */
  const save = async (operation: string, page: { id?: number; source: string; slug: string }, params: Raw, inFile = false) => {
    const submit = (over: string | true, more: Raw = {}) => submitPageMutation(ctx(page.source), { operation, params: { slug: page.slug, source_id: page.source, request_id: `move-back-${run}-${++writes}`, ...params, ...more, brought_back: over }, waitMs: 120_000 } as never);
    const writesNoFile = isFiled(page) || operation !== 'put_page' && await isOnlyRead(page.source);
    const file = inFile && writesNoFile && !await isOnlyRead(page.source) ? folders.hashOf(page) : undefined;
    try { await submit(file ?? (writesNoFile ? 'in_git' : true)); } catch (e) {
      // Its file was taken out of Git before it was restored there, and this brain never puts one into that folder. So the page is in the database alone.
      // The purge before this one still writes the page that had facts from both.
      if (params.purge && e instanceof OperationError && e.code === 'purge_blocked_pending_recovery') { await finishSaves(engine, config); await submit(writesNoFile ? 'in_git' : true); return; }
      if (operation === 'restore_page' && writesNoFile && e instanceof OperationError && e.detail === 'canonical_file_absent') { await submit('in_git', { detach: true }); return; }
      const changed = e instanceof OperationError && e.code === 'source_changed' ? await folders.keepChanged(page) : undefined;
      if (changed === undefined) throw e;
      await submit(changed);
    }
  };
  // A page that became private there has an older file in Git. Here it gets one that says so, as this brain does with every private page.
  const isFiled = (page: { id?: number; source: string; slug: string }) => {
    // It only passes through this place, and the file there is another page's by now.
    if (page.id !== undefined && isCopied(page.id) && pageOf.get(nameOf(page)) !== page.id && git.has(page)) return true;
    const known = page.id !== undefined && isCopied(page.id) ? light.get(page.id) : undefined, at = known?.current ? known : page;
    return git.has(at) && !light.get(pageOf.get(nameOf(at))!)?.private;
  };
  // This brain never writes into that folder. So a page that is deleted there keeps its file here, and the owner is told of it.
  const onlyRead = new Map<string, boolean>();
  const isOnlyRead = async (source: string) => {
    if (!onlyRead.has(source)) onlyRead.set(source, !savesClaimFolders(engine) && await getWorktreeBinding(engine, source) === null);
    return onlyRead.get(source)!;
  };
  const reading = <T>(what: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withEngineScope(tx, async () => {
    await atOneMoment(tx);
    await readHonorAliases(tx);
    return what(tx);
  }), { readOnly: true });
  const folders = await Folders.of(engine, keep, async page => {
    const [p] = await reading(async tx => readPages(tx, seen, (await pagesNamed(tx, [page])).map(x => x.id)));
    if (p) await save('put_page', page, { content: await reading(tx => wholeFile(tx, p)), force: true, allow_empty: true });
  }, (source, path) => git.hasFile(source, path));
  // Of a try that was stopped: later another page can have that name and the same text.
  await folders.left();
  const named = async (page: { source: string; slug: string }) => (await reading(tx => pagesNamed(tx, [page])))[0];

  const light = new Map<number, { gone: boolean; deleted: boolean; private: boolean; current: boolean; source: string; slug: string }>();
  // One that was deleted and written again is another page there. Here a name is one page, and the one that is there now is it.
  const pageOf = new Map<string, number>();
  const openVersions: number[] = [];
  /** Closed here before the brain moved. This brain opens none of them because the other one did. */
  const staysClosed = new Set<string>();
  const markedThere: number[] = [];
  for await (const c of changes()) {
    if (c.gone) light.set(c.number, { gone: true, deleted: false, private: false, current: false, source: '', slug: '' });
    if (!c.page) continue;
    light.set(c.number, { gone: false, deleted: Boolean(c.page.deleted_at), private: c.private === true, current: c.current === true, source: c.page.source, slug: c.page.slug });
    if (c.current) pageOf.set(nameOf(c.page), c.number);
    if (wasClosedItself(c)) staysClosed.add(nameOf(c.page));
    if (c.private && !c.limited && isCopied(c.number)) markedThere.push(c.number);
    if (c.current && !c.private) openVersions.push(...c.open_versions ?? []);
  }
  /** Pages that are deleted or purged there, and whose file nobody took out of Git. */
  const stillFiled = async () => {
    const found = new Map<string, string>();
    for (const p of [...[...light.values()].filter(p => p.deleted && p.current), ...purged.filter(p => !pageOf.has(nameOf(p)))]) {
      const path = git.fileOf(p);
      if (path !== undefined && await isOnlyRead(p.source)) found.set(nameOf(p), path);
    }
    return found;
  };
  const pages = async function* () { for await (const c of changes()) if (c.page && c.current) yield c as Change & { page: NonNullable<Change['page']> }; };
  const here = async (): Promise<Here[]> => (await engine.executeRaw<Raw>('SELECT id, source_id AS source, slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY($1::int[]) OR id > $2 ORDER BY id', [[...light.keys()].filter(isCopied), seen.highestPage]))
    .map(p => ({ id: n(p.id), source: s(p.source), slug: s(p.slug), deleted: p.deleted === true }));

  // A page of an earlier try is one that the other brain has given no number of here.
  const all = await here();
  const purged = all.filter(p => light.get(p.id)?.gone).map(({ source, slug }) => ({ source, slug }));
  const isAnother = (p: Here) => (isCopied(p.id) ? !light.get(p.id)!.gone && !light.get(p.id)!.current : pageOf.has(nameOf(p)));
  // Some were deleted before the brain moved, and another page has their name now.
  const under = [...light.values()].filter(p => p.current), names: Here[] = [];
  for (let at = 0; at < under.length; at += 500) names.push(...(await reading(tx => pagesNamed(tx, under.slice(at, at + 500)))).filter(p => isCopied(p.id) && pageOf.get(nameOf(p)) !== p.id));
  const untouched = new Set<number>(), wasOpen = await openBefore(reading, there);
  // Its owner may not know of the mark: the move gives it to every page with an older label.
  for (const p of await reading(async tx => pagesNamed(tx, (await tx.executeRaw<Raw>("SELECT source_id, slug FROM pages WHERE id = ANY($1::int[]) AND frontmatter->>'visibility' IS DISTINCT FROM 'private'", [markedThere])).map(r => ({ source: s(r.source_id), slug: s(r.slug) }))))) {
    if (!p.open && !p.deleted) brought.differences.push({ name: nameOf(p), how: 'it was changed on the Rust engine, where it is marked private itself. Here only an older label or another page closed it. It has the mark here too now, so what was made from it is private with it', what: 'note' });
  }
  const wasCalled = new Map(all.map(p => [p.id, nameOf(p)]));
  await closeFirst(engine, reading, {
    there: all.filter(p => light.get(p.id)?.private === true), openVersions,
    leaving: [...all.filter(p => { const to = light.get(p.id); return isCopied(p.id) ? isAnother(p) || to!.gone || to!.deleted || !to!.private || nameOf(to!) !== nameOf(p) : !pageOf.has(nameOf(p)); }), ...names],
  });
  const mine: number[] = [];
  for await (const number of there.privateFacts()) { const id = number - seen.factsAfter; if (id > 0 && id <= n(of.facts)) mine.push(id); }
  await closeFacts(engine, reading, mine);

  // What is gone first, so that every name is free for the page that has it now.
  const ofEarlierTry = new Set(all.filter(p => !isCopied(p.id) && !pageOf.has(nameOf(p))).map(nameOf));
  for (const old of all) {
    if (ofEarlierTry.has(nameOf(old)) && !isCopied(old.id)) {
      if (!old.deleted) await save('delete_page', old, { force: true });
    } else if (isCopied(old.id) && light.get(old.id)!.gone) {
      await save('delete_page', old, { purge: true, force: true });
      brought.purged++;
    } else if (isCopied(old.id) && isAnother(old) && !old.deleted && !pageOf.has(nameOf(old))) await save('delete_page', old, { force: true });
  }
  // Its text can be under another name there by now. A purge that somebody orders would keep it out from then on.
  if (ofEarlierTry.size) await purgeDeletedPagesCoordinated(engine, 0, { only: p => ofEarlierTry.has(nameOf({ source: p.source_id, slug: p.slug })), allowBulkPurge: true, byOrder: 'of_these_pages' });

  // An earlier try put a new page where one of its name was deleted before the move. That page has another name there by now, so the deleted one is deleted again.
  const deletedBefore = new Map<string, number>();
  for await (const [number, source, slug, isDeleted] of there.pages()) if (isDeleted && isCopied(number) && !light.has(number)) deletedBefore.set(nameOf({ source, slug }), number);
  for (const p of await reading(tx => pagesNamed(tx, [...deletedBefore.keys()].map(name => ({ source: name.slice(0, name.indexOf('/')), slug: name.slice(name.indexOf('/') + 1) }))))) {
    if (!p.deleted && !p.hidden && deletedBefore.get(nameOf(p)) === p.id) await save('delete_page', p, { force: true });
  }

  // What somebody forgot there is forgotten here first, so that no page saved below and nobody afterwards says it again.
  const withdrawn = new Map<string, FiledWithdrawal[]>();
  for await (const { source, ...w } of there.withdrawals()) withdrawn.set(source, [...withdrawn.get(source) ?? [], w]);
  const leaves = new Set<string>();
  for (const p of all) if (isCopied(p.id) && !light.get(p.id)!.gone && nameOf(light.get(p.id)!) !== nameOf(p)) leaves.add(p.source);
  const ended: number[] = [], replaced: number[] = [];
  for await (const c of changes()) {
    const id = c.number - seen.factsAfter;
    if (id > 0 && id <= n(of.facts) && (c.gone || c.fact?.expired_at)) { ended.push(id); if (!c.gone) replaced.push(id); }
  }
  // What is private in one of the two brains is private here by now.
  const open = new Set(await reading(tx => openFacts(tx, ended)));
  const endedPrivate = (await engine.executeRaw<Raw>('SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND expired_at IS NULL', [ended])).map(f => n(f.id)).filter(id => !open.has(id));
  /** `ofNobody`: also what was about a name without a page. */
  const forget = async (isLast: boolean, ofNobody: boolean) => {
    const sources = new Set((await engine.executeRaw<Raw>('SELECT id FROM sources')).map(o => s(o.id)));
    for (const [source, some] of withdrawn) {
      // A page that leaves would take them along to where nobody forgot it.
      if (!sources.has(source) || (!isLast && leaves.has(source))) continue;
      brought.forgotten += await writeRows(engine, async tx => {
        const over = await tx.executeRaw(`UPDATE facts f SET expired_at = now(), valid_until = LEAST(COALESCE(f.valid_until, now()), now()) FROM jsonb_to_recordset($2::text::jsonb) AS w(visibility text, subject text, fact_hash text)
          WHERE f.source_id = $1 AND f.id = ANY($3::bigint[]) AND f.expired_at IS NULL AND f.visibility = w.visibility AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversRowSql('w', 'f')} RETURNING f.id`, [source, JSON.stringify(some), ended]);
        await insertWithdrawals(tx, source, ofNobody ? await forWhom(tx, source, some) : some);
        return over.length;
      });
    }
  };
  await forget(false, false);
  // Rows that say something as valid although no fact there does, because it was forgotten.
  const forgotten = new Map<number, Set<string>>();
  for await (const c of pages()) {
    if (typeof c.file !== 'string') continue;
    const slug = c.page.slug, live = new Set((c.facts ?? []).filter(([, f]) => !f.expired_at).map(([, f]) => factKey(slug, f.text, f.subject)));
    const rows = factsIn(c.file, slug).facts.filter(f => f.active && !live.has(factKey(slug, f.claim, f.entity)));
    const claims = rows.flatMap(f => ['world', 'private'].map(visibility => ({ source: c.page.source, subject: f.entity ?? slug, visibility, text: f.claim })));
    const are = claims.length ? await there.areForgotten(claims) : [];
    const some = rows.filter((_, i) => are[2 * i] || are[2 * i + 1]);
    if (some.length) forgotten.set(c.number, new Set(some.map(f => factKey(slug, f.claim, f.entity))));
  }

  const read = (id: number) => reading(async tx => {
    const [p] = await readPages(tx, seen, [id]);
    if (p && (p.no_file || (p.page as Raw).deleted_at)) p.file = await wholeFile(tx, p);
    return p && { ...p, facts: await factsOn(tx, p.page as { source: string; slug: string }) } as Raw & { body: Body; facts: Awaited<ReturnType<typeof factsOn>> };
  });
  const refused = new Map<string, string>();
  // One page that this brain can't take, such as one that is too long for it, keeps nobody from going back.
  const isTaken = async (page: { source: string; slug: string }, how: () => Promise<void>) => {
    try { await how(); return true; } catch (e) {
      if (!(e instanceof OperationError || e instanceof FenceRewriteRefusal)) throw e;
      refused.set(nameOf(page), e.message);
      return false;
    }
  };
  const restore = (page: { source: string; slug: string }, at: { source: string; slug: string; id?: number }) => isTaken(page, () => save('restore_page', at, { force: true }));
  let done = 0;
  /** The page as it is there, in the place that it has here. */
  const bring = async ({ page, ...c }: Change & { page: NonNullable<Change['page']> }, at: { source: string; slug: string; id?: number; deleted?: boolean }) => {
    if (++done % 100 === 0) say(`${done} pages are back.`);
    const before = at.id === undefined ? undefined : await read(at.id);
    const { file, hidden, torn } = saidOf(page, c, before, forgotten.get(c.number));
    const isSame = before !== undefined && before.private === c.private && (file === undefined || differs(file, s(before.file), hidden, before.body, page.slug) === null);
    if (isSame && at.deleted === Boolean(page.deleted_at)) {
      // Something around it changed, as a page that it links to was purged. What a concept was made from isn't in its text.
      if (page.kind !== 'concept' && !c.versions?.length && wasCalled.get(c.number) === nameOf(page)) untouched.add(c.number);
      return;
    }
    let isLive = at.id !== undefined && !at.deleted;
    if (!isSame && torn) refused.set(nameOf(page), 'its facts table can\'t be read whole, and has a private fact or a forgotten one');
    else if (!isSame && file !== undefined) {
      if (at.deleted) isLive = await restore(page, at);
      const body = before?.body ?? {};
      const stored = textOf(body);
      if (!at.deleted || isLive) await isTaken(page, async () => {
        const rows = before ? await heldFenceFactRows(engine, at.source, at.slug, { prior: new Set(), added: new Set(withoutRow(file, before.facts, c.facts ?? [], page.slug)) }) : [];
        const whole = withHiddenFacts(file, stored, body.open ? body.open.join('\n') : stored, before?.facts ?? [], c.facts ?? [], page.slug, rows);
        // Here a text without a links table takes no link away. There it did.
        const links = readPageLinksFence({ compiled_truth: s(body.truth), timeline: s(body.timeline) }), gone = before && links.state === 'parsed' && readPageLinksFence({ compiled_truth: file }).state === 'absent' ? links.rows : [];
        const says = (now: LinksFenceRow[], was: LinksFenceRow[]) => writeRows(engine, tx => projectLinksFence(tx, { id: before!.id as number, source_id: at.source }, now, was));
        if (gone.length) await says([], gone);
        try {
          await save('put_page', at, { content: withHeldTakes(whole, stored, hidden.takes), force: true, allow_empty: true, ...(page.trust ? { brought_trust: page.trust } : {}) }, rows.some(f => f.visibility !== 'private'));
        } catch (e) {
          if (gone.length) await says(gone, gone);
          throw e;
        }
        isLive = true;
        if (isHoldingSlug(page.slug)) await nameSubjects(engine, await reading(tx => factsOn(tx, at)), (c.facts ?? []).map(([, f]) => f).filter(f => !f.expired_at));
      });
    } else if (at.deleted && !page.deleted_at) await restore(page, at);
    if (page.deleted_at && isLive) await save('delete_page', at, { force: true });
    if (!refused.has(nameOf(page))) brought[page.deleted_at ? 'deleted' : 'saved']++;
  };
  const copied = new Map((await here()).filter(p => isCopied(p.id)).map(p => [p.id, p]));
  for await (const c of pages()) { const at = copied.get(c.number); if (at) await bring(c, at); }
  brought.moved = await moveAll(engine, reading, seen, copied, light, save, folders);
  for await (const c of pages()) if (!copied.has(c.number)) await bring(c, await named(c.page) ?? c.page);
  // Whatever became of the others, none is valid here that isn't there. One that only got another number still is.
  const valid = new Map<string, Array<{ key: string; visibility: unknown }>>();
  for await (const c of pages()) if (c.facts?.length) valid.set(nameOf(c.page), c.facts.filter(([, f]) => !f.expired_at).map(([, f]) => ({ key: factKey(c.page.slug, f.text, f.subject), visibility: c.private ? undefined : f.visibility })));
  const left = async (ids: number[]) => (await engine.executeRaw<Raw>('SELECT id, source_id, source_markdown_slug, entity_slug, row_num, fact, visibility, expired_at IS NOT NULL AS ended FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id', [ids]))
    .filter(f => !valid.get(`${s(f.source_id)}/${s(f.source_markdown_slug)}`)?.some(v => v.key === factKey(s(f.source_markdown_slug), f.fact, f.entity_slug) && (v.visibility === undefined || v.visibility === f.visibility)));
  // A page's text here can have a row that its file there never had. While that row is open, the next save of the page would make a replaced fact valid again.
  const rows = new Map<string, Raw[]>();
  for (const f of await left(replaced)) if (f.source_markdown_slug && f.row_num != null) rows.set(`${s(f.source_id)}/${s(f.source_markdown_slug)}`, [...rows.get(`${s(f.source_id)}/${s(f.source_markdown_slug)}`) ?? [], f]);
  for (const [name, facts] of rows) {
    const at = await named({ source: s(facts[0]!.source_id), slug: s(facts[0]!.source_markdown_slug) });
    const p = at && await read(at.id);
    if (!p) continue;
    try {
      const mine = await engine.executeRaw<Raw>("SELECT row_num, fact FROM facts WHERE (source_id, source_markdown_slug) = ($1, $2) AND row_num IS NOT NULL AND visibility = 'private'", [at.source, at.slug]);
      const whole = await reading(tx => wholeFile(tx, p)), isOne = whole.split(FACTS_FENCE_BEGIN).length <= 2;
      const content = isOne ? withoutRows(whole, facts, mine, at.slug) : whole;
      if (content === undefined) continue;
      const said = `its facts table here still has what was replaced on the Rust engine: ${facts.map(f => `"${s(f.fact)}"`).join(', ')}`;
      if (at.deleted) brought.differences.push({ name, how: `${said}. It is deleted. If you restore it, that is valid again until you forget it`, what: 'note' });
      // Its file is the owner's, and only he changes what is in Git. Of two tables, nobody can say which row is meant.
      else if (git.has(at) || !isOne) brought.differences.push({ name, how: `${said}. The next save of the page makes that valid again, so strike its row out in the page's file, or forget it`, what: 'held' });
      else await save('put_page', at, { content, force: true, allow_empty: true });
    } catch (e) {
      rethrowCapabilityRefusal(e);
      if (!(e instanceof OperationError || e instanceof FenceRewriteRefusal)) throw e;
      brought.differences.push({ name, how: `its facts table still has a fact that was replaced on the Rust engine, and this brain can't change it: ${e.message}`, what: 'held' });
    }
  }
  await folders.finish(page => pageOf.has(nameOf(page)));
  const filed: Array<{ source: string; slug: string; path: string }> = [];
  for await (const c of pages()) if (!c.private && !c.page.deleted_at && git.has(c.page) && !refused.has(nameOf(c.page))) filed.push({ source: c.page.source, slug: c.page.slug, path: c.page.path ?? '' });
  await git.note(engine, filed);
  for await (const c of changes()) if (c.page) brought.versions += await keepVersions(engine, reading, c as never, since, isCopied(c.number));

  await forget(true, refused.size === 0);
  const end = (ids: number[]) => writeRows(engine, tx => tx.executeRaw('UPDATE facts SET expired_at = now(), valid_until = LEAST(COALESCE(valid_until, now()), now()) WHERE id = ANY($1::bigint[]) AND expired_at IS NULL', [ids]));
  for (const f of await left(ended)) {
    if (f.ended) continue;
    await end([n(f.id)]);
    brought.differences.push({ name: `${s(f.source_id)}/${s(f.source_markdown_slug) || s(f.entity_slug)}`, how: `its fact "${s(f.fact)}" isn't valid on the Rust engine any more, so it ended here too`, what: 'note' });
  }
  // On a private page there every fact is private. Here it can be one that everybody may read, and that one was forgotten. Not while somebody else's fact says the same.
  const openly = await engine.executeRaw<FiledWithdrawal & { source: string }>(`SELECT DISTINCT f.source_id AS source, f.visibility, COALESCE(f.entity_slug, f.source_markdown_slug) AS subject, w.fact_hash, to_char(w.withdrawn_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS withdrawn_on
    FROM facts f JOIN fact_withdrawals w ON w.source_id = f.source_id AND w.visibility = 'private' AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversRowSql('w', 'f')}
    WHERE f.id = ANY($1::bigint[]) AND f.visibility = 'world' AND f.expired_at IS NOT NULL AND COALESCE(f.entity_slug, f.source_markdown_slug) IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id = f.source_id AND o.expired_at IS NULL AND o.visibility = 'world' AND w.fact_hash IN (gbrain_fact_fingerprint(o.fact), gbrain_fact_fingerprint_v1(o.fact)))`, [endedPrivate]);
  for (const { source, ...w } of openly) await writeRows(engine, tx => insertWithdrawals(tx, source, [w]));
  const gone = [...light].filter(([id, p]) => p.gone && isCopied(id)).map(([id]) => id);
  for (const p of await engine.executeRaw<Raw>('SELECT source_id AS source, slug FROM pages WHERE id = ANY($1::int[])', [gone])) brought.differences.push({ name: `${s(p.source)}/${s(p.slug)}`, how: 'it was purged there and is still here', what: 'lost' });
  for (const { source, path, text } of await there.held()) {
    const name = `${source}/${path.replace(/\.md$/, '')}`, bytes = text === null ? null : Buffer.from(text as string);
    brought.differences.push({ name, what: 'note', how: bytes ? `a save of it was set aside on the Rust engine, because its file had another text, and what it says is in ${keep(`${name}.${sha256(bytes).slice(0, 8)}`, bytes)} now` : 'on the Rust engine a save that deletes it was set aside, because its file had another text' });
  }
  brought.differences.push(...[...git.unread, ...folders.notes].map(note => ({ ...note, what: 'note' as const })));
  for (const [name, path] of await stillFiled()) brought.differences.push({ name, how: `it is deleted, but its file ${path} is still in the Git repository of ${name.split('/')[0]}, which gbrain only reads. gbrain sync --full makes the page live again from it. To keep it deleted, remove the file and commit that`, what: 'held' });
  await openAgain(engine, there, new Set([...refused.keys(), ...staysClosed]));
  const marked = await holdAgainst(engine, reading, seen, of, there, new Set(refused.keys()), brought.differences, wasOpen, untouched);

  for await (const { number, fact } of changes()) {
    if (fact && !fact.page && number > seen.factsAfter + n(of.facts)) brought.differences.push({ name: `${s(fact.source)}/${s(fact.subject)}`, how: `the fact "${s(fact.text)}" belongs to no page`, what: 'held' });
  }
  for await (const { page, ...c } of pages()) {
    const now = await named(page);
    const p = now ? await read(now.id) : undefined;
    const { file, hidden } = saidOf(page, c, p, forgotten.get(c.number));
    const differ = (how: string, what: Difference['what'], text?: string) => brought.differences.push({ name: nameOf(page), how, what, ...(text === undefined ? {} : { file: text }) });
    const saysActive = new Set(file === undefined ? [] : factsIn(file, page.slug).facts.filter(f => f.active).map(f => factKey(page.slug, f.claim, f.entity)));
    const why = refused.get(nameOf(page));
    if (c.garbled && !page.deleted_at) differ('its file isn\'t UTF-8, so here it has a � for each letter that can\'t be read. Save the file as UTF-8, and commit that', 'note');
    if (why !== undefined) differ(`this brain doesn't take it: ${why}`, 'held', c.file ?? undefined);
    if (!p) {
      for (const [, f] of c.facts ?? []) if (!f.expired_at && !saysActive.has(factKey(page.slug, f.text, f.subject))) differ(`its fact "${s(f.text)}" isn't here either`, 'held');
      for (const t of hidden.takes) if (t.active) differ(`what ${t.holder} thinks, "${t.claim}", isn't here either`, 'held');
      continue;
    }
    await keepDays(engine, isCopied(now!.id) ? undefined : { id: now!.id, day: page.created_at }, page.slug, (c.facts ?? []).map(([, f]) => f), p.facts.filter(f => f.id > n(of.facts)));
    if (!c.private && p.private === true && !marked.has(nameOf(page))) differ('it is open there and private here', 'note');
    if (file !== undefined) {
      const how = differs(file, s(p.file), hidden, p.body, page.slug);
      if (how && why === undefined) differ(how, 'held', c.file ?? undefined);
      else brought.same++;
    }
    for (const d of factsAgainst(page.slug, (c.facts ?? []).map(([, f]) => ({ text: s(f.text), subject: s(f.subject), private: f.visibility !== 'world', ended: Boolean(f.expired_at) })), p.facts, c.private === true)) {
      // The file of a page that this brain doesn't take has them.
      const saysIt = saysActive.has(factKey(page.slug, d.fact.text, d.fact.subject));
      if (d.kind === 'missing' && saysIt && why !== undefined) continue;
      if (d.kind === 'open') differ(d.how, 'lost');
      else if (d.kind === 'missing') differ(d.how, 'held');
      else if (saysIt) differ(`${d.how}, though its page says it`, 'note');
      else {
        const key = factKey(page.slug, d.fact.text, d.fact.subject);
        await end(p.facts.filter(f => !f.ended && factKey(page.slug, f.text, f.subject) === key).map(f => f.id));
        differ(`${d.how}, so it ended here too`, 'note');
      }
    }
    const claims = await engine.executeRaw<Raw>('SELECT claim, holder, active FROM takes WHERE page_id = $1', [now!.id]);
    for (const t of hidden.takes) if (t.active && !claims.some(o => o.active === true && takeKey(o) === takeKey(t))) differ(`what ${t.holder} thinks, "${t.claim}", is missing`, 'held');
  }
  if (seen.limitedAsPrivate) brought.differences.push(...await giveBack(engine, reading, { changes: said.changes, isCopied, refused: new Set(refused.keys()), saveAgain: async page => {
    const [p] = await reading(tx => readPages(tx, seen, [page.id]));
    if (p) await save('put_page', page, { content: await reading(tx => wholeFile(tx, { ...p, private: false })), force: true, allow_empty: true });
  } }));
  return brought;
}

/** A name without a page is nobody in particular, so Postgres withdraws what was said about it for everybody. Not while somebody else's fact says the same. */
async function forWhom(tx: BrainEngine, source: string, all: FiledWithdrawal[]): Promise<FiledWithdrawal[]> {
  const bare = [...new Set(all.map(w => w.subject).filter(w => w !== '*' && !w.includes('/')))];
  if (!bare.length) return all;
  const known = new Set((await tx.executeRaw<Raw>('SELECT slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL', [source, bare])).map(p => s(p.slug)));
  const free = all.filter(w => w.subject !== '*' && !w.subject.includes('/') && !known.has(w.subject));
  const said = new Set((await tx.executeRaw<Raw>(`SELECT w.at FROM jsonb_to_recordset($2::text::jsonb) AS w(at int, visibility text, fact_hash text)
    WHERE EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.visibility = w.visibility AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)))`,
  [source, JSON.stringify(free.map((w, at) => ({ at, visibility: w.visibility, fact_hash: w.fact_hash })))])).map(o => n(o.at)));
  return [...all, ...free.filter((_, at) => !said.has(at)).map(w => ({ ...w, subject: '*' }))];
}

/** A save gives what is new here today's day. What was made there keeps its own: search goes by it wherever nothing else has a date. `updated_at` stays, so that what looks for changes finds it. */
async function keepDays(engine: BrainEngine, page: { id: number; day?: string } | undefined, slug: string, there: Raw[], here: HereFact[]): Promise<void> {
  const days = new Map<string, string>();
  // Of two that say the same, the one that still holds counts.
  for (const f of [...there].sort((a, b) => Number(!a.expired_at) - Number(!b.expired_at))) if (f.created_at) days.set(factKey(slug, f.text, f.subject), s(f.created_at));
  const facts = here.flatMap(f => { const day = days.get(factKey(slug, f.text, f.subject)); return day ? [{ id: f.id, day }] : []; });
  if (!page?.day && !facts.length) return;
  await writeRows(engine, async tx => {
    if (page?.day) await tx.executeRaw(`UPDATE pages SET created_at = $2::text::timestamptz, effective_date = CASE WHEN effective_date_source = 'fallback' THEN $2::text::timestamptz ELSE effective_date END
      WHERE id = $1 AND created_at > $2::text::timestamptz`, [page.id, page.day]);
    if (facts.length) await tx.executeRaw('UPDATE facts f SET created_at = d.day FROM jsonb_to_recordset($1::text::jsonb) AS d(id bigint, day timestamptz) WHERE f.id = d.id AND f.created_at > d.day', [JSON.stringify(facts)]);
  });
}

type Save = (operation: string, page: { source: string; slug: string }, params: Raw) => Promise<void>;

/** A name for a page that waits for another one's name. */
const onTheWay = (p: { id: number; slug: string }) => (p.slug.endsWith(`~back-${p.id}`) ? p.slug : `${p.slug}~back-${p.id}`);
/** Every copied page gets the place that it has there: another source, and another name if somebody gave its file one. */
async function moveAll(engine: BrainEngine, reading: Reading, seen: Survey, copied: Map<number, Here>, light: Map<number, { source: string; slug: string; current: boolean }>, save: Save, folders: Folders): Promise<number> {
  const goes = (id: number) => { const [at, to] = [copied.get(id), light.get(id)]; return at && to!.current && nameOf(to!) !== nameOf(at) ? to! : undefined; };
  const go = async (page: Here, to: { source: string; slug: string }) => {
    if (to.source === page.source) await rename(engine, page, to.slug, folders); else await move(engine, page, to.source, folders);
    Object.assign(page, { source: to.source, slug: to.slug });
  };
  let left = [...copied.values()].filter(p => goes(p.id) !== undefined);
  const count = left.length;
  while (left.length) {
    const stuck: Here[] = [];
    for (const page of left) {
      const to = goes(page.id)!;
      // A page that stays can have the old name in the new source, or the new one in the old source. So it goes over under a name that nobody has.
      if (to.source !== page.source && to.slug !== page.slug) {
        if (page.slug !== onTheWay(page)) await go(page, { source: page.source, slug: onTheWay(page) });
        await go(page, { source: to.source, slug: page.slug });
      }
      const [other] = await engine.executeRaw<Raw>('SELECT id, slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE (source_id, slug) = ($1, $2)', [to.source, to.slug]);
      if (other && goes(n(other.id)) !== undefined) { stuck.push(page); continue; }
      if (other) await giveUp(engine, reading, seen, page.id, { id: n(other.id), source: to.source, slug: to.slug, deleted: other.deleted === true }, save);
      await go(page, to);
    }
    // They have each other's places. One steps aside.
    if (stuck.length === left.length) {
      const page = stuck[0]!;
      if (goes(page.id)!.source === page.source) await go(page, { source: page.source, slug: onTheWay(page) });
      else {
        await writeRows(engine, tx => tx.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}') ON CONFLICT DO NOTHING`, [ASIDE]));
        await go(page, { source: ASIDE, slug: page.slug });
      }
    }
    left = stuck;
  }
  await writeRows(engine, tx => tx.executeRaw('DELETE FROM sources WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM pages WHERE source_id = $1) AND NOT EXISTS (SELECT 1 FROM facts WHERE source_id = $1)', [ASIDE]));
  return count;
}

/** A deleted page whose name another one has now. What it said stays with that one, for its owner, as when a page gets another text. */
async function giveUp(engine: BrainEngine, reading: Reading, seen: Survey, to: number, page: Here, save: Save): Promise<void> {
  if (!page.deleted) await save('delete_page', page, { force: true });
  const [p] = await reading(tx => readPages(tx, seen, [page.id]));
  if (p) {
    const kept = new Set((await reading(tx => versionsOf(tx, to))).map(v => v.text));
    const { title, kind, frontmatter, deleted_at } = p.page as Raw, { truth, timeline } = p.body as Body;
    const texts = [...(p.versions as Array<[number, boolean, Raw]>).map(([, , v]) => v), { title, kind, frontmatter, at: deleted_at, truth, timeline }] as Raw[];
    for (const v of texts) if (!kept.has(hashOf(s(v.truth), s(v.timeline)))) await addVersion(engine, to, { ...v, frontmatter: JSON.parse(s(v.frontmatter)) } as Version, s(v.at), false);
  }
  await purgeDeletedPagesCoordinated(engine, 0, { only: p => p.source_id === page.source && p.slug === page.slug, allowBulkPurge: true });
  if ((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [page.id])).length) {
    throw opError('config_error', `${nameOf(page)} was deleted, another page has its name on the Rust engine, and this brain doesn't let go of the deleted one.`, 'Run gbrain pages purge-deleted --older-than 0h in the old brain, or give the page on the Rust engine another name, and run gbrain engine back again.');
  }
}

interface Body { truth?: string; timeline?: string; open?: [string, string] }
const textOf = (body: Body) => `${s(body.truth)}\n${s(body.timeline)}`;
interface Hidden { facts: ReadonlySet<string>; takes: Array<{ claim: string; holder: string; active: boolean }> }
const takeKey = (t: { claim?: unknown; holder?: unknown }) => `${s(t.holder)} ${plain(t.claim)}`;
/** Two facts of a page are the same one if they say the same. The page of facts whose subject has no page has them about many, so there it counts too. */
const factKey = (slug: string, text: unknown, subject: unknown) => (isHoldingSlug(slug) ? `${s(subject)}\n${plain(text)}` : plain(text));
/**
 * `facts` and `takes` are what the brain there has of a page and its file doesn't say, because others get that file. `torn`: the
 * page has a private fact, and a facts table that can't be read whole. `here` is the page in this brain.
 */
function saidOf(page: NonNullable<Change['page']>, { file, facts, ...c }: Pick<Change, 'file' | 'facts' | 'private' | 'limited'>, here: (Raw & { body: Body; facts: HereFact[] }) | undefined, forgotten: ReadonlySet<string> = new Set()): { file?: string; hidden: Hidden; torn: boolean } {
  const mine = (facts ?? []).map(([, f]) => f).filter(f => f.visibility !== 'world');
  const inFile = new Set(mine.filter(f => f.in_file === true).map(f => factKey(page.slug, f.text, f.subject)));
  const live = new Set((facts ?? []).filter(([, f]) => !f.expired_at).map(([, f]) => factKey(page.slug, f.text, f.subject)));
  const said = typeof file === 'string' ? withForgotten(file, here ? textOf(here.body) : '', live, forgotten, page.slug) : undefined;
  const open = new Set((facts ?? []).filter(([, f]) => f.visibility === 'world').map(([, f]) => factKey(page.slug, f.text, f.subject)));
  // There every fact of such a page is private, so what its readers may not see is what they don't see here.
  const keyOf = (f: { text: string; subject: string }) => factKey(page.slug, f.text, f.subject), closed = new Set((c.limited && here?.facts || []).filter(f => f.private).map(keyOf));
  for (const f of here?.facts ?? []) if (!f.private) closed.delete(keyOf(f));
  const whole = said == null || (c.private && !closed.size) ? said : c.private ? withPrivateCells(said, closed, new Set(factsIn(said, page.slug).facts.map(f => factKey(page.slug, f.claim, f.entity))), '', page.slug) : withPrivateCells(said, inFile, open, shownOf(here), page.slug);
  const unsaid = typeof file === 'string' && here ? new Set(withoutRow(file, here.facts, facts ?? [], page.slug)) : new Set<number>();
  return {
    ...(typeof file === 'string' ? { file: whole ?? said ?? file } : {}), torn: said === null || (whole === null && (mine.length > 0 || here?.facts.some(f => f.private) === true)),
    hidden: { facts: new Set([...mine.map(f => factKey(page.slug, f.text, f.subject)), ...(here?.facts ?? []).filter(f => unsaid.has(f.id)).map(keyOf)]), takes: (page.kept?.rows?.takes ?? []).map(row => JSON.parse(row) as Raw).map(t => ({ claim: s(t.claim), holder: s(t.holder), active: t.active === true })) },
  };
}
/** Somebody can save an older text there, from before a fact was forgotten. No fact there counts by that, and here such a row stays struck. */
function withForgotten(file: string, stored: string, live: ReadonlySet<string>, forgotten: ReadonlySet<string>, slug: string): string | null {
  const said = factsIn(file, slug), keyOf = (f: { claim: string; entity?: string }) => factKey(slug, f.claim, f.entity);
  const struck = new Map(factsIn(stored, slug).facts.filter(f => f.forgotten).map(f => [keyOf(f), f]));
  const isForgotten = (f: (typeof said.facts)[number]) => f.active && !live.has(keyOf(f)) && (struck.has(keyOf(f)) || forgotten.has(keyOf(f)));
  if (!said.facts.some(isForgotten)) return file;
  if (fenceRewriteWarnings(said).length || file.split(FACTS_FENCE_BEGIN).length > 2) return null;
  return replaceOrInsertFactsFence(file, renderFactsTable(said.facts.map(f => (isForgotten(f) ? withdrawnFact(f, struck.get(keyOf(f))?.validUntil ?? new Date().toISOString().slice(0, 10)) : f))));
}
/** What others read of a page here. */
const shownOf = (p: (Raw & { body: Body }) | undefined) => (!p || p.private === true ? '' : p.body.open ? p.body.open.join('\n') : textOf(p.body));
/**
 * A fact can be private there although its file calls it open: the file is for those who had it. Here the file is all that says it. `null`: nobody can tell
 * which row it is. So is a row that no open fact there says, such as one that somebody forgot. A struck row stays open if others read exactly that here, or did until it was
 * forgotten there.
 */
function withPrivateCells(file: string, mine: ReadonlySet<string>, open: ReadonlySet<string>, shown: string, slug: string): string | null {
  const said = factsIn(file, slug);
  if (fenceRewriteWarnings(said).length || file.split(FACTS_FENCE_BEGIN).length > 2) return null;
  const rowOf = (f: (typeof said.facts)[number]) => JSON.stringify({ ...f, rowNum: 0 });
  const read = factsIn(shown, slug).facts;
  const isPrivate = (f: (typeof said.facts)[number]) => {
    const key = factKey(slug, f.claim, f.entity);
    if (!mine.has(key) && open.has(key)) return false;
    return !read.some(r => rowOf(r.active && !f.active && !mine.has(key) ? withdrawnFact(r, f.validUntil ?? '') : r) === rowOf(f));
  };
  if (!said.facts.some(f => f.visibility === 'world' && isPrivate(f))) return file;
  return replaceOrInsertFactsFence(file, renderFactsTable(said.facts.map(f => (isPrivate(f) ? { ...f, visibility: 'private' as const } : f))));
}
/** The file with the rows of these facts struck out, and with every row private whose fact is one of `mine`. `undefined`: none of them is open. */
function withoutRows(file: string, facts: Raw[], mine: Raw[], slug: string): string | undefined {
  const said = factsIn(file, slug);
  const isOf = (some: Raw[]) => (f: (typeof said.facts)[number]) => some.some(o => n(o.row_num) === f.rowNum && plain(o.fact) === plain(f.claim));
  const [isOver, isPrivate] = [isOf(facts), isOf(mine)];
  if (!said.facts.some(f => f.active && isOver(f))) return undefined;
  assertFenceRewritable('facts', said);
  const today = new Date().toISOString().slice(0, 10);
  return replaceOrInsertFactsFence(file, renderFactsTable(said.facts.map(row => {
    const f = isPrivate(row) ? { ...row, visibility: 'private' as const } : row;
    return f.active && isOver(f) ? { ...f, active: false, validUntil: f.validUntil && f.validUntil < today ? f.validUntil : today, context: ['superseded on the Rust engine', f.context].filter(Boolean).join(' | ') } : f;
  })));
}
const factsIn = (text: string, slug: string) => parseFactsFenceFor(text, { slug });

/**
 * The file with those rows of the facts table here that it may not show and that are still in the brain there: the private ones that nobody forgot, and
 * one that Postgres holds back and has no fact of. So are `rows`, facts that are valid in both brains and have no row in either text: without one, the table of
 * such a file would end them here. They keep their numbers.
 */
function withHiddenFacts(file: string, stored: string, open: string, here: HereFact[], there: NonNullable<Change['facts']>, slug: string, rows: readonly ParsedFact[]): string {
  const now = factsIn(file, slug), was = factsIn(stored, slug);
  const keyOf = (f: { claim: string; entity?: string }) => factKey(slug, f.claim, f.entity);
  const row = (f: { claim: string; entity?: string; active: boolean }) => `${f.active} ${keyOf(f)}`;
  const inFile = new Set(now.facts.map(row)), isShown = new Set(factsIn(open, slug).facts.map(row));
  const only = there.map(([, f]) => f).filter(f => f.visibility !== 'world');
  const [all, live] = [only, only.filter(f => !f.expired_at)].map(some => new Set(some.map(f => factKey(slug, f.text, f.subject))));
  const chosen = new Set(was.facts.filter(f => {
    const key = keyOf(f);
    return !inFile.has(row(f)) && ((f.active ? live : all)!.has(key) || (!isShown.has(row(f)) && !here.some(o => factKey(slug, o.text, o.subject) === key)));
  }).map(f => f.rowNum));
  const added = now.facts.length || chosen.size ? rows : [], numbers = new Set(added.map(f => f.rowNum));
  if (!chosen.size && !added.length) return file;
  assertFenceRewritable('facts', now);
  assertFenceRewritable('facts', was);
  const isPrivate = (f: { claim: string; entity?: string }) => here.some(o => o.private && factKey(slug, o.text, o.subject) === keyOf(f));
  const had = was.facts.filter(f => chosen.has(f.rowNum) || !numbers.has(f.rowNum)).map(f => (chosen.has(f.rowNum) ? { ...f, visibility: isPrivate(f) ? 'private' as const : f.visibility } : { ...f, visibility: 'world' as const }));
  const merged = restoreHiddenFactRows(now, { ...was, facts: [...had, ...added.filter(f => !chosen.has(f.rowNum))] }, new Set([...chosen, ...numbers]));
  return merged ? replaceOrInsertFactsFence(file, renderFactsTable(merged.merged)) : file;
}

/** Those facts here that are valid there too and have no row in the file. */
function withoutRow(file: string, here: HereFact[], there: NonNullable<Change['facts']>, slug: string): number[] {
  const live = new Set(there.filter(([, f]) => !f.expired_at).map(([, f]) => factKey(slug, f.text, f.subject))), said = new Set(factsIn(file, slug).facts.map(f => factKey(slug, f.claim, f.entity)));
  return here.filter(f => { const key = factKey(slug, f.text, f.subject); return !f.ended && live.has(key) && !said.has(key); }).map(f => f.id);
}

/** A save in Postgres changes a row of such a page in place and keeps whom it was about. */
async function nameSubjects(engine: BrainEngine, here: HereFact[], there: Raw[]): Promise<void> {
  const keyOf = (f: { text?: unknown; subject?: unknown }) => `${s(f.subject)}\n${plain(f.text)}`;
  const [ours, theirs] = [here.filter(f => !f.ended), new Set(there.map(keyOf))];
  const free = ours.filter(f => !theirs.has(keyOf(f)));
  for (const f of there) {
    if (ours.some(o => keyOf(o) === keyOf(f))) continue;
    const at = free.findIndex(o => plain(o.text) === plain(f.text));
    if (at === -1) continue;
    const [fact] = free.splice(at, 1);
    await writeRows(engine, tx => tx.executeRaw("UPDATE facts SET entity_slug = NULLIF($2, ''), visibility = CASE WHEN $3::boolean THEN 'private' ELSE visibility END WHERE id = $1::bigint", [fact!.id, s(f.subject), f.visibility !== 'world']));
  }
}

type HereFact = Awaited<ReturnType<typeof factsOn>>[number];
interface ThereFact { text: string; subject: string; private: boolean; ended: boolean }
/** Every fact there is here, about the same one and as valid, and none is open that wasn't. */
export function factsAgainst(slug: string, there: ThereFact[], here: HereFact[], isPrivatePage: boolean): Array<{ fact: ThereFact; how: string; kind: 'missing' | 'open' | 'ended' }> {
  const out: ReturnType<typeof factsAgainst> = [];
  const keyOf = (f: { text: string; subject: string }) => factKey(slug, f.text, f.subject);
  for (const key of new Set(there.map(keyOf))) {
    const [a, b] = [there.filter(f => keyOf(f) === key), here.filter(f => keyOf(f) === key)];
    const fact = a.find(f => !f.ended) ?? a[0]!;
    const tell = (how: string, kind: 'missing' | 'open' | 'ended') => out.push({ fact, how: `its fact "${fact.text}" ${how}`, kind });
    if (!isPrivatePage && a.every(f => f.private) && b.some(o => o.open)) { tell('is private there and open here', 'open'); continue; }
    if (fact.ended) { if (!b.length) tell('is missing', 'missing'); else if (b.some(o => !o.ended)) tell('has ended there', 'ended'); continue; }
    if (a.every(f => f.ended || b.some(o => !o.ended && (!f.private || isPrivatePage || !o.open)))) continue;
    tell(b.some(o => o.ended) ? 'has ended here' : 'is missing', 'missing');
  }
  return out;
}

/**
 * The file with those takes of the text here that only their holder or the owner sees. They keep their numbers, and so do takes that were removed, which the file there
 * doesn't say either. One of the file that has such a number gets a free one, and so does what names it.
 */
export function withHeldTakes(file: string, stored: string, hidden: Hidden['takes']): string {
  const keys = new Set(hidden.map(takeKey));
  const [now, was] = [parseTakesFence(file), parseTakesFence(stored)];
  const there = new Set(now.takes.map(takeKey));
  const held = was.takes.filter(t => keys.has(takeKey(t)) && !there.has(takeKey(t)));
  const removed = now.takes.length ? was.reservedRowNums.filter(n => !now.reservedRowNums.includes(n)) : [];
  if (!held.length && !removed.length) return file;
  assertFenceRewritable('takes', now);
  const taken = new Set([...held.map(t => t.rowNum), ...removed]);
  let last = Math.max(...taken, ...now.takes.map(t => t.rowNum), ...now.reservedRowNums);
  const other = new Map(now.takes.filter(t => taken.has(t.rowNum)).map(t => [t.rowNum, ++last]));
  const before = new Map(was.takes.map(t => [`${t.rowNum} ${takeKey(t)}`, t.source]));
  // What the text here said already names the take of before.
  const sourceOf = (t: ParsedTake) => (before.get(`${t.rowNum} ${takeKey(t)}`) === t.source ? t.source : t.source?.replace(/(superseded by #)(\d+)/gi, (all, by: string, n: string) => (other.has(Number(n)) ? `${by}${other.get(Number(n))}` : all)));
  const all: ParsedTake[] = [...now.takes.map(t => ({ ...t, source: sourceOf(t), rowNum: other.get(t.rowNum) ?? t.rowNum })), ...held].sort((a, b) => a.rowNum - b.rowNum);
  const table = renderTakesFence(all, [...now.reservedRowNums, ...removed]);
  const { beginIdx, endIdx } = locateOutsideCode(file, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
  if (beginIdx !== -1) return file.slice(0, beginIdx) + table + file.slice(endIdx + TAKES_FENCE_END.length);
  const { body } = parseMarkdownHead(file);
  const lines = body.split('\n'), at = findTimelineSplitIndex(lines);
  const head = file.slice(0, file.length - body.length);
  if (at === -1 || !file.endsWith(body)) return `${file.trimEnd()}\n\n## Takes\n\n${table}\n`;
  return `${head}${lines.slice(0, at).join('\n').trimEnd()}\n\n## Takes\n\n${table}\n\n${lines.slice(at).join('\n')}`;
}

/** Moves a page with all that hangs on it, as `gbrain pages move` does, but in the database alone. */
async function move(engine: BrainEngine, page: Here, to: string, folders: Folders): Promise<void> {
  const leaves = await folders.leaving(page, to);
  const attribution = await maintenanceAttribution(engine);
  const publicationId = randomUUID(), beliefs = { appended: 0 };
  await engine.transaction(async tx => {
    const sources = new Map((await tx.executeRaw<Raw>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE', [[page.source, to]])).map(x => [s(x.id), s(x.incarnation)]));
    if (!sources.has(to)) throw opError('config_error', `${nameOf(page)} was moved to the source ${to}, which this brain doesn't have.`, `Add it with gbrain sources add ${to}, and run the command again.`);
    await tx.lockPageKeys([{ sourceId: page.source, slug: page.slug }, { sourceId: to, slug: page.slug }]);
    await withCoordinatedWrite(tx, [page.source, to], () => withBeliefBatch(tx, { sourceId: page.source, slugs: [page.slug], publicationId, op: 'move_back', remote: false, report: beliefs, cause: { moved_to: to } }, () => withTrustKeep(tx, ['pages', 'facts'], async () => {
      const links = await tx.executeRaw<RelationshipKey>(`SELECT from_page_id, to_page_id, link_type FROM links WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1
        UNION SELECT from_page_id, to_page_id, link_type FROM link_transitions WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1`, [page.id]);
      const [sealed] = await sealedOf(tx, [page.id]);
      await rehomeRows(tx, { from: page.source, to, from_incarnation: sources.get(page.source)!, to_incarnation: sources.get(to)!, slug: page.slug, page_id: page.id, opens: false });
      await refreshRelationships(tx, links);
      await folders.arrive(tx, { source: to, slug: page.slug });
      if (sealed) await sealAgain(tx, { ...sealed, source: to });
    })), attribution);
    await leaves(tx);
  });
  if (beliefs.appended) await markBeliefCommits(engine, [publicationId]);
  await folders.left();
}

/** Its links, facts and history go along, and its name before still finds it. */
async function rename(engine: BrainEngine, page: Here, slug: string, folders: Folders): Promise<void> {
  const leaves = await folders.leaving(page, page.source);
  const publicationId = randomUUID(), beliefs = { appended: 0 }, slugs = [page.slug, slug];
  await writeRows(engine, async tx => {
    await tx.lockPageKeys(slugs.map(x => ({ sourceId: page.source, slug: x })));
    await withBeliefBatch(tx, { sourceId: page.source, slugs, publicationId, op: 'move_back', remote: false, report: beliefs }, async () => {
      const [sealed] = await sealedOf(tx, [page.id]);
      if (await tx.updateSlug(page.slug, slug, { sourceId: page.source }) !== 1) throw opError('source_changed', `${nameOf(page)} isn't there any more, so it can't be called ${slug}.`, 'Run gbrain engine back again.');
      // origin-guard-ok: this only takes the page's old file from it
      await tx.executeRaw('UPDATE pages SET source_path = NULL WHERE id = $1 AND source_path IS NOT NULL', [page.id]);
      for (const name of slugs.filter(x => x === onTheWay({ ...page, slug: x }))) {
        await tx.executeRaw('DELETE FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [page.source, name]);
        await tx.executeRaw('DELETE FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2', [page.source, name]);
      }
      await folders.arrive(tx, { source: page.source, slug });
      if (sealed) await sealAgain(tx, { ...sealed, slug });
    });
    await leaves(tx);
  });
  if (beliefs.appended) await markBeliefCommits(engine, [publicationId]);
  await folders.left();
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
    await addVersion(engine, now.id, v, at || since, isOpen);
    kept++;
  }
  return kept;
}
async function addVersion(engine: BrainEngine, page: number, v: Version, at: string, isOpen: boolean): Promise<void> {
  const fields = JSON.stringify({ ...v.frontmatter, ...(isOpen ? {} : { visibility: 'private' }) });
  await writeRows(engine, tx => tx.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type, snapshot_at, change_reason) VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, COALESCE(NULLIF($7, '')::timestamptz, now()), $8)`,
    [page, v.truth ?? '', v.timeline ?? '', fields, v.title ?? null, v.kind ?? null, at, v.reason ?? null]));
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
  // This brain works out the subtype of a page that has none. Postgres keeps no order of the names inside a field.
  const field = [...new Set([...Object.keys(a.fields), ...Object.keys(b.fields)])].find(f => stableJson({ v: a.fields[f] }) !== stableJson({ v: b.fields[f] }) && !(f === 'subtype' && a.fields[f] === undefined));
  if (field !== undefined) return `its field ${field} differs`;
  if (!same(a.text, b.text)) return 'its text differs';
  if (!same(a.timeline, b.timeline)) return 'its timeline differs';
  const rows = <T,>(x: T[], shown: T[], all: T[], isHidden: (row: T) => boolean) => {
    const [had, open] = [x, shown].map(some => new Set(some.map(row => JSON.stringify(row))));
    return same(x, (all.length ? all : shown).filter(row => had!.has(JSON.stringify(row)) || (open!.has(JSON.stringify(row)) && !isHidden(row))));
  };
  const all = tablesOf(textOf(whole), slug), takes = new Set(hidden.takes.map(takeKey));
  if (!rows(a.facts, b.facts, all.facts, f => hidden.facts.has(factKey(slug, f.claim, f.entity)))) return 'its facts differ';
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
  // A table with a line that can't be read, or one of two, is compared as it is written.
  const isOne = (begin: string) => `${compiled_truth}\n${timeline}`.split(begin).length <= 2;
  const prose = (t: string) => {
    let left = withoutMarkers(t);
    if (isOne(FACTS_FENCE_BEGIN) && isRead(factsIn(t, slug))) left = without(left, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
    if (isOne(TAKES_FENCE_BEGIN) && isRead(parseTakesFence(t))) left = without(left, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
    return left.split('\n').map(l => l.trimEnd()).filter(l => l && l !== '## Takes' && l !== '## Facts');
  };
  return { title: explicitMarkdownTitle(file) ? title : null, type: typeExplicit ? type : null, tags: [...tags].sort(), fields, text: prose(compiled_truth), timeline: prose(timeline), ...tablesOf(`${compiled_truth}\n${timeline}`, slug) };
}
