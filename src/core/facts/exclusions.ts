/**
 * gbrain#13603: whether text may go to the facts model. Every fact extraction
 * names one of these checks, and it is asked right before each model call,
 * retries included: a run can take hours, and the exclusions or the page can
 * change meanwhile. The words and the page rule are the ones the dream steps
 * use (cycle/conversation-exclusions.ts).
 */
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ConversationBodyTooLargeError, readRawTranscriptSidecar } from '../conversation-parser/body.ts';
import { CORPUS_EXCLUDED_SUFFIX, CORPUS_SPOOL_SUBDIR, corpusFileSessionId, noteFactsSwitch } from '../context/corpus-segments.ts';
import { exclusionRulesId, isConversationPage, isExcludedConversation, loadConversationExclusions } from '../cycle/conversation-exclusions.ts';
import { BARE_WORD_PATTERN, transcriptNames } from '../cycle/transcript-discovery.ts';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { renamedSlugs } from '../engine-sql/rename-alias-rows.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import type { BodyRegion } from '../page-body/types.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import type { Page } from '../types.ts';

/** `excluded_conversation`: an exclusion keeps the text out. `exclusions_unreadable`: that could not be decided, so nothing is sent. */
export type FactsHold = 'excluded_conversation' | 'exclusions_unreadable';
export type FactsSendDecision = 'send' | FactsHold;
export type FactsSendCheck = () => Promise<FactsSendDecision>;

/** For text somebody hands over in the same call to have facts read from it: not an automatic step. */
export const REQUESTED_TEXT: FactsSendCheck = async () => 'send';

export const isFactsHold = (reason: string | undefined): reason is FactsHold => reason === 'excluded_conversation' || reason === 'exclusions_unreadable';

const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

async function decide(what: string, excluded: () => Promise<boolean>): Promise<FactsSendDecision> {
  try {
    return await excluded() ? 'excluded_conversation' : 'send';
  } catch (err) {
    rethrowCapabilityRefusal(err);
    process.stderr.write(`[facts] ${what}: no text was sent for facts, because the conversation exclusions could not be checked: ${errorText(err)}\n`);
    return 'exclusions_unreadable';
  }
}

/** Characters of one block tested again with the next, so a word or phrase cut between two blocks is still seen. */
const BLOCK_OVERLAP = 4096;
const REMEMBERED = 10_000;
/** Page id + revision + rules -> whether a page stored in segments is excluded: its body is read once, not before every call. */
const segmentedVerdicts = new WeakMap<BrainEngine, Map<string, boolean>>();

/** A plain word is found block by block. A pattern can span a whole body, so it is tested on each region whole; one too large for that counts as excluded. */
async function segmentedBodyExcluded(engine: BrainEngine, page: Page, patterns: string[]): Promise<boolean> {
  let known = segmentedVerdicts.get(engine);
  if (!known || known.size > REMEMBERED) segmentedVerdicts.set(engine, known = new Map());
  const key = page.knowledge_revision ? `${page.id}:${page.knowledge_revision}:${exclusionRulesId(patterns)}` : null;
  const before = key === null ? undefined : known.get(key);
  if (before !== undefined) return before;
  const spanning = patterns.filter(pattern => !BARE_WORD_PATTERN.test(pattern));
  let excluded = false;
  let tail = '';
  let whole = { region: null as BodyRegion | null, parts: [] as string[], size: 0 };
  const wholeExcluded = () => spanning.length > 0 && isExcludedConversation([whole.parts.join('')], spanning);
  for await (const { region, text } of bodyBlocks(engine, { id: Number(page.id), slug: page.slug, source_id: page.source_id })) {
    if (isExcludedConversation([text, tail + text], patterns)) { excluded = true; break; }
    tail = (tail + text).slice(-BLOCK_OVERLAP);
    if (spanning.length === 0 || region === null) continue;
    if (region !== whole.region) {
      if (wholeExcluded()) { excluded = true; break; }
      whole = { region, parts: [], size: 0 };
    }
    whole.parts.push(text);
    whole.size += text.length;
    if (whole.size > PAGE_MAX_BYTES) { excluded = true; break; }
  }
  excluded ||= wholeExcluded();
  if (key !== null) known.set(key, excluded);
  return excluded;
}

/** The pages a page's own lines say it was made from (`derived_from`, `source_slug`). */
export function recordedOrigins(frontmatter: Record<string, unknown> | null | undefined): string[] {
  return [frontmatter?.derived_from, frontmatter?.source_slug].flat().filter((slug): slug is string => typeof slug === 'string' && slug.trim() !== '').map(slug => slug.trim().replace(/\.md$/, ''));
}

/**
 * Whether one of these pages, or a page those were made from, is an excluded conversation. A deleted one still counts;
 * one that is gone can't be tested. A recorded slug can be an old one, and a newer page can have taken it since, so the
 * page it was renamed to is tested as well as the page at the slug itself.
 */
async function madeFromExcluded(engine: BrainEngine, sourceId: string, origins: string[], patterns: string[], seen: Set<string>): Promise<boolean> {
  for (const slug of origins) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    const origin = await engine.getPage(slug, { sourceId, includeDeleted: true });
    if (origin && await isPageExcludedFromFacts(engine, origin, patterns, seen)) return true;
    if (await madeFromExcluded(engine, sourceId, await renamedSlugs(engine, sourceId, slug), patterns, seen)) return true;
  }
  return false;
}

/**
 * Whether an exclusion keeps this stored page out of the facts model: a conversation by its whole text, its raw
 * transcript file, its slug or its title, and any page made from such a conversation.
 */
export async function isPageExcludedFromFacts(engine: BrainEngine, page: Page, patterns: string[], seen = new Set([page.slug])): Promise<boolean> {
  if (await madeFromExcluded(engine, page.source_id ?? 'default', recordedOrigins(page.frontmatter), patterns, seen)) return true;
  return isConversationPage(page) && conversationExcluded(engine, page, patterns);
}

async function conversationExcluded(engine: BrainEngine, page: Page, patterns: string[]): Promise<boolean> {
  if (isExcludedConversation(isSegmentedPage(page) ? [] : [page.compiled_truth ?? '', page.timeline ?? ''], patterns, [page.slug, page.title])) return true;
  if (isSegmentedPage(page) && await segmentedBodyExcluded(engine, page, patterns)) return true;
  try {
    const transcript = await readRawTranscriptSidecar(engine, page);
    return transcript !== null && isExcludedConversation([transcript], patterns);
  } catch (err) {
    if (err instanceof ConversationBodyTooLargeError) return true; // too large to test
    throw err;
  }
}

/** What an extraction holds of a page: the text it was given (`texts`), which may be older than the page or outlive it. */
export interface CapturedPage {
  slug: string; type?: string | null; title?: string | null; frontmatter?: Record<string, unknown> | null; texts: string[];
  /**
   * For a caller that holds only the body of a page: whether the stored page still is the one it was read from. A
   * conversation is sent only then, because a word in its title, timeline or transcript can't be tested without it.
   */
  unchanged?: (live: Page) => boolean;
  /** The revision that page had when it was read; without one, the revision at the first question counts for the later ones. */
  revision?: string;
}

/** The check for a page: what was captured and the page as it is now are both tested, a deleted one by its last state. */
export function pageSendCheck(engine: BrainEngine, sourceId: string, captured: CapturedPage): FactsSendCheck {
  let revision = captured.revision;
  return () => decide(captured.slug, async () => {
    const patterns = await loadConversationExclusions(engine);
    if (patterns.length === 0) return false;
    const live = await engine.getPage(captured.slug, { sourceId, includeDeleted: true });
    const conversation = isConversationPage(captured) || (live !== null && isConversationPage(live));
    if (conversation && isExcludedConversation(captured.texts, patterns, [captured.slug, captured.title])) return true;
    if (await madeFromExcluded(engine, sourceId, recordedOrigins(captured.frontmatter), patterns, new Set([captured.slug]))) return true;
    if (live !== null && await isPageExcludedFromFacts(engine, live, patterns)) return true;
    if (!conversation) return false;
    if (live !== null && !isConversationPage(live) && await conversationExcluded(engine, live, patterns)) return true; // its type was changed meanwhile
    if (!captured.unchanged) return false;
    revision ??= live?.knowledge_revision;
    if (live === null || live.deleted_at || live.knowledge_revision !== revision || !captured.unchanged(live)) throw new Error('the page was changed or deleted after it was read');
    return false;
  });
}

/** Called before the facts switch is changed: from then on no unread session file is deleted, until a sweep has seen facts on for the full retention again. */
export async function forgetFactsSeenOn(engine: BrainEngine): Promise<void> {
  const dir = await engine.getConfig('dream.synthesize.session_corpus_dir');
  noteFactsSwitch(dir || join((await import('../config.ts')).configDir(), 'transcripts', 'corpus'), false);
}

/** Every saved text file of the session `file` belongs to, in the spool folder and beside it. */
async function sessionFiles(file: string): Promise<string[]> {
  const dir = dirname(file);
  const root = basename(dir) === CORPUS_SPOOL_SUBDIR ? dirname(dir) : dir;
  const session = corpusFileSessionId(basename(file));
  const found = new Set([file]);
  for (const folder of [root, join(root, CORPUS_SPOOL_SUBDIR)]) {
    const names = await readdir(folder).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return []; throw err; });
    for (const name of names) if (name.endsWith('.txt') && corpusFileSessionId(name) === session) found.add(join(folder, name));
  }
  return [...found];
}

/**
 * The check for a saved session file: a session is one conversation, saved
 * turn by turn and segment by segment, so a word in any of its files keeps
 * all of them out. `read` is the text the caller took from the file, which a
 * resumed session may have replaced since.
 */
export function sessionSendCheck(engine: BrainEngine, file: string, read: string): FactsSendCheck {
  return () => decide(basename(file), async () => {
    const patterns = await loadConversationExclusions(engine);
    if (patterns.length === 0) return false;
    if (isExcludedConversation([read], patterns)) return true;
    for (const path of await sessionFiles(file)) {
      const text = await readFile(path, 'utf-8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT' && path !== file) return null; throw err; });
      if (text !== null && isExcludedConversation([text], patterns, transcriptNames(path, [dirname(path)]))) return true;
    }
    return false;
  });
}

/** One saved session file's way to the facts model: asked before the file is taken up (`hold`) and before each call (`maySend`). */
export interface SessionGate {
  maySend: FactsSendCheck;
  /** Why the last answer kept the file out; undefined while it may be sent. */
  readonly held: FactsHold | undefined;
  /** Asks, and leaves the `.excluded` file beside an excluded one, so the next sweep passes it by until the rules change. */
  hold(): Promise<FactsHold | undefined>;
}

export function sessionGate(engine: BrainEngine, file: string, read: string): SessionGate {
  const ask = sessionSendCheck(engine, file, read);
  let held: FactsHold | undefined;
  const maySend: FactsSendCheck = async () => {
    const decision = await ask();
    held = decision === 'send' ? undefined : decision;
    return decision;
  };
  return {
    maySend,
    get held() { return held; },
    async hold() {
      const rules = await exclusionRules(engine);
      if (await maySend() === 'send') await rm(file + CORPUS_EXCLUDED_SUFFIX, { force: true });
      else if (held === 'excluded_conversation' && rules !== null) await writeFile(file + CORPUS_EXCLUDED_SUFFIX, JSON.stringify({ excluded_at: new Date().toISOString(), rules }) + '\n', { mode: 0o600 });
      return held;
    },
  };
}

/** The id of the exclusions as they are now; null when they cannot be read. */
export async function exclusionRules(engine: BrainEngine): Promise<string | null> {
  try {
    return exclusionRulesId(await loadConversationExclusions(engine));
  } catch (err) { // silent-read-ok: null means unreadable, and every caller then sends nothing
    rethrowCapabilityRefusal(err);
    return null;
  }
}

/** Whether these rules already kept the session file out (its `.excluded` file says so). */
export async function heldUnderRules(file: string, rules: string | null): Promise<boolean> {
  if (rules === null) return false;
  try {
    return (JSON.parse(await readFile(file + CORPUS_EXCLUDED_SUFFIX, 'utf-8')) as { rules?: unknown }).rules === rules;
  } catch { // silent-read-ok: without a readable record the file is tested again
    return false;
  }
}
