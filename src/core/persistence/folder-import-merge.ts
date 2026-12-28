/**
 * #13720: `gbrain import <folder>` run again. The folder stays the user's and the pages live in the brain, where agents add
 * facts, takes, links and timeline entries and edit text, so a file that differs from its page is not by itself newer than
 * the page. Every import records what it read (`ImportBase`, on its receipt), and the next import of a folder compares the
 * file and the page with that record, part by part, and title, type and frontmatter key by key: a part only the file changed comes from the file, a part only the brain
 * changed stays, timeline entries of both are kept, and a file whose other parts both changed is refused (`file_drift`).
 * Digests only, so a record holds no page text and outlives receipt compaction.
 */
import { existsSync } from 'node:fs';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrainEngine } from '../engine.ts';
import { EMBED_SKIP_KEY } from '../embed-skip.ts';
import type { ParsedPage } from '../import-file.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { comparableFrontmatter, parseMarkdown, type ParsedMarkdown } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { extractAndStripManagedFences, MANAGED_FENCES, preserveDbOnlyBodyFences, type ManagedFenceKind } from '../page-state/db-only-fences.ts';
import { pageSnapshotKey } from '../page-snapshot-batch.ts';
import { realpathOrResolve } from '../path-confine.ts';
import { compareTrust, isTrustTier } from '../trust/tier.ts';
import { HASH_EPHEMERAL_FRONTMATTER_KEYS } from '../utils.ts';
import { digest, sha256 } from './digest.ts';
import { EDIT_KEYS, storedLabelsToKeep } from './label-edit.ts';
import { materializedSnapshot } from './segmented-apply.ts';
import { PAGE_CONTENT_WRITES } from './supersession-sql.ts';

type PageText = Pick<ParsedPage, 'type' | 'title' | 'compiled_truth' | 'frontmatter'> & { timeline?: string | null };
const PARTS = ['text', 'facts', 'takes', 'links', 'timeline'] as const;
type Part = typeof PARTS[number];
const NAMES: Record<Part, string> = { text: 'text', facts: 'facts table', takes: 'takes table', links: 'links table', timeline: 'timeline' };
type Parts = Record<Part, string>;
type Marks = Record<string, string>;
/**
 * What the last import of a page read (`input` hashes the file's bytes) and left on the page and in the brain's file of it (`disk`, its bytes); `page` is null where the brain's own part stayed.
 * `entries` are the file's timeline entries, or one digest of them all when there are more than ENTRIES_MAX (a receipt has little room beside its intent).
 * `fields` are the title, type and frontmatter as the file stated them, `derived` the values gbrain gave the page itself. Any other value on the page is the brain's.
 */
export interface ImportBase { input: string | null; disk?: string; file: Parts; page: Record<Part, string | null>; entries: string; fields: Marks; derived: Marks }
export interface FolderImport { base: ImportBase | null; files_win?: true }

const ENTRIES_MAX = 200;
const short = (value: unknown) => digest(value).slice(0, 16);
const trimmed = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
const ofKinds = (kinds: readonly ManagedFenceKind[]) => MANAGED_FENCES.filter(spec => kinds.includes(spec.kind));
const without = (text: string, kinds: readonly ManagedFenceKind[]) => extractAndStripManagedFences(text, ofKinds(kinds)).stripped;
const KINDS = MANAGED_FENCES.map(spec => spec.kind);
/** Timeline text as entries: a list item, a heading or a bold date at the margin starts one, and every other line belongs to the entry above. */
const entriesOf = (timeline: string) => trimmed(timeline).split(/\n(?=(?:[-*+]|#{1,6}|\d+[.)])[ \t]|\*\*\d)/).map(entry => entry.replace(/(?:\r?\n[ \t]*)+$|\r$/, '')).filter(Boolean);
const entryKey = (entry: string) => digest(entry.replace(/\r$/gm, '')).slice(0, 8);
const entryKeys = (timeline: string) => entriesOf(timeline).map(entryKey);
const ALL = 'all:';
const allOf = (keys: Iterable<string>) => `${ALL}${digest([...new Set(keys)].sort())}`;

function partsOf(page: PageText): Parts {
  const body = extractAndStripManagedFences(page.compiled_truth ?? ''), tail = extractAndStripManagedFences(page.timeline ?? '');
  const fence = (kind: ManagedFenceKind) => short([body, tail].map(side => side.spans.filter(span => span.spec.kind === kind).map(span => span.block)));
  return { text: short(trimmed(body.stripped)),
    facts: fence('facts'), takes: fence('takes'), links: fence('links'), timeline: short(trimmed(tail.stripped)) };
}
const NONE = partsOf({ type: '', title: '', compiled_truth: '', frontmatter: {}, timeline: '' } as PageText);
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** A page a fact or a link created: its name as the heading and what was attached to it, with no text of its own. */
function holdsNoText(page: PageText, slug: string): boolean {
  const [, heading, rest] = /^(?:#[ \t]+([^\n]*))?([^]*)$/.exec(trimmed(without(page.compiled_truth ?? '', KINDS)))!;
  return !rest!.trim() && (heading === undefined || words(heading) === words(slug.split('/').pop()!));
}

type Fields = Record<string, unknown>;
/** Gate and trust markers describe the page's text, so they are not merged key by key. The capture dates beside them in the hash rule are ordinary keys. */
const MARKER_KEYS = HASH_EPHEMERAL_FRONTMATTER_KEYS.filter(key => key !== 'captured_at' && key !== 'ingested_at');
/** The markers a person sets for the page, whatever its text. `user_confirmed` confirms one text, and the gate's own `embed_skip` (`oversized`) is worked out again from the text. */
const setByHand = (fields: Fields, key: string) => key === 'trust_tier' && fields[key] !== 'user_confirmed' || key === EMBED_SKIP_KEY && (fields[key] as { reason?: unknown } | null | undefined)?.reason !== 'oversized';
/** What gbrain stamps on every page write (keepStoredProvenance, page-prepare.ts). */
const WRITE_STAMPS = ['source_kind', 'ingested_via', 'ingested_at'];
const fieldsOf = (page: PageText): Fields => ({ ...comparableFrontmatter(page.frontmatter), title: page.title, type: page.type });
const unmarked = (fields: Fields): Fields => Object.fromEntries(Object.entries(fields).filter(([key]) => !MARKER_KEYS.includes(key)));
const mark = (fields: Fields, key: string) => Object.hasOwn(fields, key) ? short(fields[key] ?? null) : undefined;
const marksOf = (fields: Fields, keys = Object.keys(fields)): Marks => Object.fromEntries(keys.map(key => [short(key), mark(fields, key)!]));
/** What a file states itself, with the `title` its import gives it. An import fills in or replaces other values from the page or the schema pack. */
function statedFields(file: ParsedMarkdown, title: string): Fields {
  const fields = fieldsOf({ ...file, title });
  if (!file.typeExplicit) delete fields.type;
  return fields;
}
/** The keys an import by an older gbrain may have carried over from the page. */
const CARRIED_KEYS = [...EDIT_KEYS, 'type', 'subtype', 'legacy_type', 'validate'];
/** Whether the page has everything `file` says, so replacing the file loses nothing: the page of a database-only file holds more than it. */
export function pageHoldsFile({ page, tags }: PageSnapshot, file: ParsedMarkdown): boolean {
  const has = partsOf(page), said = partsOf(file), all = (from: PageText): Fields => ({ ...from.frontmatter, title: from.title, type: from.type });
  const fields = all(page), stated = all(file);
  if (!file.typeExplicit) delete stated.type;
  return file.tags.every(tag => tags.includes(tag)) && PARTS.every(part => said[part] === NONE[part] || said[part] === has[part])
    && Object.keys(stated).every(key => mark(stated, key) === mark(fields, key)
      || (stated[key] === null || stated[key] === '') && CARRIED_KEYS.includes(key) && Object.hasOwn(fields, key));
}

function baseOf(input: string | null, page: PageText, fields: Marks): ImportBase {
  const parts = partsOf(page), entries = entryKeys(without(page.timeline ?? '', KINDS));
  return { input, file: parts, page: parts, entries: entries.length > ENTRIES_MAX ? allOf(entries) : entries.join(' '), fields, derived: {} };
}

/**
 * The record of an import by an older gbrain, from the page it left. It carried the tables of a database-only page and some
 * keys into the import, so those count as the file's only when the file it read (`content`, gone once the receipt is compacted) has the same.
 */
function olderBase(input: string | null, page: PageText, slug: string, content: string | null): ImportBase {
  const file = content === null ? null : parseMarkdown(content, slug), stated = file && partsOf(file), fields = fieldsOf(page);
  const base = baseOf(input, page, file ? marksOf(statedFields(file, page.title)) : marksOf(fields, Object.keys(fields).filter(key => !CARRIED_KEYS.includes(key))));
  if (content !== null) base.disk = sha256(content);
  if (file && !file.typeExplicit && file.type === page.type) base.derived = marksOf(fields, ['type']);
  for (const kind of KINDS) if (base.page[kind] !== NONE[kind] && stated?.[kind] !== base.page[kind]) {
    base.file = { ...base.file, [kind]: stated?.[kind] ?? '' };
    base.page = { ...base.page, [kind]: null };
  }
  return base;
}

/** Whether the import `base` records left the page its value under `key`, so the brain has not set it since. */
const leftBy = (base: ImportBase | null | undefined, page: Fields, key: string) => !!base && Object.hasOwn(page, key) && [base.fields[short(key)], base.derived[short(key)]].includes(mark(page, key)!);

/** Whether the brain changed any part or key of the page since the import `base` records. */
export function editedSince(base: ImportBase, page: PageText): boolean {
  const now = partsOf(page), fields = fieldsOf(page), marks = marksOf(fields);
  return PARTS.some(part => now[part] !== base.page[part]) || Object.keys(fields).some(key => !leftBy(base, fields, key)) || Object.keys(base.fields).some(key => !Object.hasOwn(marks, key));
}

/**
 * Title, type and frontmatter of the prepared `file` and the `page`, key by key: a key only the brain or only the file changed or
 * removed since `base` comes from that side. `ask` settles a key both changed: true takes the file's. `kept` names the keys whose value is the brain's.
 */
function mergeFields(file: Fields, stated: Fields, page: Fields, base: ImportBase | null, ask: (key: string) => boolean): { fields: Fields; kept: string[] } {
  const fields = { ...page };
  const kept: string[] = [];
  for (const key of new Set([...Object.keys(page), ...Object.keys(file)])) {
    const inPage = mark(page, key), inFile = mark(stated, key), read = base?.fields[short(key)];
    const untouched = inPage === undefined ? read === undefined || inFile === undefined : leftBy(base, page, key);
    if (mark(file, key) === inPage) { if (inFile !== inPage && !untouched) kept.push(key); }
    else if (untouched || inFile !== read && ask(key)) { if (Object.hasOwn(file, key)) fields[key] = file[key]; else delete fields[key]; }
    else kept.push(key);
  }
  return { fields, kept };
}

/**
 * The record of each page's last committed import. An import by an older gbrain left no record: the page as that import
 * left it (the page itself, or its saved version) stands in for the file, since those imports always replaced the page.
 * One that changed nothing left neither, so the import before it answers. A compacted one no longer names its file: it
 * counts only when no other import of the page could be meant. Reading the page's own file under `root` (sync, or
 * an import of that file by name) brings in what someone wrote there: that is an edit in the brain, never an import to go by.
 */
export async function readImportBases(engine: BrainEngine, sourceId: string, root: string, snapshots: readonly PageSnapshot[]): Promise<Map<string, ImportBase>> {
  const bases = new Map<string, ImportBase>();
  if (!snapshots.length) return bases;
  const rows = await engine.executeRaw<{ slug: string; live: boolean; unnamed: boolean; input: string | null; content: string | null; base: ImportBase | null; version: PageText | null }>(
    `SELECT DISTINCT ON (r.slug) r.slug, p.revision_write_request_id = r.id AS live, r.intent IS NULL AND (p.source_uri IS NULL OR p.source_uri NOT LIKE 'file:%' OR (SELECT count(*) FROM persistence_requests o WHERE o.source_id = r.source_id AND o.slug = r.slug
        AND o.state = 'committed' AND o.outcome->>'imported_file' = 'true' AND o.outcome->>'status' IS DISTINCT FROM 'skipped') > 1) AS unnamed, r.intent->>'inputHash' AS input, CASE WHEN NOT r.outcome ? 'import_base' THEN r.intent->>'content' END AS content, r.outcome->'import_base' AS base, v.version
       FROM persistence_requests r JOIN pages p ON p.source_id = r.source_id AND p.slug = r.slug
       LEFT JOIN LATERAL (SELECT jsonb_build_object('type', type, 'title', title, 'compiled_truth', compiled_truth, 'timeline', timeline, 'frontmatter', frontmatter) AS version
         FROM page_versions WHERE page_id = p.id AND write_request_id = r.id AND NOT r.outcome ? 'import_base' AND compiled_truth IS NOT NULL AND title IS NOT NULL ORDER BY id LIMIT 1) v ON true
      WHERE r.source_id = $1 AND r.slug = ANY($2::text[]) AND r.state = 'committed' AND r.outcome->>'imported_file' = 'true' AND NOT r.outcome ? 'own_file'
        AND (r.outcome ? 'import_base' OR (p.revision_write_request_id = r.id OR v.version IS NOT NULL)
          AND CASE WHEN r.intent IS NULL THEN NOT r.outcome ? 'noop' AND NOT r.outcome ? 'file_repaired' AND NOT r.outcome ? 'fast_imported_head'
            ELSE r.intent->>'kind' = 'managed_file_import' AND NOT starts_with(r.intent->>'inputPath', $3) END)
      ORDER BY r.slug, r.sequence DESC`, [sourceId, snapshots.map(snapshot => snapshot.page.slug), `${root}${sep}`]);
  for (const row of rows) {
    if (!row.base && row.unnamed) continue;
    const stored = row.version ?? (row.live ? (await materializedSnapshot(engine, snapshots.find(entry => entry.page.slug === row.slug)!))!.page : null);
    const base = row.base ?? (stored && olderBase(row.input, stored, row.slug, row.content));
    if (base) bases.set(pageSnapshotKey(sourceId, row.slug), base);
  }
  return bases;
}

/**
 * The deleted pages among `slugs` whose row the nightly cleanup has erased, each with the hash of the file its last folder
 * import read (null when no receipt says). The page's receipts outlive its row: the last one that wrote or removed the page is
 * the delete. A fact saved or forgotten under the page's name since writes no page. A page its owner purged is not one of these: its purge record refuses the text.
 */
export async function readErasedPages(engine: BrainEngine, sourceId: string, incarnation: string, slugs: readonly string[]): Promise<Map<string, string | null>> {
  if (!slugs.length) return new Map();
  const rows = await engine.executeRaw<{ slug: string; erased: boolean; input: string | null }>(
    `SELECT DISTINCT ON (r.slug) r.slug, r.operation = 'delete_page' AND (r.outcome->>'status' IS DISTINCT FROM 'purged' OR r.outcome->>'retention' = 'true') AS erased,
        (SELECT i.outcome->'import_base'->>'input' FROM persistence_requests i WHERE i.source_id = r.source_id AND i.source_incarnation = r.source_incarnation AND i.slug = r.slug
          AND i.state = 'committed' AND i.outcome ? 'import_base' AND NOT i.outcome ? 'own_file' ORDER BY i.sequence DESC LIMIT 1) AS input
       FROM persistence_requests r WHERE r.source_id = $1 AND r.source_incarnation = $2::uuid AND r.slug = ANY($3::text[]) AND r.state = 'committed'
        AND r.operation IN (${PAGE_CONTENT_WRITES},'restore_page','capture','revert_version') AND r.outcome->>'noop' IS DISTINCT FROM 'true' AND r.outcome->>'status' IS DISTINCT FROM 'duplicate'
      ORDER BY r.slug, r.sequence DESC`, [sourceId, incarnation, [...slugs]]);
  return new Map(rows.filter(row => row.erased).map(row => [row.slug, row.input]));
}

/**
 * The page's own file when it is another one than `inputPath` and still exists: a second folder with the same path in it.
 * An older gbrain stored the path as it is, not encoded as a URL, so the origin is read both ways.
 */
export function otherOriginFile(snapshot: PageSnapshot, inputPath: string): string | null {
  const uri = snapshot.page.source_uri;
  if (!uri?.startsWith('file://')) return null;
  const paths = [uri.slice('file://'.length)];
  try { paths.push(fileURLToPath(uri)); } catch { /* not a URL: the path as it is */ }
  return paths.includes(realpathOrResolve(inputPath)) ? null : paths.find(path => existsSync(path)) ?? null;
}

export function folderImportRefusal(slug: string, sourceId: string, inputPath: string, why: { part: string } | { other: string } | { deleted: true } | { erased: true }) {
  const [what, next] = 'erased' in why
    ? [`Import left page ${slug} deleted: it was deleted in the brain, and ${inputPath} would write it again. To have the page, bring its copy back (gbrain pages kept ${slug} --source ${sourceId} lists it) and import the folder again, or save the file as the page with gbrain put ${slug} --source-id ${sourceId} < ${inputPath}. To leave it deleted, take the file out of the folder.`,
      `Ask the user whether the page should come back. gbrain pages kept ${slug} --source ${sourceId} lists the copy the nightly cleanup kept, and gbrain pages kept restore <id> brings it back; gbrain put ${slug} --source-id ${sourceId} saves the file's text instead. If it should stay deleted, take the file out of the folder.`]
    : 'deleted' in why
    ? [`Import left page ${slug} deleted: it was deleted in the brain, and ${inputPath} would write it again. To have the page, bring it back with gbrain restore ${slug} --force and import the folder again. To leave it deleted, take the file out of the folder.`,
      `Ask the user whether the page should come back. gbrain restore ${slug} --source-id ${sourceId} --force brings it back as it was; then import the folder again, with --fresh if the file's text should win. If it should stay deleted, take the file out of the folder.`]
    : 'other' in why
      ? [`Import kept page ${slug}: it came from ${why.other} and was changed in the brain since, and ${inputPath} is another file with the same path. Rename one of the two files, or import this folder into a source of its own (--source).`,
        `The two files are different notes that want the same page. Ask the user to rename one of them, or import this folder into a source of its own (gbrain import <folder> --source <id>). Do not copy the page's text into ${inputPath}: that would replace the user's other note.`]
      : [`Import kept page ${slug}: its ${why.part} was changed in the brain, and ${inputPath} has a different one. Copy the page's version into the file, or import the folder with --fresh to take the file's.`,
        `Ask the user which version wins. To keep the page, copy what it says into the file (gbrain get ${slug} --source-id ${sourceId}) and import the folder again. To let the files win, import the folder again with --fresh. For every refused file it takes each part both sides changed from the file, a facts, takes or links table as a whole, so rows only the brain has in that table go too. Parts only the brain changed stay, and gbrain history ${slug} lists the replaced version.`];
  return opError('file_drift', what, `Nothing was imported for this file; the other files of the folder were. ${next}`,
    { reason: 'folder_import', why: 'Importing the file would replace something that exists only in the brain, and nothing says which of the two is right.' });
}

/** Own `text` with the tables of `kinds` taken from `other` instead. */
function withFences(text: string, other: string, kinds: readonly ManagedFenceKind[]): string {
  if (!kinds.length) return text;
  return preserveDbOnlyBodyFences({ body: without(text, kinds), tail: '' }, { body: without(other, KINDS.filter(kind => !kinds.includes(kind))), tail: '' }).body;
}

/**
 * Changes the prepared `file` to what the import should leave on `snapshot`'s page. Returns whether anything of the page was
 * kept, and the record of this import once the page is written. `stated` is the file as parsed, before anything stored in the
 * brain was carried into `file` (`dbOnly`: tables and privacy labels the file leaves out). Throws `refusal(part)` when the file and the page both changed something only a person can choose between.
 */
export function mergeFolderImport(file: ParsedPage, snapshot: PageSnapshot | null, input: string, folder: FolderImport | undefined,
  stated: ParsedMarkdown, dbOnly: boolean, refusal: (part: string) => Error): { kept: boolean; record(written: PageText): ImportBase } {
  const page = snapshot && !snapshot.page.deleted_at ? snapshot.page : null;
  const labels = page ? storedLabelsToKeep(page.frontmatter ?? {}, stated.frontmatter) : [];
  const inFile = partsOf(stated), fields = statedFields(stated, file.title), read = baseOf(input, file, marksOf(fields));
  for (const kind of KINDS) if (inFile[kind] === NONE[kind]) read.file[kind] = NONE[kind];
  const kept = new Set<Part>();
  let keptFields = false;
  if (folder && page) {
    const { base } = folder, brain = partsOf(page);
    const stub = !base && holdsNoText(page, snapshot!.page.slug);
    const sideOf = (part: Part): 'file' | 'page' | 'both' => {
      if (dbOnly && KINDS.includes(part as ManagedFenceKind) && read.file[part] === NONE[part] && brain[part] !== NONE[part]) return 'page';
      if (read.file[part] === brain[part] || base?.page[part] === brain[part]) return 'file';
      if (base && (base.input === input || base.file[part] === read.file[part])) return 'page';
      if (!base && part !== 'text' && (brain[part] === NONE[part] || read.file[part] === NONE[part])) return brain[part] === NONE[part] ? 'file' : 'page';
      if (part === 'timeline') return 'both';
      if (folder.files_win || stub && part === 'text') return 'file';
      throw refusal(NAMES[part]);
    };
    const side = Object.fromEntries(PARTS.map(part => [part, sideOf(part)])) as Record<Part, 'file' | 'page' | 'both'>;
    for (const part of PARTS) if (side[part] !== 'file') kept.add(part);
    const fileText = file.compiled_truth, fileTail = file.timeline ?? '', pageTail = page.timeline ?? '';
    // A table moves only when its side differs from the text around it; equal tables stay where they are.
    const moved = (around: 'file' | 'page') => KINDS.filter(kind => read.file[kind] !== brain[kind] && side[kind] !== around);
    const textSide = side.text === 'page' ? 'page' : 'file', tailSide = side.timeline === 'page' ? 'page' : 'file';
    let tail = tailSide === 'page' ? pageTail : fileTail;
    if (side.timeline === 'both') {
      const fileKeys = new Set(entryKeys(without(fileTail, KINDS))), inPage = new Set(entryKeys(without(pageTail, KINDS)));
      let had = new Set(base?.entries.split(' '));
      if (base?.entries.startsWith(ALL)) {
        // Entries both still have are the ones the last import read when neither side took one out. Otherwise nothing says who did.
        had = new Set([...fileKeys].filter(key => inPage.has(key)));
        if (allOf(had) !== base.entries) { if (!folder.files_win) throw refusal(NAMES.timeline); had = inPage; }
      }
      // An entry the brain rewrote or removed and the file still has: keeping both versions would be a guess.
      if (!folder.files_win && [...had].some(key => key && fileKeys.has(key) && !inPage.has(key))) throw refusal(NAMES.timeline);
      const added = entriesOf(without(pageTail, KINDS)).filter(entry => { const key = entryKey(entry); return !fileKeys.has(key) && !had.has(key); });
      if (added.length) tail = [tail.trimEnd(), ...added].filter(Boolean).join('\n'); else kept.delete('timeline');
    }
    const body = textSide === 'page' ? page.compiled_truth : fileText;
    file.compiled_truth = withFences(body, textSide === 'page' ? fileText : page.compiled_truth, moved(textSide));
    file.timeline = withFences(tail, tailSide === 'page' ? fileTail : pageTail, moved(tailSide));
    const merged = mergeFields(unmarked(fieldsOf(file)), unmarked(fields), unmarked(fieldsOf(page)), base?.input === input ? { ...base, fields: { ...base.fields, ...read.fields } } : base, key => {
      // A privacy label set in the brain outlives a file that does not state one, and every write in the brain stamps `ingested_at`: no question for a person.
      if (labels.includes(key) || key === 'ingested_at') return false;
      if (folder.files_win || stub && key === 'title' && page.type === file.type && words(page.title) === words(page.slug.split('/').pop()!)) return true;
      throw refusal(key === 'title' || key === 'type' ? key : `frontmatter key "${key}"`);
    });
    keptFields = merged.kept.length > 0;
    const { title, type, ...frontmatter } = merged.fields as { title: string; type: ParsedPage['type'] } & Fields;
    file.title = title; file.type = type;
    // Markers come with the text they describe: the page's own when its text stays, and beside the file's text when anything an agent wrote does.
    // One set in the brain without changing the text is about the page, so it stays too. A marker the file states still counts, but it never raises such a trust label,
    // or the one of a page that keeps anything written in the brain besides the stamps of the write (its stored tier stays low as well, import-prepare.ts).
    const tables = PARTS.slice(PARTS.indexOf('facts')).some(part => kept.has(part)), own: Fields = page.frontmatter ?? {};
    const sameText = brain.text === (base ? base.page.text : read.file.text);
    for (const key of MARKER_KEYS) {
      const mine = own[key], theirs = file.frontmatter[key], kin = key === 'trust_tier' && (tables || merged.kept.some(name => !WRITE_STAMPS.includes(name)));
      const set = mine !== undefined && setByHand(own, key) && (kin || sameText && !leftBy(base, own, key));
      // A `trust_tier` that is no tier says nothing.
      const silent = theirs === undefined || key === 'trust_tier' && !isTrustTier(theirs);
      const stays = silent ? mine !== undefined && (tables || set) : set && isTrustTier(mine) && isTrustTier(theirs) && compareTrust(mine, theirs) < 0;
      // Beside the page's own text, a marker someone newly set in the file counts too, and an `embed_skip` taken out of it goes.
      const said = Object.hasOwn(fields, key), news = textSide === 'page' && base!.input !== input && mark(fields, key) !== base!.fields[short(key)] && (said ? setByHand(fields, key) : key === EMBED_SKIP_KEY && leftBy(base, own, key))
        && (key === EMBED_SKIP_KEY ? mine === undefined || setByHand(own, key) : isTrustTier(theirs) && (!isTrustTier(mine) || compareTrust(theirs, mine) < 0));
      const value = (textSide === 'page' ? !news : stays) ? mine : theirs;
      if (value === undefined) delete frontmatter[key]; else frontmatter[key] = value;
      keptFields ||= set && stays;
    }
    file.frontmatter = frontmatter;
  }
  return { kept: kept.size > 0 || keptFields, record: written => {
    const left = partsOf(written), before = page ? fieldsOf(page) : {}, after = fieldsOf(written), had = page && partsOf(page);
    // A value the file does not state is gbrain's own when this import gave it, or an earlier one left it; otherwise it was set in the brain.
    const derived = Object.keys(after).filter(key => mark(after, key) !== mark(fields, key) && (!Object.hasOwn(before, key) || leftBy(folder?.base, after, key)));
    const carried = (part: Part) => left[part] !== read.file[part] && left[part] === had?.[part] && left[part] !== folder?.base?.page[part];
    return { ...read, derived: marksOf(after, derived), page: Object.fromEntries(PARTS.map(part => [part, kept.has(part) || carried(part) ? null : left[part]])) as ImportBase['page'] };
  } };
}
