/**
 * `dream.synthesize.exclude_patterns` (#13603): the conversations a person keeps away from the models that read them on
 * their own. Every background step that reads a transcript, a conversation page or a saved page asks here, and a list
 * that can't be read stops that step instead of counting as "nothing is left out".
 */
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { compileExcludePatterns } from './transcript-discovery.ts';

export const EXCLUDE_PATTERNS_KEY = 'dream.synthesize.exclude_patterns';

/** What a step reports when it left a text out, or could not read the list. */
export const EXCLUDED_BY_PATTERN = 'excluded_by_pattern';
export const EXCLUDE_PATTERNS_UNREADABLE = 'exclude_patterns_unreadable';

/** A match is at most this long across two blocks of a large page. */
const BLOCK_OVERLAP_CHARS = 4096;

export type TextExclusion = (text: string) => boolean;

export class ExcludePatternsUnreadableError extends Error {
  readonly code = EXCLUDE_PATTERNS_UNREADABLE;
  constructor(problem: string, cause?: unknown) {
    super(cause ? `${EXCLUDE_PATTERNS_KEY} ${problem}, so no conversation is read until it can be: ${(cause as Error).message}` : `${EXCLUDE_PATTERNS_KEY} ${problem}, so no conversation is read until it is set again. Write it as a list, for example: gbrain config set ${EXCLUDE_PATTERNS_KEY} '["acme-example"]'. To leave nothing out: gbrain config unset ${EXCLUDE_PATTERNS_KEY}`);
    this.name = 'ExcludePatternsUnreadableError';
  }
}

/** The list as it is written: a JSON array, a JSON string, or words with commas between them (a comma inside `{1,3}` belongs to its pattern). */
export function parseExcludePatterns(raw: string | null | undefined): { patterns: string[] } | { problem: string } {
  let text = (raw ?? '').trim();
  let patterns: string[] | null = null;
  if (/^[[{"]/.test(text)) {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return { problem: 'starts like JSON and is not valid JSON' }; }
    if (typeof value === 'string') text = value;
    else if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string')) patterns = value;
    else return { problem: 'is JSON and not a list of texts' };
  }
  patterns = (patterns ?? text.split(/,(?![^{}]*\})/)).map(pattern => pattern.trim()).filter(Boolean);
  const invalid = patterns.find(pattern => !validPattern(pattern));
  return invalid === undefined ? { patterns } : { problem: `holds a pattern that is not a valid regular expression (${invalid})` };
}

function validPattern(pattern: string): boolean {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the brain owner's own setting, compiled once to see whether it is valid
  try { new RegExp(pattern, 'i'); return true; } catch { return false; }
}

/** The configured patterns, `[]` when none are set; throws ExcludePatternsUnreadableError. */
export async function loadExcludePatterns(engine: Pick<BrainEngine, 'getConfig'>): Promise<string[]> {
  let raw: string | null;
  try { raw = await engine.getConfig(EXCLUDE_PATTERNS_KEY); } catch (error) { throw new ExcludePatternsUnreadableError('could not be read', error); }
  const parsed = parseExcludePatterns(raw);
  if ('problem' in parsed) throw new ExcludePatternsUnreadableError(parsed.problem);
  return parsed.patterns;
}

/** Tells whether a whole text is left out; null when no pattern is set. Throws like loadExcludePatterns. */
export async function loadTextExclusion(engine: Pick<BrainEngine, 'getConfig'>): Promise<TextExclusion | null> {
  return textExclusion(await loadExcludePatterns(engine));
}

function textExclusion(list: string[]): TextExclusion | null {
  const patterns = compileExcludePatterns(list);
  return patterns.length ? text => patterns.some(pattern => pattern.test(text)) : null;
}

/** As loadTextExclusion, for a caller that answers with a reason: the reason when the list can't be read. `patterns` is '' when none is set. */
export async function textExclusionOrReason(engine: Pick<BrainEngine, 'getConfig'>): Promise<{ excludes: TextExclusion; patterns: string } | { reason: string; message: string }> {
  try {
    const patterns = await loadExcludePatterns(engine);
    return { excludes: textExclusion(patterns) ?? (() => false), patterns: patterns.length ? JSON.stringify(patterns) : '' };
  } catch (error) {
    if (!(error instanceof ExcludePatternsUnreadableError)) throw error;
    return { reason: error.code, message: error.message };
  }
}

/** Why a text stays away from the models, or null when it may be read. */
export async function textExclusionReason(engine: Pick<BrainEngine, 'getConfig'>, text: string): Promise<string | null> {
  const exclusion = await textExclusionOrReason(engine);
  if ('reason' in exclusion) return exclusion.reason;
  return exclusion.excludes(text) ? EXCLUDED_BY_PATTERN : null;
}

/** As textExclusionReason, for a stored page (pageExcluded). */
export async function pageExclusionReason(engine: BrainEngine, page: Page): Promise<string | null> {
  const exclusion = await textExclusionOrReason(engine);
  if ('reason' in exclusion) return exclusion.reason;
  return await pageExcluded(engine, page, exclusion.excludes) ? EXCLUDED_BY_PATTERN : null;
}

/** Whether a stored page is left out, by its whole text: a page kept in segments is read block by block. */
export async function pageExcluded(engine: BrainEngine, page: Page, excludes: TextExclusion): Promise<boolean> {
  if (!isSegmentedPage(page)) return excludes(`${page.compiled_truth ?? ''}\n${page.timeline ?? ''}`);
  let before = '';
  for await (const { text } of bodyBlocks(engine, page)) {
    if (excludes(before + text)) return true;
    // The zero character keeps `^` at the start of the page, not of every block.
    before = `\0${(before + text).slice(-BLOCK_OVERLAP_CHARS)}`;
  }
  return false;
}
