/**
 * `gbrain transcripts archive` on the opt-in rust-next engine: one page per chat and day, from the files that agents keep on this machine. Reading,
 * redaction and layout are the other engines'. There is no ledger here: the page itself says how far it goes, and `chats.names`, beside the brain, which
 * pages there were, so one that somebody deleted stays deleted. What was hidden in a chat is in `chats.redacted/` (rust-next/chat-records.ts).
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomic-write.ts';
import { setCliExitVerdict, writeJsonDocument } from '../../core/cli-force-exit.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { parseDataFrontmatter } from '../../core/data-frontmatter.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { canonicalizePathWithAncestors } from '../../core/path-confine.ts';
import { chatRecords, chatRecordsOfMovedBrain } from '../../core/rust-next/chat-records.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { isWithinRoot } from '../../core/sync-git.ts';
import { DEFAULT_ARCHIVE_SOURCE, DEFAULT_RUN_WINDOW_DAYS, defaultArchiveReaders, scanReader, withSessionFiles, type ArchiveConversation, type ArchiveReader, type ArchiveScanEntry } from '../../core/transcripts/archive.ts';
import { addDays, assertTimeZone, localDay, renderArchiveDay, renderDayIndex, sliceSessionByDay, type ArchiveDayInput, type DayIndexEntry } from '../../core/transcripts/archive-day.ts';
import { unreadMessage, type UnreadSessions } from '../../core/transcripts/archive-unread.ts';
import { parseTranscriptMaxBytes } from '../../core/transcripts/byte-cap.ts';
import { createHermesSnapshotPool } from '../../core/transcripts/hermes-snapshot.ts';
import { redactAgain, type KnownRedaction } from '../../core/transcripts/known-secrets.ts';
import { loadImportRedactionPatterns, PART_TARGET_BYTES, redactSession, renderPartContent, type RedactedSession, type RenderedPart } from '../../core/transcripts/render.ts';
import { shownBefore, startsAsBefore, textsOf, withoutAddedText, type SavedTurn } from '../../core/transcripts/saved-page.ts';
import { asBefore, goneFrom, joinParts, openMarks, turnOf } from '../../core/transcripts/saved-turns.ts';
import { fileHasTimes, transcriptFullId, type ParsedSession, type TranscriptMessage } from '../../core/transcripts/types.ts';
import { ask, refuseIfLeft, rustNextConfig } from './client.ts';
import { embedLater } from './embed.ts';
import { runRustNextCommand } from './save.ts';
import { newSource, onlyTheHost, read, usage, validId } from './sources.ts';

const FILE = 'chats.json';
const NAMES = 'chats.names';
interface Reader { harness: string; conversations: number; newest?: string; unread?: string; error?: string }
interface State {
  off?: boolean;
  source?: string;
  /** The first run's, for good: with another one a turn could belong to another day and be saved twice. */
  timezone?: string;
  /** The last run that saved everything it found: the day it began from the next time. */
  reached?: string;
  last?: { at: string; from: string; to: string; saved: number; failed: number; readers: Record<string, Reader> };
}
type Status = 'saved' | 'unchanged' | 'planned' | 'deleted' | 'failed';
interface Day { harness: string; day: string; slug: string; status: Status; messages: number; pages: number; redactions?: number; why?: string }

const HELP = `Usage: gbrain transcripts archive <command>

  run [--dry-run] [--json]          Save the chats of today and the days since the last run
  backfill --from <day> [--to <day>] [--dry-run] [--json]
                                    Save older ones too, the newest first
  status [--json]                   Whether it's on, what the last run read, and what it couldn't
  on [--source <id>] | off          Turn it on or off. Pages that are there stay
  Also for run and backfill: --include-guardian, --max-bytes <size>

It reads the chats that Claude Code, Codex, OpenClaw, Hermes and Gemini CLI keep on this machine and saves a page for each
chat and day, without passwords and keys, in a source of its own (${DEFAULT_ARCHIVE_SOURCE}) that only you read. A page you change is
only added to, and one you delete isn't made again.

This is the opt-in rust-next engine. It doesn't have the other commands yet.
`;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const say = (text: string) => process.stdout.write(`${text}\n`);
const oneLine = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
const mark = (body: string) => createHash('sha256').update(body.trim()).digest('hex');

export function archiveState(dir: string): State {
  let text: string;
  try { text = readFileSync(join(dir, FILE), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw e; }
  try { return JSON.parse(text) as State; } catch { throw opError('config_error', `${join(dir, FILE)} can't be read, so it isn't known whether chats may be saved. Nothing was saved.`, 'Correct it, or delete it to begin with the usual settings.'); }
}
export const keepArchiveState = (dir: string, change: Partial<State>) => atomicWriteFileSync(join(dir, FILE), `${JSON.stringify({ ...archiveState(dir), ...change }, null, 2)}\n`, { mode: 0o600 });

/** Whether the timer saves chats: once somebody turned that on, or ran it by hand and didn't turn it off. */
export const savesByItself = ({ off, timezone }: State) => off === false || (off === undefined && timezone !== undefined);

/** The brain, as the archive uses it. */
function pages(config: GBrainConfig, source: string) {
  const run = (name: string, params: Record<string, unknown>) => runRustNextCommand(config, { local: true }, { program: 'gbrain', source }, name, { ...params, source_id: source });
  return {
    async get(slug: string, deleted = false) {
      try { return await run('get_page', { slug, include_content: true, ...(deleted ? { include_deleted: true } : {}) }) as { slug: string; content: string; revision: string; deleted?: boolean }; } catch (e) {
        if (e instanceof OperationError && ['page_not_found', 'not_found', 'unknown_source'].includes(e.code)) return null;
        throw e;
      }
    },
    put: (slug: string, content: string, expected_revision?: string) => run('put_page', { slug, content, reason: 'Chats of the day', ...(expected_revision ? { expected_revision } : {}) }),
  };
}
type Pages = ReturnType<typeof pages>;
type Saved = NonNullable<Awaited<ReturnType<Pages['get']>>>;

interface Archived { conversation_key_hash?: string; messages: number; first_ts: string | null; last_ts: string | null; parts?: number; body_sha256?: string }
const split = (page: Saved) => {
  const { data, content } = parseDataFrontmatter(page.content);
  return { frontmatter: data, body: content.trim(), archived: data.transcript_archive as Archived | undefined };
};
const TURN = String.raw`\*\*[^*\n]+\*\* \(\d{4}-\d{2}-\d{2} [^)\n]*\): `;
const turns = (body: string): string[] => body.split(new RegExp(`^(?=${TURN})`, 'm')).map(t => t.trim()).filter(t => new RegExp(`^${TURN}`).test(`${t} `));
/** Whether a turn says what the saved one said, to the letter. It may have grown, hide something of which nothing was hidden before, and show a link or word that an earlier version took for a secret. */
const covers = (turn: string, raw: string | undefined, saved: string, words: RedactedSession['besideLabel']) => turn.startsWith(saved) || startsAsBefore(turn, saved, words) || !saved.includes('<REDACTED:') && raw?.startsWith(saved) === true;
/** Whether every turn of the saved page is in the new one, in order. `raw`: the new one's turns with nothing hidden. */
function holds(whole: string, raw: Map<string, string>, saved: string, words: RedactedSession['besideLabel']): boolean {
  const all = turns(whole);
  let at = 0;
  return turns(saved).every(t => { while (at < all.length && !covers(all[at]!, raw.get(all[at]!), t, words)) at++; return at++ < all.length; });
}
const isPrivate = (page: ReturnType<typeof split>) => String(page.frontmatter.visibility).trim().toLowerCase() === 'private';
/** What the archive says of a page is its own. Everything else stays as whoever changed it left it. */
function withOurs(old: Record<string, unknown>, ours: RenderedPart, body: string, more: object): string {
  const { transcript_import, transcript_archive, speaker_owner } = ours.frontmatter as Record<string, object>;
  return renderPartContent({ ...ours.frontmatter, ...old, transcript_import, transcript_archive: { ...transcript_archive, ...more }, ...(speaker_owner ? { speaker_owner } : {}) }, body);
}

/** One chat's day. A page nobody has changed is written whole; to one that somebody changed, or of which the chat has lost turns, the newer turns are added. */
async function saveDay(brain: Pages, input: ArchiveDayInput, before: ReadonlySet<string>, session: ParsedSession, dry: boolean): Promise<Omit<Day, 'harness' | 'day'>> {
  const day = renderArchiveDay(input);
  const { messages } = day;
  // OpenClaw's Gateway may name a chat otherwise than its file does. It stays the one page: the end of the name is the chat's own.
  const slug = before.has(day.baseSlug) ? day.baseSlug : [...before].find(s => s.startsWith(`conversations/${input.harness}/`) && s.endsWith(day.baseSlug.slice(-9))) ?? day.baseSlug;
  const redactions = Object.values((day.parts[0]!.frontmatter.transcript_archive as { redactions: Record<string, number> }).redactions).reduce((a, b) => a + b, 0);
  const done = (status: Status, pages: number, n = messages) => ({ slug, status, messages: n, pages, ...(redactions ? { redactions } : {}) });
  const nameOf = (part: number) => (part === 1 ? slug : `${slug}-p${part}`);
  const there: Array<Saved & ReturnType<typeof split>> = [];
  for (let part = 1; ; part++) {
    const page = await brain.get(nameOf(part));
    if (!page) {
      if (part === 1 ? before.has(slug) || (await brain.get(slug, true))?.deleted : part <= (there[0]!.archived?.parts ?? 1)) return done('deleted', there.length);
      break;
    }
    there.push({ ...page, ...split(page) });
  }
  const write = async (part: RenderedPart, name: string, parts: number, known?: (typeof there)[number], body = part.body, whole = true) => {
    // One without its first page is from a run that was cut short.
    const cut = known ? null : await brain.get(name);
    const old = known ?? (cut && { ...cut, ...split(cut) });
    // A chat somebody marked as private stays so on the pages it grows onto.
    const content = withOurs({ ...old?.frontmatter, ...(!known && there.some(isPrivate) ? { visibility: 'private' } : {}) }, part, body, { ...(parts > 1 ? { parts } : {}), ...(whole ? { body_sha256: mark(body) } : {}) });
    if (old?.content.trim() === content.trim()) return false;
    if (!dry) await brain.put(old?.slug ?? name, content, old?.revision);
    return true;
  };
  const [shown, plain] = [day.parts, there.length ? renderArchiveDay({ ...input, redacted: { ...input.redacted, session }, slice: { ...input.slice, messages: input.slice.indexes.map(i => session.messages[i]!) } }).parts : []].map(parts => parts.flatMap(p => turns(p.body)));
  const raw = new Map(shown!.length === plain!.length ? shown!.map((t, i) => [t, plain![i]!]) : []);
  const isOurs = there.every((p, i) => p.archived?.body_sha256 === mark(p.body) && day.parts[i] && holds(day.parts[i].body, raw, p.body, input.redacted.besideLabel));
  if (isOurs) {
    let wrote = false;
    // The last one first: the first says how many there are.
    for (const [i, part] of [...day.parts.entries()].reverse()) wrote = await write(part, nameOf(part.part), day.parts.length, there[i]) || wrote;
    return done(wrote ? dry ? 'planned' : 'saved' : 'unchanged', day.parts.length);
  }
  const until = there.map(p => p.archived?.last_ts ?? '').sort().at(-1)!;
  const counted = Math.max(...there.map(p => p.archived?.messages ?? 0));
  const newer = input.slice.indexes.filter((_, i) => until && input.slice.messages[i]!.timestamp > until);
  if (newer.length === 0) return done('unchanged', there.length, counted);
  const rest = renderArchiveDay({ ...input, slice: { day: input.day, indexes: newer, messages: newer.map(i => input.redacted.session.messages[i]!) } });
  const last = there.at(-1)!;
  const more = { messages: counted + newer.length, first_ts: last.archived?.first_ts ?? null };
  if (dry) return done('planned', there.length, more.messages);
  if (rest.parts.length === 1 && Buffer.byteLength(last.body) + Buffer.byteLength(rest.parts[0]!.body) <= input.partTargetBytes) {
    await brain.put(last.slug, withOurs(last.frontmatter, rest.parts[0]!, `${last.body}\n\n${rest.parts[0]!.body}`, { ...more, ...(there.length > 1 ? { parts: there.length } : {}) }), last.revision);
    return done('saved', there.length, more.messages);
  }
  const parts = there.length + rest.parts.length;
  for (const [i, part] of [...rest.parts.entries()].reverse()) {
    const number = there.length + i + 1;
    const title = `${String(there[0]!.frontmatter.title ?? part.frontmatter.title).replace(/ \(part \d+\)$/, '')} (part ${number})`;
    await write({ ...part, frontmatter: { ...part.frontmatter, title, id: String(part.frontmatter.id).replace(/-p\d+$/, `-p${number}`) } }, nameOf(number), parts, undefined, part.body, false);
  }
  const first = there[0]!;
  await brain.put(first.slug, renderPartContent({ ...first.frontmatter, transcript_archive: { ...first.archived, parts } }, first.body), first.revision);
  return done('saved', parts, more.messages);
}

interface ChatDay { day: string; turns: SavedTurn[] }
/** What the pages of a chat say, the earliest day first. `slugs`: each day's first page, and how many it has at least. `missing`: one of them is purged. `chat`: its messages, which tell its words from what somebody wrote below them. */
async function chatDays(brain: Pages, slugs: ReadonlyMap<string, number>, hash: string, { session: { messages: now }, besideLabel }: RedactedSession): Promise<{ days: ChatDay[]; missing: boolean }> {
  const [days, said]: [ChatDay[], SavedTurn[]] = [[], now.map(m => turnOf(m, m.text))];
  let missing = false;
  for (const [first, least] of [...slugs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const parts: SavedTurn[][] = [];
    let of = least;
    for (let part = 1; ; part++) {
      const page = await brain.get(part === 1 ? first : `${first}-p${part}`, true);
      if (!page && part > of) break;
      if (!page) { missing = true; continue; }
      const { archived, body } = split(page);
      if (archived?.conversation_key_hash !== hash) break;
      of = Math.max(of, archived.parts ?? 1);
      const { compiled_truth, timeline } = parseMarkdown(page.content);
      parts.push(withoutAddedText({ edited: archived.body_sha256 !== mark(body), turns: textsOf(compiled_truth.split('\n'), timeline.split('\n')).turns }, said, {}, [], besideLabel));
    }
    days.push({ day: first.split('/')[2]!, turns: joinParts(parts) });
  }
  return { days, missing };
}

const LINE = /^- \[\[([^\]\n]+)\]\] \(([\w-]+), (\d+) messages?\)$/gm;
const listOf = (page: Saved | null): DayIndexEntry[] => [...(page?.content ?? '').matchAll(LINE)].map(([, slug, harness, messages]) => ({ slug: slug!, harness: harness!, messages: Number(messages) }));

/** The names of the pages that were ever made here, so one that's purged, or taken off its day's list, isn't made again. */
export function names(dir: string) {
  const file = join(dir, NAMES);
  const all = new Set(existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  return { all, add(source: string, slug: string) { const name = `${source} ${slug}`; if (!all.has(name)) { appendFileSync(file, `${name}\n`, { mode: 0o600 }); all.add(name); } } };
}

/** The list of a day's chats, which keeps the ones that were deleted since: that's how it's known that they aren't to be made again. */
async function saveList(brain: Pages, day: string, timezone: string, now: DayIndexEntry[], was: boolean) {
  const name = `conversations/days/${day}`;
  const page = await brain.get(name);
  if (!page && (was || (await brain.get(name, true))?.deleted)) return;
  const all = new Map([...listOf(page), ...now].map(e => [e.slug, e]));
  const list = renderDayIndex(day, timezone, [...all.values()]);
  if (!page) { await brain.put(name, list.content); return; }
  const { frontmatter, body } = split(page);
  // What somebody has written beside the list stays below it.
  const [heading, ...lines] = list.body.split('\n');
  const own = body.replace(LINE, '').replace(heading!, '').replace(/\n{3,}/g, '\n\n').trim();
  const content = renderPartContent({ ...frontmatter, transcript_archive_index: list.frontmatter.transcript_archive_index }, [heading, ...lines, ...(own ? ['', own] : [])].join('\n'));
  if (content.trim() !== page.content.trim()) await brain.put(page.slug, content, page.revision);
}

export interface ArchiveRun { from?: string; to?: string; dry?: boolean; includeGuardian?: boolean; maxBytes?: number; readers?: ArchiveReader[]; now?: Date }

export async function runRustNextArchive(config: GBrainConfig, how: ArchiveRun) {
  const engine = rustNextConfig(config);
  const { dir } = engine;
  const [state, now, dry] = [archiveState(dir), how.now ?? new Date(), how.dry === true];
  if (state.off) throw opError('invalid_params', 'The chat archive is off, so nothing was read or saved.', '`gbrain transcripts archive on` turns it on.');
  const [source, timezone] = [state.source ?? DEFAULT_ARCHIVE_SOURCE, assertTimeZone(state.timezone ?? process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone)];
  const today = localDay(now.toISOString(), timezone);
  const usual = addDays(today, -DEFAULT_RUN_WINDOW_DAYS);
  const from = how.from ?? (state.reached && state.reached < usual ? state.reached : usual);
  const to = how.to ?? today;
  type Known = { id: string; path?: string; open: boolean; owner_only: boolean; archived: boolean };
  const all = (await ask(engine, { op: 'sources' })).sources as Known[];
  const place = all.find(s => s.id === source);
  if (!dry) {
    if (!place) await newSource(engine, source);
    if (!state.timezone) keepArchiveState(dir, { timezone });
  }
  const closed = place && !place.owner_only ? all.filter(s => !s.open || s.archived) : [];
  // As the disk resolves the paths, and as written when a link is gone since: closed by either is closed.
  const isClosed = (cwd: string) => [canonicalizePathWithAncestors, (path: string) => resolve(path)].some(as => {
    const inside = all.flatMap(s => s.path && isWithinRoot(as(cwd), as(s.path)) ? [{ s, length: as(s.path).length }] : []);
    const innermost = Math.max(...inside.map(i => i.length));
    return inside.some(i => i.length === innermost && closed.includes(i.s));
  });

  const [days, info, readers]: [Day[], string[], Record<string, Reader>] = [[], [], {}];
  const dayOf = (ts: string) => localDay(ts, timezone);
  const minMtimeMs = Date.parse(`${from}T00:00:00.000Z`) - 2 * 86_400_000;
  const snapshotPool = createHermesSnapshotPool();
  const brain = pages(config, source);
  const lists = new Map<string, DayIndexEntry[]>();
  const known = new Map<string, Set<string>>();
  const made = names(dir);
  let [guarded, undated] = [0, 0];
  if (!dry) await chatRecordsOfMovedBrain(config, dir);
  const records = chatRecords(dir);
  const slugs = new Map<string, string[]>();
  /** The first page of each day that the chat has or had, and the number of the last one. */
  const pagesOf = async (harness: string, hash: string) => {
    const folder = `conversations/${harness}/`;
    if (!slugs.has(harness)) {
      const { rows } = (await ask(engine, { op: 'links', caller: { local: true }, ask: { pages: { fields: {}, prefixes: [folder], limit: Number.MAX_SAFE_INTEGER, offset: 0 } } })).told as { rows: Array<{ slug: string; source_id: string }> };
      slugs.set(harness, rows.filter(r => r.source_id === source).map(r => r.slug));
    }
    const firsts = new Map<string, number>();
    for (const slug of [...slugs.get(harness)!, ...[...made.all].flatMap(n => (n.startsWith(`${source} ${folder}`) ? [n.slice(source.length + 1)] : []))]) {
      const [, first, of, part] = /^(\d{4}-\d{2}-\d{2}\/[^/]+-([0-9a-f]{8}))(?:-p(\d+))?$/.exec(slug.slice(folder.length)) ?? [];
      if (first && of === hash.slice(0, 8)) firsts.set(folder + first, Math.max(firsts.get(folder + first) ?? 1, Number(part ?? 1)));
    }
    return firsts;
  };
  try {
    const found: ArchiveScanEntry[] = [];
    for (const reader of how.readers ?? await defaultArchiveReaders()) {
      if (reader.unavailable) { info.push(reader.unavailable); continue; }
      const unread: UnreadSessions = { skipped: 0, cut: 0 };
      const said: Reader = readers[reader.name] = { harness: reader.harness, conversations: 0 };
      try {
        for await (const entry of scanReader(reader, { ...(how.from ? {} : { sinceMs: minMtimeMs }), minMtimeMs, dayOf, snapshotPool, onUnread: kind => { unread[kind]++; }, ...(how.maxBytes ? { maxBytes: how.maxBytes } : {}), ...(how.includeGuardian ? { includeGuardian: true } : {}) })) {
          found.push(entry);
          said.conversations++;
          if (entry.newest && entry.newest > (said.newest ?? '')) said.newest = entry.newest;
        }
      } catch (e) { said.error = oneLine(e); }
      const note = unreadMessage(reader.harness, unread);
      if (note) said.unread = note;
    }
    const patterns = loadImportRedactionPatterns();
    const wanted = (day: string) => day >= from && day <= to;
    const chats = withSessionFiles(found).filter(e => e.days.some(wanted)).sort((a, b) => (b.newest ?? '').localeCompare(a.newest ?? ''));
    for (const entry of chats) {
      const fail = (day: string, e: unknown) => days.push({ harness: entry.harness, day, slug: '', status: 'failed', messages: 0, pages: 0, why: oneLine(e) });
      const lastDay = entry.days.filter(wanted).sort().at(-1)!;
      let chat: ArchiveConversation | null;
      try { chat = await entry.load(); } catch (e) { fail(lastDay, e); continue; }
      if (!chat) { fail(lastDay, 'the chat could not be read again'); continue; }
      const { session } = chat;
      const { cwd } = session.meta;
      if (closed.length && cwd && isClosed(cwd)) { guarded++; continue; }
      // Its turns couldn't be told apart once the file has lost some.
      if (!fileHasTimes(session)) { undated++; continue; }
      const { harness, conversationKey } = chat, hash = transcriptFullId(conversationKey);
      const redact = (one: ParsedSession) => redactSession(one, { patterns });
      let there: ReturnType<typeof chatDays> | undefined;
      const saved = () => there ??= pagesOf(harness, hash).then(slugs => chatDays(brain, slugs, hash, redact(session)));
      // A chat whose file begins later than it did has lost its start, also when no page has it.
      const startGone = !!session.meta.startedAt && dayOf(session.meta.startedAt) < dayOf(session.messages.find(m => m.timestamp)?.timestamp ?? session.meta.startedAt);
      let secrets: KnownRedaction;
      let open: ChatDay[] = [];
      try {
        secrets = await redactAgain(records, { lane: 'archive', sourceId: source, harness, id: hash }, session, redact, {
          write: !dry, pages: async () => (await saved()).days.map(d => d.turns),
          whole: async now => { const { days, missing } = await saved(); return !missing && !(startGone && days.length) && goneFrom(days.flatMap(d => d.turns), now.session.messages, true).gone.every(gone => !gone); },
        });
        // A page hides something that no record knows, from before there was one: which address it was can't be told, so each that no page shows is hidden.
        if (!secrets.complete && session.messages.some(m => shownBefore(m.text) !== m.text)) open = (await saved()).days.filter(d => openMarks(d.turns, secrets.explains));
      } catch (e) { fail(lastDay, `its passwords and keys could not be taken out: ${oneLine(e)}`); continue; }
      const slices = sliceSessionByDay(secrets.redacted.session.messages, timezone).filter(s => wanted(s.day)).reverse();
      for (const { day, indexes } of slices) {
        try {
          const redacted = open.length ? asBefore(secrets.redacted, [...(await saved()).days.filter(d => d.day === day), ...open].flatMap(d => d.turns)) : secrets.redacted;
          const slice = { day, indexes, messages: indexes.map(i => redacted.session.messages[i]!) };
          if (!known.has(day)) known.set(day, new Set(listOf(await brain.get(`conversations/days/${day}`) ?? await brain.get(`conversations/days/${day}`, true)).map(e => e.slug).concat([...made.all].flatMap(n => n.startsWith(`${source} `) && n.includes(day, source.length) ? [n.slice(source.length + 1)] : []))));
          const input: ArchiveDayInput = {
            harness: chat.harness, conversationKey: chat.conversationKey, ...(chat.scopeKey ? { scopeKey: chat.scopeKey } : {}), channel: chat.channel, day, timezone, redacted, slice,
            complete: day < today, partTargetBytes: PART_TARGET_BYTES, owner: { member: null }, ...(patterns.length ? { redactionPatterns: patterns } : {}),
          };
          const done = await saveDay(brain, input, known.get(day)!, session, dry);
          days.push({ harness: chat.harness, day, ...done });
          if (!dry && (done.status === 'saved' || done.status === 'unchanged')) made.add(source, done.slug);
          if (done.status === 'saved' || done.status === 'unchanged') lists.set(day, [...lists.get(day) ?? [], { slug: done.slug, harness: chat.harness, messages: done.messages }]);
        } catch (e) { fail(day, e); }
      }
    }
  } finally { snapshotPool.close(); }
  if (!dry) for (const [day, entries] of lists) {
    const name = `conversations/days/${day}`;
    try { await saveList(brain, day, timezone, entries, made.all.has(`${source} ${name}`)); made.add(source, name); } catch (e) { days.push({ harness: 'list', day, slug: name, status: 'failed', messages: 0, pages: 0, why: oneLine(e) }); }
  }
  if (guarded) info.push(`${guarded} chats took place in the folder of a source that not everybody reads, and not only you read ${source}, so they weren't saved.`);
  if (undated) info.push(`${undated} chats don't say when each turn was, as Grok's don't, so they weren't saved.`);
  const count = (status: Status) => days.filter(d => d.status === status).length;
  const failed = count('failed') + Object.values(readers).filter(r => r.error).length;
  if (!dry) {
    keepArchiveState(dir, { last: { at: now.toISOString(), from, to, saved: count('saved'), failed, readers }, ...(failed || how.from ? {} : { reached: today }) });
    if (count('saved')) embedLater(config);
  }
  return { dry_run: dry, source_id: source, timezone, from, to, saved: count('saved'), unchanged: count('unchanged'), planned: count('planned'), deleted: count('deleted'), failed, days, readers, info };
}

function status(dir: string) {
  const state = archiveState(dir);
  return { enabled: savesByItself(state), source_id: state.source ?? DEFAULT_ARCHIVE_SOURCE, timezone: state.timezone ?? null, last: state.last ?? null };
}

export async function runRustNextTranscripts(config: GBrainConfig, args: string[]): Promise<void> {
  const [what, sub, ...rest] = args;
  if (what !== 'archive') {
    if (!what || what === '--help' || what === '-h' || what === 'help') { process.stdout.write(HELP); if (!what) setCliExitVerdict(2); return; }
    throw rustNextRefusal(`\`gbrain transcripts ${what}\``);
  }
  if (!sub || sub === 'help' || args.some(a => a === '--help' || a === '-h')) { process.stdout.write(HELP); if (!sub) setCliExitVerdict(2); return; }
  onlyTheHost('`gbrain transcripts archive`');
  const { dir } = rustNextConfig(config);
  if (sub === 'on' || sub === 'off') {
    const { flags, json } = read(`gbrain transcripts archive ${sub}`, rest, sub === 'on' ? ['--source'] : [], ['--json'], 0);
    const source = flags.get('--source');
    if (source) validId(source);
    refuseIfLeft(dir);
    keepArchiveState(dir, { off: sub === 'off', ...(source ? { source } : {}) });
    if (json) await writeJsonDocument(JSON.stringify(status(dir)));
    else say(sub === 'on' ? `Chats are saved in ${status(dir).source_id}. \`gbrain transcripts archive run\` saves those of the last days now, and \`backfill --from <day>\` older ones.` : 'No more chats are saved. The pages that are there stay.');
    return;
  }
  if (sub === 'status') {
    const { json } = read('gbrain transcripts archive status', rest, [], ['--json'], 0);
    const is = status(dir);
    if (json) { await writeJsonDocument(JSON.stringify(is, null, 2)); return; }
    say(`Chat archive: ${is.enabled ? 'on' : 'off'}, in the source ${is.source_id}${is.timezone ? `, days as in ${is.timezone}` : ''}.`);
    say(is.last ? `Last run ${is.last.at}: ${is.last.from} to ${is.last.to}, ${is.last.saved} saved, ${is.last.failed} failed.` : 'It hasn\'t run yet.');
    for (const [name, r] of Object.entries(is.last?.readers ?? {})) {
      say(`  ${name}: ${r.conversations} chats${r.newest ? `, the newest of ${r.newest}` : ''}${r.error ? `; couldn't be read: ${r.error}` : ''}`);
      if (r.unread) say(`    ${r.unread}`);
    }
    return;
  }
  if (sub !== 'run' && sub !== 'backfill') throw rustNextRefusal(`\`gbrain transcripts archive ${sub}\``);
  const { flags, json } = read(`gbrain transcripts archive ${sub}`, rest, ['--max-bytes', ...(sub === 'backfill' ? ['--from', '--to'] : [])], ['--dry-run', '--include-guardian', '--json'], 0);
  const [from, to] = [flags.get('--from'), flags.get('--to')];
  if (sub === 'backfill' && !from || [from, to].some(d => d !== undefined && !DAY.test(d))) throw usage('`gbrain transcripts archive backfill` needs the day to begin with. Nothing was read.', 'Such as --from 2026-01-01, and --to for the last day if it isn\'t today.');
  const cap = flags.has('--max-bytes') ? parseTranscriptMaxBytes(flags.get('--max-bytes'), '--max-bytes') : undefined;
  if (cap && !cap.ok) throw usage(cap.error, 'Say it like --max-bytes 1gb.');
  const done = await runRustNextArchive(config, { ...(from ? { from } : {}), ...(to ? { to } : {}), dry: flags.has('--dry-run'), includeGuardian: flags.has('--include-guardian'), ...(cap?.ok ? { maxBytes: cap.bytes } : {}) });
  if (done.failed) setCliExitVerdict(1);
  if (json) { await writeJsonDocument(JSON.stringify(done, null, 2)); return; }
  say(`Chats of ${done.from} to ${done.to} (${done.timezone}), in ${done.source_id}: ${done.dry_run ? `${done.planned} to save` : `${done.saved} saved`}, ${done.unchanged} unchanged${done.deleted ? `, ${done.deleted} deleted by you and left so` : ''}.`);
  for (const d of done.days.filter(d => d.redactions && (d.status === 'saved' || d.status === 'planned'))) say(`  ${d.slug}: ${d.redactions} passwords or keys left out`);
  for (const line of [...done.info, ...Object.values(done.readers).flatMap(r => r.unread ?? [])]) say(`  ${line}`);
  for (const [name, r] of Object.entries(done.readers)) if (r.error) say(`  ${name} couldn't be read: ${r.error}`);
  for (const d of done.days.filter(d => d.status === 'failed')) say(`  not saved: ${d.harness} ${d.day}: ${d.why}`);
}
