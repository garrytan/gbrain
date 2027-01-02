/**
 * The commands of the opt-in Rust engine with which people and agents read, save and take back single pages and facts. The engine decides everything
 * about them. Here is what they are called, and how one that isn't answered is asked again without saving it twice.
 */
import { randomUUID } from 'node:crypto';
import type { GBrainConfig } from '../../core/config.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { ask, rustNextConfig } from './client.ts';
import type { Caller } from './query.ts';
import { WHOLE_TEXT_RESULT_CHARS } from '../../core/search/answer-size.ts';
import { RULE_TEXT_MAX } from '../../core/rules/record.ts';
import { xPublished } from '../../core/x/key.ts';

/** What the owner has written down for a key: its name, the source it writes to, and whether it only reads. `program` is what its user runs. */
export interface Key { name?: string; source?: string; read_only?: boolean; program?: string }

const text = (description: string) => ({ type: 'string', description });
const flag = (description: string) => ({ type: 'boolean', description });
const slug = text('The page, such as people/alice-example.');
const source_id = text('Its source. Leave it out for your usual one. To change a page of another source, pass the source_id that get_page gave.');
const request_id = text('Any id of your own for this save. Send the same one again only to repeat the same call: it is saved once.');
const reason = text('Why, in one line. It goes into Git with your name.');
const expected_revision = text('The revision that get_page gave. Leave it out only for a new page.');
const force = flag('Write over whatever is there, without a revision. A page of more than 256 KB needs the revision all the same.');
const allow_empty = flag('Empty a page that has a text.'), allow_shrink = flag('Replace a page of more than 256 KB by less than half of it. Only if that is all it should say.');

/** Every command with what it takes. `saver`: only for a key that can save, although it saves nothing itself. `whole`: gives the texts of the page that was asked for, whole. */
const COMMANDS: Array<{ name: string; reads?: true; saver?: true; whole?: true; description: string; properties: Record<string, object>; required?: string[] }> = [
  { name: 'get_page', reads: true, whole: true, required: ['slug'], description: 'Read a page. For a change, pass include_content: true and keep revision.', properties: {
    slug, source_id, include_content: flag('The whole file as it is in content, to change it and send it back.'), include_deleted: flag('Also a page that was deleted, as it last was.'),
    lines: { type: 'object', description: 'Only these lines, counted from 1.', properties: { from: { type: 'integer' }, count: { type: 'integer' } }, required: ['from', 'count'], additionalProperties: false },
    around_chunk_id: { type: 'integer', description: 'Only the lines around this passage: chunk in the citation of a search result.' },
  } },
  { name: 'put_page', required: ['slug', 'content'], description: 'Save a whole page as Markdown, new or in place of the one there. For a small change use edit_page. `visibility: private` between its --- lines keeps it to the owner of the source, and is only lifted by `visibility: world`. Without its facts or takes table the page keeps the one it had.', properties: { slug, content: text('The whole file.'), expected_revision, force, allow_empty, allow_shrink, source_id, reason, request_id } },
  { name: 'capture', required: ['content'], description: 'Keep a text as a page of its own, in the user\'s words: a note, a thought, a report. Without slug its name is made from the day and the text, so the same text is kept once a day.', properties: {
    content: text('The whole text, as Markdown.'), slug: text('A name of your own for the page. Leave it out for a note.'), type: text('What it is, such as note, meeting or event. Default note.'),
    who: text('For an event: who was there, as pages or names with commas between them.'), what: text('For an event: what happened.'), where: text('For an event: where.'), kind: text('For an event: which kind.'), depth: text('For an event: the page that has more about it.'),
    expected_revision, force, source_id, reason, request_id,
  } },
  { name: 'add_timeline_entry', required: ['slug', 'date', 'summary'], description: 'Add one dated line to the timeline of a page. The page itself stays as it is. The same entry is added once.', properties: {
    slug, date: text('The day: YYYY-MM-DD.'), summary: text('What happened, in one line.'), detail: text('More about it, as Markdown.'), source: text('Where it is from, such as "chat with Alice".'),
    expected_revision: text('The revision that get_page gave. Leave it out to add the entry to whatever is there.'), source_id, reason, request_id,
  } },
  { name: 'edit_page', required: ['slug', 'expected_revision'], description: 'Change a part of a page and leave everything else as it is. Pass edits or section.', properties: {
    slug, expected_revision,
    edits: { type: 'array', description: 'All of them are made, or none.', items: { type: 'object', additionalProperties: false, required: ['old_text', 'new_text'], properties: { old_text: text('Exactly as in the file, and only once in it.'), new_text: text('What stands there instead. Empty takes it out.'), expect_matches: { type: 'integer', description: 'How often old_text is there, if more than once. All are changed.' } } } },
    section: { type: 'object', description: 'What is below one heading.', additionalProperties: false, required: ['heading', 'mode', 'content'], properties: { heading: text('Its words, without #.'), mode: { type: 'string', enum: ['replace', 'append', 'prepend'] }, content: text('Markdown.'), occurrence: { type: 'integer', description: 'Which one, if the page has several. Counted from 1.' }, create_if_missing: flag('Add the heading at the end if it is missing.') } },
    source_id, reason, request_id,
  } },
  { name: 'delete_page', required: ['slug'], description: 'Delete a page. restore_page brings it back.', properties: { slug, expected_revision: text('The revision that get_page gave.'), force: flag('Whatever is there, without a revision.'), source_id, reason, request_id } },
  { name: 'restore_page', required: ['slug'], description: 'Bring back a deleted page as it last was.', properties: { slug, source_id, reason, request_id } },
  { name: 'remember', required: ['fact', 'provenance'], description: 'Save one fact that the user stated. Without share or source_id it goes to your own source. The answer says where it is.', properties: {
    fact: text('One claim, in one sentence.'), provenance: text('Where it is from, such as "chat with Alice, 2026-03-01".'), entity: text('Whom or what it is about: a page, or a name. It is never guessed from the words.'),
    kind: { type: 'string', enum: ['fact', 'event', 'preference', 'commitment', 'belief'], description: 'Default fact.' }, ttl: text('How long it holds: 30d, 12h or a date.'), valid_from: text('Since when it is true: a date or time.'),
    share: flag('true: in the source that you share with others.'), visibility: { type: 'string', enum: ['private', 'world'], description: 'private: only for the owner of the source.' },
    content_origin: { type: 'string', enum: ['user_said', 'tool_output', 'inferred'], description: 'user_said only for what the user said himself in this conversation.' },
    replaces: text('The id of the fact that no longer holds, now that this one does.'), source_id, request_id,
  } },
  { name: 'correct', description: 'Save a standing rule that the user stated ("never call her the CTO") and put right the fact it corrects, both or with a receipt that says what is missing. Only for the user\'s own words. Without fact_id only the rule is saved.', properties: {
    rule: text(`The rule in the user's words, in one sentence of at most ${RULE_TEXT_MAX} characters.`), fact_id: text('The wrong fact: its id from recall.'), corrected_fact: text('What is true instead. Without it the fact is withdrawn.'), entity: text('Whom or what it is about. Leave it out to keep what the fact says.'),
    scope: { type: 'string', enum: ['me', 'team'], description: 'me (default): the user\'s own rule. team: for everybody who reads the source; its owner has to agree.' },
    provenance: text('Where it is from, such as "chat with Alice, 2026-03-01".'), content_origin: { type: 'string', enum: ['user_said'], description: 'Only what the user said himself.' },
    receipt_id: text('Alone: what became of an earlier correction.'), source_id: text('The source for the rule. Leave it out for the usual one.'), request_id,
  } },
  { name: 'memory_conversation_mode', reads: true, saver: true, required: ['mode'], description: 'The user says how much to remember in this conversation. Returns the rule to follow; nothing is stored.', properties: {
    mode: { type: 'string', enum: ['off', 'salient', 'all', 'brain'], description: 'off: only what the user asks to save. salient: also what matters later. all: every fact the user states. brain: back to this brain\'s own way.' },
  } },
  { name: 'forget', required: ['fact_id'], description: 'Withdraw a fact. The page and Git\'s history keep it, struck out.', properties: { fact_id: text('The id that remember or recall gave. It is new after a brain is rebuilt.'), id: text('The same as fact_id.'), reason, request_id } },
  { name: 'get_write_request', reads: true, whole: true, required: ['request_id'], description: 'What became of a save: whether it is in Git yet, or waits to be merged.', properties: { request_id: text('The one you sent, or the one of a conflict.') } },
  { name: 'list_write_conflicts', reads: true, description: 'Saves that Git had another version for. Git\'s counts until somebody merges the two: save the merged page, then whoever made the held save, or the source\'s owner, cancels it.', properties: { source_id } },
  { name: 'x_search', reads: true, saver: true, required: ['query'], description: 'Search public posts on X (Twitter) live, newest first, for what people say there now. Each call costs the brain\'s owner money at X (about $0.005 a post and $0.01 an author), and saves nothing.', properties: {
    query: text('Words, or X operators: from:alice_example, to:, "exact words", -is:retweet, lang:en, OR.'), limit: { type: 'integer', description: 'Most posts, 10 to 100. Default 20.' },
    since: text('From this day or time (UTC). Older than 7 days needs archive access at X.'), until: text('Up to this day, or before this time (UTC).'), cursor: text('next_cursor of the last answer, with the same query.'),
  } },
  { name: 'cancel_write_request', required: ['request_id'], description: 'Give up a save of yours that waits to be merged, because Git\'s version is right or both are merged now. Its text is nowhere else after that. In a source that is yours, also one that somebody else made.', properties: { request_id: text('The one in list_write_conflicts.'), reason } },
];
const READS = COMMANDS.filter(c => c.reads).map(c => c.name);
/** Made of several commands of the engine, in everyday.ts. */
const MADE_HERE = ['capture', 'correct', 'memory_conversation_mode', 'x_search'];
/** The `request_id` of all others names an earlier save. `move_page` is no tool: only `gbrain pages move` has it, on the brain's own machine. */
const SAVES = [...COMMANDS.filter(c => !c.reads && !['cancel_write_request', 'correct'].includes(c.name)).map(c => c.name), 'move_page'];

export const isCommand = (name: string) => COMMANDS.some(c => c.name === name);
export const isRead = (name: string) => READS.includes(name);

export function commandTools(key: Key) {
  const hasX = xPublished();
  return COMMANDS.filter(c => (!key.read_only || (c.reads && !c.saver)) && (c.name !== 'x_search' || hasX)).map(({ name, reads, whole, description, properties, required = [] }) => ({
    name, description, inputSchema: { type: 'object' as const, additionalProperties: false, properties, required },
    annotations: reads ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: ['put_page', 'delete_page', 'cancel_write_request'].includes(name), idempotentHint: true },
    ...(whole ? { _meta: { 'anthropic/maxResultSizeChars': WHOLE_TEXT_RESULT_CHARS } } : {}),
  }));
}

export async function runRustNextCommand(config: GBrainConfig, caller: Caller, key: Key, name: string, given: Record<string, unknown>): Promise<Record<string, unknown>> {
  const run = (command: string, params: Record<string, unknown>) => runInEngine(config, caller, key, command, params);
  return MADE_HERE.includes(name) ? (await import('./everyday.ts')).EVERYDAY[name]!(run, given, caller, key) : run(name, given);
}

async function runInEngine(config: GBrainConfig, caller: Caller, key: Key, name: string, given: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = given.request_id ?? randomUUID();
  const saves = SAVES.includes(name) && given.preview !== true;
  const params = saves ? { ...given, request_id: id } : given;
  const unknown = (why: string) => opError('internal_error', `It isn't known whether this was saved: ${why}`, `Ask get_write_request for ${id}, or repeat the same call with request_id ${id}: it is saved once at most.`, { retryable: true });
  let reply;
  try {
    reply = await ask(rustNextConfig(config), { op: 'do', caller, key, name, params });
  } catch (e) {
    if (!saves || (e instanceof OperationError && e.code !== 'internal_error')) throw e;
    throw unknown((e as Error).message);
  }
  const refused = reply.refused as { code: string; message: string; suggestion: string } | undefined;
  if (refused?.code === 'internal_error' && saves) throw unknown(refused.message);
  if (refused) throw new OperationError(refused.code, refused.message, refused.suggestion);
  return reply.answer as Record<string, unknown>;
}
