/**
 * gbrain#13603: the one place that decides which conversations stay away from
 * a chat model. Every step that sends conversation text asks it: synthesize,
 * `dream retriage`, and extract_atoms by schedule, by hand, on the batch route
 * and on an explicit retry, for transcript files and conversation pages alike,
 * and what a synthesis prompt or its tools quote from other conversation pages.
 *
 * The built-in words (`DEFAULT_EXCLUDE_PATTERNS`) are always on; the owner's
 * `dream.synthesize.exclude_patterns` adds to them, and
 * `dream.synthesize.disabled_default_exclusions` names the ones to leave out.
 * A setting that cannot be read, parsed or compiled throws, so the caller
 * sends nothing instead of guessing.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { withAISendCheck } from '../ai/invocation-guard.ts';
import { ALLOWED_TYPES, pageTypesForAllowed } from '../facts/conversation-types.ts';
import { UnrecoverableError } from '../minions/errors.ts';
import type { SubagentHandlerData } from '../minions/types.ts';
import { opError } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { Page } from '../types.ts';
import { BARE_WORD_PATTERN, compileLabeledExcludePatterns, DEFAULT_EXCLUDE_PATTERNS, matchingExcludeLabels } from './transcript-discovery.ts';

export const EXCLUDE_PATTERNS_KEY = 'dream.synthesize.exclude_patterns';
export const DISABLED_DEFAULT_EXCLUSIONS_KEY = 'dream.synthesize.disabled_default_exclusions';

const LIST_EXAMPLE = `gbrain config set ${EXCLUDE_PATTERNS_KEY} '["first-word","second-word"]'`;

const unreadable = (key: string, what: string, hint: string) =>
  opError('config_error', `${key} ${what}, so no conversation text was sent to a model.`, hint);

/** A setting that decides whether text is sent: a failed read throws `config_error` instead of reading as unset. */
export async function readSendSetting(engine: Pick<BrainEngine, 'getConfig'>, key: string): Promise<string> {
  try {
    return (await engine.getConfig(key)) ?? '';
  } catch (err) {
    rethrowCapabilityRefusal(err);
    throw unreadable(key, `could not be read (${err instanceof Error ? err.message : String(err)})`,
      'Check the database with `gbrain doctor --json`, then run the step again.');
  }
}

/** A JSON list of strings, or plain words separated by commas; null for anything else. */
function parseList(text: string): string[] | null {
  if (!text.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const words = text.split(',').map(word => word.trim()).filter(Boolean);
    return words.length > 0 && words.every(word => BARE_WORD_PATTERN.test(word)) ? words : null;
  }
  return Array.isArray(parsed) && parsed.every(p => typeof p === 'string') ? parsed.filter(Boolean) : null;
}

/** The patterns that keep a conversation away from a model. Throws `config_error` when they cannot be read. */
export async function loadConversationExclusions(engine: Pick<BrainEngine, 'getConfig'>): Promise<string[]> {
  const own = parseList(await readSendSetting(engine, EXCLUDE_PATTERNS_KEY));
  if (own === null) throw unreadable(EXCLUDE_PATTERNS_KEY, 'is not a list of patterns', `Write it as a JSON list: ${LIST_EXAMPLE}`);
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the owner's own local setting, compiled only to see whether it is a valid pattern
  const broken = own.filter(p => { try { new RegExp(p); return false; } catch { return true; } });
  if (broken.length > 0) {
    throw unreadable(EXCLUDE_PATTERNS_KEY, `has ${broken.length} pattern(s) that are not valid regular expressions`,
      `Correct them and set the whole list again: ${LIST_EXAMPLE}`);
  }
  const off = parseList(await readSendSetting(engine, DISABLED_DEFAULT_EXCLUSIONS_KEY));
  if (off === null || off.some(p => !DEFAULT_EXCLUDE_PATTERNS.includes(p))) {
    throw unreadable(DISABLED_DEFAULT_EXCLUSIONS_KEY, `is not a list of built-in exclusions (${DEFAULT_EXCLUDE_PATTERNS.join(', ')})`,
      `Name only those, for example: gbrain config set ${DISABLED_DEFAULT_EXCLUSIONS_KEY} '["medical"]', or unset it to keep them all on.`);
  }
  return [...new Set([...DEFAULT_EXCLUDE_PATTERNS.filter(p => !off.includes(p)), ...own])];
}

/** Identifies a set of exclusions, so work queued under one can tell that they changed. */
export const exclusionRulesId = (patterns: string[]): string => createHash('sha256').update(JSON.stringify(patterns)).digest('hex').slice(0, 16);

/** Throws when the exclusions are no longer the ones `rules` was taken from (or cannot be read): text allowed then may not be now. */
export async function requireSameExclusions(engine: Pick<BrainEngine, 'getConfig'>, rules: string | undefined): Promise<void> {
  if (rules === undefined || rules === exclusionRulesId(await loadConversationExclusions(engine))) return;
  throw opError('config_error', 'The conversation exclusions changed during this run, so it stopped before sending anything more.', 'Run it again; it uses the exclusions as they are now.');
}

/** `texts` are tested one by one; `names` are the labels the model sees next to them: a file's path in its folder, a page's slug and title. */
export function isExcludedConversation(texts: string[], patterns: string[], names: Array<string | null | undefined> = []): boolean {
  return matchingExcludeLabels(texts, names, compileLabeledExcludePatterns(patterns)).length > 0;
}

/** The page types that hold what people said to each other, the ones conversation facts read. */
const CONVERSATION_TYPES: readonly string[] = pageTypesForAllowed(ALLOWED_TYPES);
/** Where the meeting-ingestion skill files a raw meeting transcript, as `type: source`. */
const MEETING_TRANSCRIPT_PREFIX = 'sources/meetings/';

/** Whether a page is a conversation: by its type, or as an imported or raw transcript of any type. A note never is, whatever words are in it. */
export function isConversationPage(page: { slug: string; type?: string | null; frontmatter?: Record<string, unknown> | null }): boolean {
  return CONVERSATION_TYPES.includes(page.type ?? '') || page.frontmatter?.transcript_import !== undefined || page.slug.startsWith(MEETING_TRANSCRIPT_PREFIX);
}

/** SQL twin of `isConversationPage` over `p`. */
const CONVERSATION_PAGE_SQL = `(p.type IN (${CONVERSATION_TYPES.map(t => `'${t}'`).join(', ')}) OR p.frontmatter ? 'transcript_import' OR p.slug LIKE '${MEETING_TRANSCRIPT_PREFIX}%')`;

type PageText = Pick<Page, 'slug' | 'type' | 'title' | 'compiled_truth' | 'timeline' | 'frontmatter' | 'body_storage'>;

/** Whether an exclusion keeps this page out, by its body, timeline, slug or title. A conversation stored in segments has no text to test here, so it counts as excluded. */
export function isExcludedPage(page: PageText, patterns: string[]): boolean {
  if (!isConversationPage(page)) return false;
  return isSegmentedPage(page) || isExcludedConversation([page.compiled_truth ?? '', page.timeline ?? ''], patterns, [page.slug, page.title]);
}

const BODY_BATCH = 100;
const REMEMBERED_PAGES = 50_000;
/** Page id + revision + patterns -> the patterns its text matches, or `unread`, so a drain or the autopilot reads each waiting body once. */
const remembered = new WeakMap<BrainEngine, Map<string, string[] | 'unread'>>();

/** A page an exclusion keeps out, and the patterns that match it (none when its text could not be read here). */
export interface ExcludedPage { id: number; slug: string; type: string; words: string[] }

/**
 * The conversation pages among `pages p WHERE <where>` that an exclusion keeps
 * out, by body, slug or title. Bodies are read in batches, and only those that
 * contain one of the words when every pattern is a plain word. A page whose
 * text cannot be read here (stored in segments) counts as excluded. `kept`
 * collects them over several calls.
 */
export async function excludedConversationPages(engine: BrainEngine, where: string, params: unknown[],
  patterns: string[], opts: { signal?: AbortSignal; kept?: Map<number, ExcludedPage> } = {}): Promise<ExcludedPage[]> {
  if (patterns.length === 0) return [];
  const pages = await engine.executeRaw<{ id: number; slug: string; type: string; title: string | null; revision: string }>(
    `SELECT p.id, p.slug, p.type, p.title, p.knowledge_revision::text AS revision FROM pages p WHERE ${where} AND ${CONVERSATION_PAGE_SQL}`, params, opts);
  let cache = remembered.get(engine);
  if (!cache || cache.size > REMEMBERED_PAGES) remembered.set(engine, cache = new Map());
  const rules = exclusionRulesId(patterns);
  const keyOf = (page: { id: number; revision: string }) => `${page.id}:${page.revision}:${rules}`;
  const unseen = pages.filter(page => !cache.has(keyOf(page)));
  const words = patterns.every(p => BARE_WORD_PATTERN.test(p)) ? patterns.map(p => `%${p.toLowerCase().replace(/_/g, '\\_')}%`) : null;
  const excludes = compileLabeledExcludePatterns(patterns);
  const column = (name: string) => (words ? `CASE WHEN lower(p.compiled_truth || E'\\n' || COALESCE(p.timeline, '')) LIKE ANY($2::text[]) THEN ${name} END` : name);
  for (let start = 0; start < unseen.length; start += BODY_BATCH) {
    opts.signal?.throwIfAborted();
    const batch = unseen.slice(start, start + BODY_BATCH);
    const bodies = await engine.executeRaw<{ id: number; revision: string; body: string | null; events: string | null; unread: boolean }>(
      `SELECT p.id, p.knowledge_revision::text AS revision, ${column('p.compiled_truth')} AS body, ${column('p.timeline')} AS events, p.compiled_truth IS NULL AS unread FROM pages p WHERE p.id = ANY($1::int[])`,
      words ? [batch.map(page => page.id), words] : [batch.map(page => page.id)], opts);
    for (const row of bodies) cache.set(keyOf(row), row.unread ? 'unread' : matchingExcludeLabels([row.body ?? '', row.events ?? ''], [], excludes));
  }
  // A page that changed between the two reads is not in the cache under what was asked: it counts as excluded until the next look.
  const excluded = pages.flatMap(page => {
    const text = cache.get(keyOf(page)) ?? 'unread';
    const words = [...new Set([...(text === 'unread' ? [] : text), ...matchingExcludeLabels([], [page.slug, page.title], excludes)])];
    return text === 'unread' || words.length > 0 ? [{ id: Number(page.id), slug: page.slug, type: page.type, words }] : [];
  });
  for (const page of excluded) opts.kept?.set(page.id, page);
  return excluded;
}

/**
 * The excluded conversation pages among `slugs`, deleted ones included. Pass `sourceId` only where nothing but that
 * source is read; a synthesis tool can read several, so its results are tested against the slug in any source.
 */
export async function excludedConversationSlugs(engine: BrainEngine, slugs: string[], sourceId?: string): Promise<Set<string>> {
  const patterns = await loadConversationExclusions(engine);
  if (slugs.length === 0) return new Set();
  return new Set((await excludedConversationPages(engine, `p.slug = ANY($1::text[])${sourceId ? ' AND p.source_id = $2' : ''}`, sourceId ? [slugs, sourceId] : [slugs], patterns)).map(page => page.slug));
}

/**
 * Slug -> the revisions of the conversation pages with it (all of them, or those among `slugs`). A slug whose value
 * differs between two reads changed, moved, or came or went in between, so text read then may not be the text tested.
 */
export async function conversationRevisions(engine: BrainEngine, slugs?: string[]): Promise<Map<string, string>> {
  const rows = await engine.executeRaw<{ slug: string; revisions: string }>(
    `SELECT p.slug, string_agg(p.id || ':' || p.knowledge_revision, ',' ORDER BY p.id) AS revisions FROM pages p
      WHERE ${CONVERSATION_PAGE_SQL}${slugs ? ' AND p.slug = ANY($1::text[])' : ''} GROUP BY p.slug`, slugs ? [slugs] : []);
  return new Map(rows.map(row => [row.slug, row.revisions]));
}

/** A dream synthesis child, by the fields only the synthesize phase sets. */
export const isSynthesisChild = (data: Partial<SubagentHandlerData>): boolean =>
  data.exclusion_rules !== undefined || data.oneshot_slug_suffix !== undefined || data.oneshot_task_prefixes !== undefined
  || data.dream_output !== undefined || data.corpus_source !== undefined;

/**
 * A synthesis child's check before any model call: its prompt was written when
 * it was queued, so it is refused when the exclusions changed since. A child
 * queued by an older build carries no rules and its prompt can't show what the
 * conversation was tested on, so it is refused too. The next dream run queues
 * the conversation again if it is still allowed.
 */
export async function refuseExcludedSynthesis(engine: BrainEngine, data: SubagentHandlerData): Promise<void> {
  if (!isSynthesisChild(data)) return;
  if (data.exclusion_rules === exclusionRulesId(await loadConversationExclusions(engine))) return;
  throw new UnrecoverableError('conversation_exclusions_changed: the conversation exclusions changed since this job was queued, or an older gbrain queued it, so nothing more is sent to a model. ' +
    'The next dream run queues the conversation again if it is still allowed.');
}

/** Runs a dream synthesis child with that check before every model call, not only at the start: its prompt and what its tools returned are sent again on each turn. */
export const withSynthesisExclusions = <T>(engine: BrainEngine, data: SubagentHandlerData, run: () => Promise<T>): Promise<T> =>
  isSynthesisChild(data) ? withAISendCheck(() => refuseExcludedSynthesis(engine, data), run) : run();
