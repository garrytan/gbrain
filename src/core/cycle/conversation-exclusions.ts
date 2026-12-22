/**
 * gbrain#13603: the one place that decides which conversations stay away from
 * a chat model. Every step that sends conversation text asks it: synthesize,
 * `dream retriage`, and extract_atoms by schedule, by hand, on the batch route
 * and on an explicit retry, for transcript files and conversation pages alike.
 *
 * The built-in words (`DEFAULT_EXCLUDE_PATTERNS`) are always on; the owner's
 * `dream.synthesize.exclude_patterns` adds to them, and
 * `dream.synthesize.disabled_default_exclusions` names the ones to leave out.
 * A setting that cannot be read, parsed or compiled throws, so the caller
 * sends nothing instead of guessing.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError } from '../ops/contract.ts';
import { BARE_WORD_PATTERN, compileExcludePatterns, DEFAULT_EXCLUDE_PATTERNS } from './transcript-discovery.ts';

export const EXCLUDE_PATTERNS_KEY = 'dream.synthesize.exclude_patterns';
export const DISABLED_DEFAULT_EXCLUSIONS_KEY = 'dream.synthesize.disabled_default_exclusions';

const LIST_EXAMPLE = `gbrain config set ${EXCLUDE_PATTERNS_KEY} '["first-word","second-word"]'`;

const unreadable = (key: string, what: string, hint: string) =>
  opError('config_error', `${key} ${what}, so no conversation text was sent to a model.`, hint);

/** A setting that decides whether text is sent: a failed read throws `config_error` instead of reading as unset. */
export async function readSendSetting(engine: Pick<BrainEngine, 'getConfig'>, key: string): Promise<string> {
  try {
    return (await engine.getConfig(key))?.trim() ?? '';
  } catch (err) {
    rethrowCapabilityRefusal(err);
    throw unreadable(key, `could not be read (${err instanceof Error ? err.message : String(err)})`,
      'Check the database with `gbrain doctor --json`, then run the step again.');
  }
}

/** A JSON list of strings, or plain words separated by commas; null for anything else. */
function parseList(text: string): string[] | null {
  if (!text) return [];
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
  const broken = own.filter(p => { try { new RegExp(p); return false; } catch { return true; } });
  if (broken.length > 0) {
    throw unreadable(EXCLUDE_PATTERNS_KEY, `has ${broken.length} pattern(s) that are not valid regular expressions`,
      `Correct them and set the whole list again: ${LIST_EXAMPLE}`);
  }
  const off = parseList(await readSendSetting(engine, DISABLED_DEFAULT_EXCLUSIONS_KEY));
  const unknown = off?.filter(p => !DEFAULT_EXCLUDE_PATTERNS.includes(p)) ?? [];
  if (off === null || unknown.length > 0) {
    process.stderr.write(`[dream] ${DISABLED_DEFAULT_EXCLUSIONS_KEY} ${off === null ? 'is not a JSON list' : `has ${unknown.length} entry(s) that are not built-in exclusions`}; ` +
      `the built-in exclusions are ${DEFAULT_EXCLUDE_PATTERNS.join(', ')}, and those it does not name stay on\n`);
  }
  return [...new Set([...DEFAULT_EXCLUDE_PATTERNS.filter(p => !off?.includes(p)), ...own])];
}

export function isExcludedConversation(text: string, patterns: string[]): boolean {
  return compileExcludePatterns(patterns).some(re => re.test(text));
}

const BODY_BATCH = 100;
const REMEMBERED_PAGES = 50_000;
/** Page id + content hash + patterns -> excluded, so a drain or the autopilot reads each waiting body once. */
const remembered = new WeakMap<BrainEngine, Map<string, boolean>>();

/**
 * The conversation pages among `pages p WHERE <where>` that an exclusion keeps
 * out, so discovery does not spend its window on them and the backlog count
 * does not wait for them. Bodies are read in batches, and only those that
 * contain one of the words when every pattern is a plain word.
 */
export async function excludedConversationPageIds(engine: BrainEngine, where: string, params: unknown[],
  patterns: string[], opts: { signal?: AbortSignal } = {}): Promise<number[]> {
  if (patterns.length === 0) return [];
  const pages = await engine.executeRaw<{ id: number; content_hash: string }>(
    `SELECT p.id, p.content_hash FROM pages p WHERE ${where} AND p.type = 'conversation'`, params, opts);
  let cache = remembered.get(engine);
  if (!cache || cache.size > REMEMBERED_PAGES) remembered.set(engine, cache = new Map());
  const rules = JSON.stringify(patterns);
  const keyOf = (page: { id: number; content_hash: string }) => `${page.id}:${page.content_hash}:${rules}`;
  const unseen = pages.filter(page => !cache.has(keyOf(page)));
  const words = patterns.every(p => BARE_WORD_PATTERN.test(p)) ? patterns.map(p => `%${p.toLowerCase().replace(/_/g, '\\_')}%`) : null;
  const excludes = compileExcludePatterns(patterns);
  for (let start = 0; start < unseen.length; start += BODY_BATCH) {
    opts.signal?.throwIfAborted();
    const batch = unseen.slice(start, start + BODY_BATCH);
    const bodies = await engine.executeRaw<{ id: number; content_hash: string; body: string }>(
      `SELECT p.id, p.content_hash, p.compiled_truth AS body FROM pages p WHERE p.id = ANY($1::int[])${words ? ' AND lower(p.compiled_truth) LIKE ANY($2::text[])' : ''}`,
      words ? [batch.map(page => page.id), words] : [batch.map(page => page.id)], opts);
    for (const page of batch) cache.set(keyOf(page), false);
    for (const row of bodies) cache.set(keyOf(row), excludes.some(re => re.test(row.body)));
  }
  return pages.filter(page => cache.get(keyOf(page))).map(page => Number(page.id));
}
