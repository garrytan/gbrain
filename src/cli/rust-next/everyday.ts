/**
 * `capture`, `correct`, `memory_conversation_mode` and `x_search` on the opt-in Rust engine. Each but the last is made of single saves and reads of the engine, which decides who may
 * do what. A repeated call is saved once: the engine knows it again by what was asked, not by the text, because that has the time in it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { defaultSlug, detectBinaryNullByte, explicitCaptureType, mergeCaptureFrontmatter, normalizeForHash } from '../../core/capture-content.ts';
import { buildAmbientWritebackSection } from '../../core/facts/writeback-instructions.ts';
import { dataFrontmatter as matter } from '../../core/data-frontmatter.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { CONVERSATION_MODES, EXPLICIT_ONLY_RULE, THIS_CONVERSATION } from '../../core/ops/memory-settings.ts';
import { oneLine, refuseInstructions, refuseOrigin } from '../../core/rules/correct.ts';
import { ruleIdOf, ruleName, RULE_PREFIX, RULE_SCOPES, RULE_TEXT_MAX, renderRulePage, type RuleScope } from '../../core/rules/record.ts';
import type { Caller } from './query.ts';
import type { Key } from './save.ts';

type Params = Record<string, unknown>;
/** One command of the engine, for the same caller. */
export type Engine = (name: string, params: Params) => Promise<Params>;

const invalid = (message: string, suggestion: string) => opError('invalid_params', message, suggestion);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const codeOf = (e: unknown) => (e instanceof OperationError ? String(e.code) : '');
function onlyKnown(name: string, params: Params, known: string[]): void {
  const other = Object.keys(params).find(k => !known.includes(k));
  if (other !== undefined) throw invalid(`The rust-next engine doesn't take ${other} for ${name}. Nothing was saved.`, `Leave it out. ${name} takes ${known.join(', ')}.`);
}
/** Its text, or nothing if it isn't given. */
function text(params: Params, name: string): string | undefined {
  const value = params[name];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw invalid(`${name} must be text. Nothing was saved.`, `Pass ${name} as text.`);
  return value;
}
const given = (params: Params) => Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));

const EVENT = ['who', 'what', 'where', 'kind', 'depth'] as const;
export const CAPTURE_TAKES = ['content', 'slug', 'type', ...EVENT, 'expected_revision', 'force', 'source_id', 'request_id', 'reason'];

async function capture(run: Engine, params: Params, key: Key): Promise<Params> {
  onlyKnown('capture', params, CAPTURE_TAKES);
  const { request_id = randomUUID(), ...asked } = params;
  const content = typeof params.content === 'string' ? params.content : '';
  const normal = normalizeForHash(content);
  if (!normal) throw invalid('capture needs content. Nothing was saved.', 'Pass the text to keep, as Markdown.');
  if (detectBinaryNullByte(Buffer.from(content)) !== -1) throw invalid('This is no text: it has a NUL in it. Nothing was saved.', 'Get the text out of the file first, and pass that.');
  const type = text(params, 'type');
  const slug = text(params, 'slug') ?? defaultSlug(normal, new Date(), type);
  const event = Object.fromEntries(EVENT.map(k => [k, text(params, k)]));
  let page: string;
  try {
    page = mergeCaptureFrontmatter(content, { ...event, type: explicitCaptureType(content, type), capturedVia: key.program === 'gbrain' ? 'capture-cli' : 'capture-mcp' });
  } catch (e) { throw invalid(`${(e as Error).message}. Nothing was saved.`, 'Correct what is between the --- lines.'); }
  try {
    const { expected_revision, force, source_id, reason } = params;
    return { ...await run('capture', given({ slug, content: page, asked_as: digest(asked), expected_revision, force, source_id, request_id, reason })), channel: 'capture' };
  } catch (e) {
    if (codeOf(e) !== 'revision_required' || params.slug !== undefined) throw e;
    // The name has the text's hash in it: the same was kept today already. Its page may have been changed since.
    const { revision, source_id, content: now } = await run('get_page', given({ slug, source_id: params.source_id, include_content: true }));
    const words = (file: string) => normalizeForHash(matter(file).content);
    if (!words(page) || !words(String(now)).includes(words(page))) {
      throw opError('revision_required', `This text was kept on ${slug} today, and that page says something else by now. Nothing was saved.`, 'Pass slug to keep it on another page, or put it back there with put_page.');
    }
    return { slug, status: 'created_or_updated', revision, noop: true, source_id, request_id, channel: 'capture' };
  }
}

function conversationMode(params: Params, caller: Caller, key: Key): Params {
  onlyKnown('memory_conversation_mode', params, ['mode']);
  if (key.read_only) throw opError('permission_denied', 'This key can only read, so it saves nothing whatever the mode.', 'Tell the user that this connection cannot save memory. Nothing was changed.');
  const mode = params.mode as typeof CONVERSATION_MODES[number];
  if (!CONVERSATION_MODES.includes(mode)) throw invalid(`mode must be one of: ${CONVERSATION_MODES.join(', ')}.`, 'Ask the user which they meant; do not pick a mode for them.');
  // This engine has no setting for the whole brain, so its own mode is to save what the user asks for.
  const effective = mode === 'brain' ? 'off' : mode;
  const rule_text = effective === 'off' ? EXPLICIT_ONLY_RULE
    : buildAmbientWritebackSection({ mode: effective, transientTtl: '3d', visibility: 'world', extractFactsAvailable: false, recallAvailable: true, origin: 'conversation', member: 'member' in caller });
  return { mode, effective_mode: effective, applies_to: 'this_conversation', persisted: false, rule_text, background_capture_unchanged: true, note: THIS_CONVERSATION };
}

export const CORRECT_TAKES = ['rule', 'fact_id', 'corrected_fact', 'entity', 'receipt_id', 'scope', 'provenance', 'content_origin', 'source_id', 'request_id'];
const HOW_TO_CHANGE = 'The owner of its source ends it with status: retired.';
const NOT_SHOWN = 'The rule is a page of its own, and query finds it. This engine does not put standing rules in front of a session yet.';

interface Rule { slug: string; revision: string; source_id: string; frontmatter: { status?: string; receipt?: string; attribution?: string } }
const ruleAt = async (run: Engine, slug: string, source_id: string): Promise<Rule | undefined> => {
  try { return await run('get_page', { slug, source_id }) as unknown as Rule; } catch (e) {
    if (codeOf(e) === 'page_not_found') return undefined;
    throw e;
  }
};
/** An earlier save, or nothing if there was none. */
async function saved(run: Engine, request_id: string): Promise<Params | undefined> {
  try { return await run('get_write_request', { request_id }); } catch (e) {
    if (codeOf(e) === 'not_found') return undefined;
    throw e;
  }
}
const factIn = (answer: Params | undefined) => (!answer ? { fact: 'unchanged' } : answer.id !== undefined && answer.expired !== true ? { fact: 'replaced', new_fact_id: answer.id } : { fact: 'withdrawn' });

function told(receipt_id: string, state: string, rule: { slug: string; revision?: unknown; source_id: unknown; status: string }, fact: object, more: Params = {}): Params {
  const { slug, revision = null, source_id, status } = rule;
  return { receipt_id, state, rule_id: ruleIdOf(slug), scope: ruleIdOf(slug).split('/')[0], revision, effect: { rule: status, ...fact, standing: false }, confirmed: false, source_id, next: null, note: NOT_SHOWN, ...more };
}
const approve = (args: Params) => ({
  who: 'owner', code: 'rule_proposed', why: 'The rule is for everybody who reads this source, so its owner decides. The fact is unchanged until then.', mcp: { tool: 'correct', arguments: args },
  user_message: `The rule "${args.rule}" waits for the owner of the source ${args.source_id}. The owner approves it by saving the same rule with correct.`,
});

async function statusOf(run: Engine, receipt_id: string): Promise<Params> {
  const [rule, fact] = [await saved(run, `${receipt_id}.rule`), await saved(run, `${receipt_id}.fact`)];
  const page = typeof rule?.slug === 'string' ? await ruleAt(run, rule.slug, String(rule.source_id)) : undefined;
  if (!rule || typeof rule.slug !== 'string') throw opError('correct_receipt_not_found', `No correction with the receipt ${receipt_id.slice(0, 40)} was finished here by you.`, 'Repeat the same call of correct: what was saved is not saved twice.');
  const status = page?.frontmatter.status ?? 'none';
  return told(receipt_id, status === 'proposed' ? 'proposed' : rule.state === 'conflict' ? 'conflicted' : 'committed', { slug: rule.slug, revision: page?.revision, source_id: rule.source_id, status }, factIn(fact));
}

/** The fact first, then the rule: no commit has both, because one of them may be private. */
async function correct(run: Engine, params: Params, caller: Caller, key: Key): Promise<Params> {
  onlyKnown('correct', params, CORRECT_TAKES);
  const asked = text(params, 'receipt_id');
  if (asked !== undefined) return statusOf(run, asked);
  refuseOrigin(params.content_origin);
  const rule = oneLine(text(params, 'rule') ?? '');
  if (!rule) throw invalid('correct needs rule: the standing rule in the user\'s words. Nothing was saved.', 'Call correct only when the user states a rule. To put a fact right without one, call remember with replaces.');
  if (rule.length > RULE_TEXT_MAX) throw invalid(`rule has ${rule.length} characters, and a standing rule at most ${RULE_TEXT_MAX}. Nothing was saved.`, 'Shorten it to one sentence.');
  const scope = (text(params, 'scope') ?? 'me') as RuleScope;
  if (!RULE_SCOPES.includes(scope)) throw invalid('scope must be me or team. Nothing was saved.', 'Leave it out for the user\'s own rule, or pass team for one that everybody follows.');
  const [corrected, entity] = [oneLine(text(params, 'corrected_fact') ?? ''), text(params, 'entity')];
  const fact_id = params.fact_id === undefined || params.fact_id === null || params.fact_id === '' ? undefined : String(params.fact_id);
  if (corrected && fact_id === undefined) throw invalid('corrected_fact needs fact_id: the wrong fact that it replaces. Nothing was saved.', 'Pass the fact_id that recall gave, or save a new fact with remember.');
  refuseInstructions([['rule', rule], ['corrected_fact', corrected]]);

  const me = await run('whoami', {}) as { member: string | null; shared: boolean; own_source: string | null; owns: string[]; write_source: string | null };
  /** An agent without a name on a brain that nobody else uses works for its owner. */
  const isAlone = !('local' in caller) && !me.member && !me.shared;
  const source = text(params, 'source_id') ?? (scope === 'team' || isAlone ? me.write_source : me.own_source ?? null);
  const isOwner = source !== null && (isAlone || me.owns.includes(source));
  if (source === null || (scope === 'me' && !isOwner)) {
    throw opError('rule_owner_only', source === null ? 'It isn\'t clear in which source this rule goes. Nothing was saved.' : `A rule of the user's own goes into a source of his own, and ${source} isn't one. Nothing was saved.`,
      'Pass the source_id of a source of the user\'s own, or scope: team to propose the rule to everybody.');
  }
  const { request_id, ...what } = params;
  const receipt = `cr-${digest(request_id === undefined ? [caller, what] : [caller, String(request_id)]).slice(0, 16)}`;
  const slug = `${RULE_PREFIX}${scope}/${ruleName(rule)}`;
  const args = { ...what, source_id: source };
  const there = await ruleAt(run, slug, source);
  const isRepeat = there?.frontmatter.receipt === receipt;
  const was = there?.frontmatter.status;
  if (there && !isRepeat && !isOwner) {
    if (was === 'proposed') return told(receipt, 'proposed', { ...there, status: 'proposed' }, factIn(undefined), { next: approve(args) });
    throw opError('rule_exists', `The source ${source} has this rule already${was === 'retired' ? ', and its owner has ended it' : ''}. Nothing was saved.`, 'To put a fact right, call remember with replaces.');
  }
  if (there && !isRepeat && was === 'active') throw opError('rule_exists', `The source ${source} has this rule already. Nothing was saved.`, 'To put a fact right, call remember with replaces. To change the rule, use edit_page.');

  if (request_id !== undefined) {
    const [before, put] = [await saved(run, `${receipt}.rule`), isOwner ? await saved(run, `${receipt}.fact`) : undefined];
    const isOther = before && (before.slug !== slug || before.source_id !== source || (isOwner && (put === undefined) !== (fact_id === undefined)));
    if (isOther) throw opError('idempotency_conflict', 'This request_id was used for another correction. Nothing was saved.', 'Pass a new request_id, or repeat the call with the same arguments as before.');
  }

  let fact: Params | undefined;
  if (isOwner && fact_id !== undefined) {
    // Only for a fact in its place: one that this call took back before is known no more, and forget says so again.
    const old = corrected ? await run('fact', { fact_id }) as { source_id: string; about: string; is_private: boolean } : undefined;
    const request = `${receipt}.fact`;
    const provenance = text(params, 'provenance') ?? 'the user\'s correction';
    try {
      fact = old
        ? await run('remember', given({ fact: corrected, provenance, entity: entity ?? (old.about || undefined), replaces: fact_id, content_origin: 'user_said', source_id: old.source_id, visibility: old.is_private ? 'private' : undefined, request_id: request }))
        : await run('forget', { fact_id, reason: 'corrected', request_id: request });
    } catch (e) {
      if (codeOf(e) !== 'internal_error') throw e;
      throw opError('internal_error', `It isn't known whether the fact was put right: ${(e as Error).message}`, 'Repeat the same call of correct: what was saved is not saved twice.', { retryable: true });
    }
  }
  const status = isOwner ? 'active' : 'proposed';
  if (isRepeat) return told(receipt, was === 'proposed' ? 'proposed' : 'committed', { ...there!, status: was ?? 'none' }, factIn(fact), was === 'proposed' ? { next: approve(args) } : {});
  const by = `saved by ${oneLine(key.name ?? me.member ?? key.program ?? 'an agent').slice(0, 60)} on ${new Date().toISOString().slice(0, 10)}`;
  const page = renderRulePage({
    scope, status, text: rule, corrects: entity ?? null, attribution: was === 'proposed' && there!.frontmatter.attribution ? `${there!.frontmatter.attribution}, approved: ${by}` : by, receipt, checks: [],
    ...(scope === 'me' && !isAlone ? { visibility: 'private' as const } : {}),
  }, HOW_TO_CHANGE);
  try {
    const { revision, state } = await run('capture', given({ slug, content: page, asked_as: digest([slug, source, receipt]), expected_revision: there?.revision, source_id: source, reason: 'a standing rule of the user', request_id: `${receipt}.rule` }));
    return told(receipt, state === 'conflict' ? 'conflicted' : isOwner ? 'committed' : 'proposed', { slug, revision, source_id: source, status }, factIn(fact), isOwner ? {} : { next: approve(args) });
  } catch (e) {
    if (!fact) throw e;
    const error = { code: codeOf(e) || 'internal_error', message: (e as Error).message };
    return told(receipt, 'partial', { slug, source_id: source, status: 'none' }, factIn(fact), { step: 'rule', error, next: { who: 'caller', why: 'The fact is put right, and the rule isn\'t saved. The same call saves only the rule.', mcp: { tool: 'correct', arguments: params } } });
  }
}

/** Asks X alone, never the engine. It spends the owner's money, so a key that can only read doesn't have it. */
async function xSearch(params: Params, key: Key): Promise<Params> {
  onlyKnown('x_search', params, ['query', 'limit', 'since', 'until', 'cursor']);
  if (key.read_only) throw opError('permission_denied', 'This key can only read, and a search at X costs the brain\'s owner money. X was not asked.', 'Tell the user that this connection cannot search X.');
  return { ...await (await import('../../core/x/search.ts')).searchX(params) };
}

export const EVERYDAY: Record<string, (run: Engine, params: Params, caller: Caller, key: Key) => Params | Promise<Params>> = {
  capture: (run, params, _, key) => capture(run, params, key),
  memory_conversation_mode: (_, params, caller, key) => conversationMode(params, caller, key),
  correct,
  x_search: (_, params, __, key) => xSearch(params, key),
};
