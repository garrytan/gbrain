import type { BrainEngine } from '../engine.ts';
import { OperationError, type OperationContext } from '../ops/contract.ts';
import { screenUploadedSecrets, screenWriteSecrets, type SecretsRedacted } from './write-secrets.ts';
import { frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { dataFrontmatter, dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { holdsSummarizedToolCalls, isQuotedPageType, quotesTier, unquoteTranscriptText } from '../search/transcript-quote.ts';
import { isOperatorAuthoredMeetingEdition } from '../search/operator-meetings.ts';
import { readStoredBody } from '../facts/file-body-guard.ts';
import type { ParsedEditTarget } from './page-edit.ts';

type StoredHead = Awaited<ReturnType<BrainEngine['readStoredPageHead']>>;
type StoredBody = Awaited<ReturnType<typeof readStoredBody>>;

/** Lazily cached stored page head/body reads shared across fragments of a single remote mutation. */
export interface StoredQuoteCache {
  head: () => Promise<StoredHead>;
  body: () => Promise<StoredBody>;
}

export function createStoredQuoteCache(engine: BrainEngine, sourceId: string, slug: string): StoredQuoteCache {
  let headLoaded = false;
  let headValue: StoredHead = null;
  let bodyLoaded = false;
  let bodyValue: StoredBody = null;
  return {
    async head() {
      if (!headLoaded) {
        headLoaded = true;
        headValue = await engine.readStoredPageHead(sourceId, slug);
      }
      return headValue;
    },
    async body() {
      if (!bodyLoaded) {
        bodyLoaded = true;
        bodyValue = await readStoredBody(engine, sourceId, slug);
      }
      return bodyValue;
    },
  };
}

/** Refusal when a remote write carries read-summarized tool calls that would overwrite stored calls. */
export function summarizedToolCallsError(operation: string, slug: string): OperationError {
  return new OperationError(
    'invalid_params',
    `${operation}: this content has tool calls that a read of ${slug} summarized; writing it would replace the stored calls with their summaries.`,
    'Nothing was written. Change the page with edit_page, or read it with get_page include_content: true (its content keeps the stored text) and write that back.',
  );
}

/** Every string in `value` with the fences naming `slug` removed (get_page's quotedPageMeta, reversed). */
function unquotedStrings(value: unknown, slug: string): unknown {
  return typeof value === 'string' ? unquoteTranscriptText(value, slug)
    : Array.isArray(value) ? value.map(v => unquotedStrings(v, slug))
    : value && typeof value === 'object' && !(value instanceof Date)
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unquotedStrings(v, slug)]))
      : value;
}

/**
 * #8377 / #8384: reverse quoted frontmatter scalars on full-page markdown writes while preserving
 * non-fenced lines byte-for-byte so naive datetimes keep their brain-timezone reading.
 */
function unquotedFrontmatter(sent: string, content: string, slug: string): string {
  const offset = frontmatterBodyOffset(content);
  if (!offset || !frontmatterBodyOffset(sent) || !content.slice(0, offset).includes('```text')) return content;
  let frontmatter: Record<string, unknown>;
  try {
    ({ frontmatter } = parseMarkdownHead(content));
  } catch {
    return content;
  }
  const data = unquotedStrings(frontmatter, slug) as Record<string, unknown>;
  const fenced = new Set(Object.keys(data).filter(k => JSON.stringify(data[k]) !== JSON.stringify(frontmatter[k])));
  if (!fenced.size) return content;
  const lines = content.slice(0, offset).split('\n');
  const open = lines.findIndex(l => l.trim().length > 0);
  const close = lines.length - (lines[lines.length - 1] === '' ? 2 : 1);
  const out = lines.slice(0, open + 1);
  for (let i = open + 1; i < close;) {
    let end = i + 1;
    while (end < close && /^(?:[ \t]|-(?:[ \t]|\r?$)|\r?$)/.test(lines[end]!)) end++;
    const m = /^(?:"([^"]*)"|'([^']*)'|([^\s#'"-][^:]*?))[ \t]*:(?:[ \t]|\r?$)/.exec(lines[i]!);
    const key = m?.[1] ?? m?.[2] ?? m?.[3];
    if (key !== undefined && fenced.delete(key)) {
      const eol = lines[i]!.endsWith('\r') ? '\r' : '';
      out.push(...dumpFrontmatterYaml({ [key]: data[key] }).trimEnd().split('\n').map(l => l + eol));
    } else out.push(...lines.slice(i, end));
    i = end;
  }
  const whole = dataFrontmatter.stringify('', data) + content.slice(offset);
  if (fenced.size) return whole;
  const partial = [...out, ...lines.slice(close)].join('\n') + content.slice(offset);
  try {
    return JSON.stringify(parseMarkdownHead(partial).frontmatter) === JSON.stringify(data) ? partial : whole;
  } catch {
    return whole;
  }
}

interface StoredInlineQuoteView {
  readonly isInline: boolean;
  readonly truth: string | undefined;
  readonly entries: string | undefined;
  readonly text: string;
}

function storedInlineQuoteView(body: StoredBody): StoredInlineQuoteView {
  if (!body || body.compiled_truth == null) {
    return { isInline: false, truth: undefined, entries: undefined, text: '' };
  }
  const truth = body.compiled_truth;
  const entries = body.timeline ?? '';
  return { isInline: true, truth, entries, text: `${truth}\n${entries}` };
}

async function shouldUnquoteStoredPage(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  stored: NonNullable<StoredHead>,
  view: StoredInlineQuoteView,
): Promise<boolean> {
  const storedMeetingOwn = stored.type === 'meeting' && !quotesTier(stored.trust_tier)
    && await isOperatorAuthoredMeetingEdition(engine, { sourceId, slug },
      { type: stored.type, frontmatter: stored.frontmatter, compiled_truth: view.truth, timeline: view.entries, body_storage: stored.body_storage }, stored.trust_tier);
  return (isQuotedPageType(stored.type) && !storedMeetingOwn) || quotesTier(stored.trust_tier);
}

/**
 * Full-page unquoting for remote put_page, put_pages, and staged commit_page_upload (<= PAGE_MAX_BYTES):
 * strips target-slug read quote fences from body and frontmatter and refuses read-summarized tool calls.
 */
export async function unquotedPutContent(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  content: string,
  opts: { operation?: string; checkSummarized?: boolean } = {},
): Promise<string> {
  const operation = opts.operation ?? 'put_page';
  const bodyUnquoted = unquoteTranscriptText(content, slug, true);
  const unquoted = unquotedFrontmatter(content, bodyUnquoted, slug);
  const summarized = opts.checkSummarized !== false && /, arguments omitted\]/.test(unquoted);
  if (!summarized && unquoted === content) return unquoted;
  const cache = createStoredQuoteCache(engine, sourceId, slug);
  const stored = await cache.head();
  // Compared with the stored body's tool calls; a segmented page reads NULL inline columns, so its summarized round trip is refused.
  const losesCalls = async () => {
    const view = storedInlineQuoteView(await cache.body());
    return !view.isInline || holdsSummarizedToolCalls(view.text, unquoted);
  };
  if (summarized && stored && isQuotedPageType(stored.type) && await losesCalls()) {
    throw summarizedToolCallsError(operation, slug);
  }
  if (unquoted === content) return unquoted;
  if (!stored) {
    try {
      const incomingType = String(parseMarkdownHead(unquoted).frontmatter.type ?? '');
      return isQuotedPageType(incomingType) ? unquoted : content;
    } catch {
      return content;
    }
  }
  const view = storedInlineQuoteView(await cache.body());
  if (await shouldUnquoteStoredPage(engine, sourceId, slug, stored, view)) return unquoted;
  // Owner-tier page (or verified operator-authored meeting note) keeps a fence naming it only when its stored body already holds one.
  const kept = view.isInline && unquoteTranscriptText(view.text, slug) === view.text ? bodyUnquoted : content;
  const storedMeta = [stored.title, typeof stored.frontmatter === 'string' ? JSON.parse(stored.frontmatter) : stored.frontmatter];
  return JSON.stringify(unquotedStrings(storedMeta, slug)) === JSON.stringify(storedMeta) ? unquotedFrontmatter(content, kept, slug) : kept;
}

/**
 * Body-only target-slug unquoting + summarized tool-call guard for partial writers (edit_page, append_page).
 * Never rewrites frontmatter and never strips quote fences naming other pages.
 */
export async function unquotedBodyFragment(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  text: string,
  opts: { operation: string; checkSummarized: boolean; unclosed?: boolean; cache?: StoredQuoteCache },
): Promise<string> {
  const unquoted = unquoteTranscriptText(text, slug, opts.unclosed ?? true);
  const summarized = opts.checkSummarized && /, arguments omitted\]/.test(unquoted);
  if (!summarized && unquoted === text) return text;
  const cache = opts.cache ?? createStoredQuoteCache(engine, sourceId, slug);
  const stored = await cache.head();
  if (summarized && stored && isQuotedPageType(stored.type)) {
    const view = storedInlineQuoteView(await cache.body());
    if (!view.isInline || holdsSummarizedToolCalls(view.text, unquoted)) {
      throw summarizedToolCallsError(opts.operation, slug);
    }
  }
  if (unquoted === text || !stored) return text;
  const view = storedInlineQuoteView(await cache.body());
  if (await shouldUnquoteStoredPage(engine, sourceId, slug, stored, view)) return unquoted;
  return view.isInline && unquoteTranscriptText(view.text, slug) === view.text ? unquoted : text;
}

/**
 * Normalizes a parsed remote edit_page target (section.content or edits[].old_text/new_text)
 * with body-only target-slug unquoting and summarized tool-call checks.
 */
export async function unquoteRemoteEditTarget(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  target: ParsedEditTarget,
): Promise<ParsedEditTarget> {
  const cache = createStoredQuoteCache(engine, sourceId, slug);
  if (target.kind === 'section') {
    const content = await unquotedBodyFragment(engine, sourceId, slug, target.section.content, {
      operation: 'edit_page',
      checkSummarized: true,
      cache,
    });
    return content === target.section.content ? target : { kind: 'section', section: { ...target.section, content } };
  }
  let changed = false;
  const edits = [];
  for (const edit of target.edits) {
    const old_text = await unquotedBodyFragment(engine, sourceId, slug, edit.old_text, {
      operation: 'edit_page',
      checkSummarized: false,
      cache,
    });
    if (!old_text.length) {
      throw new OperationError('invalid_params', 'Each edit must have a non-empty old_text.',
        'Provide non-empty page text for old_text, not an empty quote fence.');
    }
    const new_text = await unquotedBodyFragment(engine, sourceId, slug, edit.new_text, {
      operation: 'edit_page',
      checkSummarized: true,
      cache,
    });
    if (old_text !== edit.old_text || new_text !== edit.new_text) {
      changed = true;
      edits.push({ ...edit, old_text, new_text });
    } else {
      edits.push(edit);
    }
  }
  return changed ? { ...target, edits } : target;
}

/** Merge secret-redaction counters when a second pass screens post-unquote text. */
export function mergeSecretsRedacted(base: SecretsRedacted | null, extra: SecretsRedacted | null): SecretsRedacted | null {
  if (!extra) return base;
  if (!base) return extra;
  return { count: base.count + extra.count, patterns: [...new Set([...base.patterns, ...extra.patterns])].sort() };
}

/** Screen post-unquote staged upload text against secrets.on_write (throws secret_in_write under block or redact). */
export async function assertUnquotedUploadSecrets(text: string): Promise<void> {
  const err = await screenUploadedSecrets({ remote: true }, async function* () { yield Buffer.from(text, 'utf8'); });
  if (err) throw err;
}

/** Screen post-unquote text on put_page, edit_page, or append_page against secrets.on_write. */
export function screenPostUnquoteParams(
  ctx: Pick<OperationContext, 'remote'>,
  operation: string,
  params: Record<string, unknown>,
  serverComposed?: boolean,
): { params: Record<string, unknown>; redacted: SecretsRedacted | null } {
  return serverComposed ? { params, redacted: null } : screenWriteSecrets(ctx, operation, params);
}

/** Remote put_page admission unquote + post-unquote secret screen. */
export async function unquoteAdmittedPut(
  ctx: Pick<OperationContext, 'engine' | 'remote'>,
  sourceId: string,
  slug: string,
  content: string,
  serverComposed?: boolean,
): Promise<{ content: string; redacted: SecretsRedacted | null }> {
  const unquoted = await unquotedPutContent(ctx.engine, sourceId, slug, content);
  if (unquoted === content) return { content, redacted: null };
  const post = screenPostUnquoteParams(ctx, 'put_page', { content: unquoted }, serverComposed);
  return { content: post.params.content as string, redacted: post.redacted };
}

/** Remote edit_page admission unquote + post-unquote secret screen + full target re-validation. */
export async function unquoteAdmittedEdit(
  ctx: Pick<OperationContext, 'engine' | 'remote'>,
  sourceId: string,
  slug: string,
  parsedTarget: ParsedEditTarget,
  intent: Record<string, unknown>,
  revalidate: (params: Record<string, unknown>) => ParsedEditTarget,
  serverComposed?: boolean,
): Promise<{ target: ParsedEditTarget; redacted: SecretsRedacted | null }> {
  const unquoted = await unquoteRemoteEditTarget(ctx.engine, sourceId, slug, parsedTarget);
  if (unquoted === parsedTarget) return { target: parsedTarget, redacted: null };
  const key = unquoted.kind === 'edits' ? 'edits' : 'section';
  const post = screenPostUnquoteParams(ctx, 'edit_page', { [key]: unquoted.kind === 'edits' ? unquoted.edits : unquoted.section }, serverComposed);
  intent[key] = post.params[key];
  return { target: revalidate(intent), redacted: post.redacted };
}

/** Remote direct append_page admission unquote + post-unquote secret screen + append validation. */
export async function unquoteAdmittedAppend(
  ctx: Pick<OperationContext, 'engine' | 'remote'>,
  sourceId: string,
  slug: string,
  text: string,
  assertValid: (value: string) => void,
  serverComposed?: boolean,
): Promise<{ text: string; redacted: SecretsRedacted | null }> {
  const unquoted = await unquotedBodyFragment(ctx.engine, sourceId, slug, text, { operation: 'append_page', checkSummarized: true });
  if (unquoted === text) return { text, redacted: null };
  const post = screenPostUnquoteParams(ctx, 'append_page', { text: unquoted }, serverComposed);
  const finalText = post.params.text as string;
  assertValid(finalText);
  return { text: finalText, redacted: post.redacted };
}
