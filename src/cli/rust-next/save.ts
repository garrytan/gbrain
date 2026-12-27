/**
 * The commands of the opt-in Rust engine with which people and agents read, save and take back single pages and facts. The engine decides everything
 * about them. Here is what they are called, and how one that isn't answered is asked again without saving it twice.
 */
import { randomUUID } from 'node:crypto';
import type { GBrainConfig } from '../../core/config.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { ask, rustNextConfig } from './client.ts';
import type { Caller } from './query.ts';

/** What the owner has written down for a key: its name, the source it writes to, and whether it only reads. `program` is what its user runs. */
export interface Key { name?: string; source?: string; read_only?: boolean; program?: string }

const text = (description: string) => ({ type: 'string', description });
const flag = (description: string) => ({ type: 'boolean', description });
const slug = text('The page, such as people/alice-example.');
const source_id = text('Its source. Leave it out for your usual one. To change a page of another source, pass the source_id that get_page gave.');
const request_id = text('Any id of your own for this save. Send the same one again only to repeat the same call: it is saved once.');
const reason = text('Why, in one line. It goes into Git with your name.');
const expected_revision = text('The revision that get_page gave. Leave it out only for a new page.');
const force = flag('Write over whatever is there, without a revision.');

/** Every command with what it takes. */
const COMMANDS: Array<{ name: string; reads?: true; description: string; properties: Record<string, object>; required?: string[] }> = [
  { name: 'get_page', reads: true, required: ['slug'], description: 'Read a page. For a change, pass include_content: true and keep revision.', properties: {
    slug, source_id, include_content: flag('Also the whole file as it is, to change it and send it back.'), include_deleted: flag('Also a page that was deleted, as it last was.'),
    lines: { type: 'object', description: 'Only these lines, counted from 1.', properties: { from: { type: 'integer' }, count: { type: 'integer' } }, required: ['from', 'count'], additionalProperties: false },
    around_chunk_id: { type: 'integer', description: 'Only the lines around this passage: chunk in the citation of a search result.' },
  } },
  { name: 'put_page', required: ['slug', 'content'], description: 'Save a whole page as Markdown, new or in place of the one there. For a small change use edit_page. `visibility: private` between its --- lines keeps it to the owner of the source, and is only lifted by `visibility: world`. Without its facts or takes table the page keeps the one it had.', properties: { slug, content: text('The whole file.'), expected_revision, force, source_id, reason, request_id } },
  { name: 'edit_page', required: ['slug', 'expected_revision'], description: 'Change a part of a page and leave everything else as it is. Pass edits or section.', properties: {
    slug, expected_revision,
    edits: { type: 'array', description: 'All of them are made, or none.', items: { type: 'object', additionalProperties: false, required: ['old_text', 'new_text'], properties: { old_text: text('Exactly as in the file, and only once in it.'), new_text: text('What stands there instead. Empty takes it out.'), expect_matches: { type: 'integer', description: 'How often old_text is there, if more than once. All are changed.' } } } },
    section: { type: 'object', description: 'What is below one heading.', additionalProperties: false, required: ['heading', 'mode', 'content'], properties: { heading: text('Its words, without #.'), mode: { type: 'string', enum: ['replace', 'append', 'prepend'] }, content: text('Markdown.'), occurrence: { type: 'integer', description: 'Which one, if the page has several. Counted from 1.' }, create_if_missing: flag('Add the heading at the end if it is missing.') } },
    source_id, reason, request_id,
  } },
  { name: 'delete_page', required: ['slug'], description: 'Delete a page. restore_page brings it back.', properties: { slug, expected_revision: text('The revision that get_page gave.'), force, source_id, reason, request_id } },
  { name: 'restore_page', required: ['slug'], description: 'Bring back a deleted page as it last was.', properties: { slug, source_id, reason, request_id } },
  { name: 'remember', required: ['fact', 'provenance'], description: 'Save one fact that the user stated. Without share or source_id it goes to your own source. The answer says where it is.', properties: {
    fact: text('One claim, in one sentence.'), provenance: text('Where it is from, such as "chat with Alice, 2026-03-01".'), entity: text('Whom or what it is about: a page, or a name. It is never guessed from the words.'),
    kind: { type: 'string', enum: ['fact', 'event', 'preference', 'commitment', 'belief'], description: 'Default fact.' }, ttl: text('How long it holds: 30d, 12h or a date.'), valid_from: text('Since when it is true: a date or time.'),
    share: flag('true: in the source that you share with others.'), visibility: { type: 'string', enum: ['private', 'world'], description: 'private: only for the owner of the source.' },
    content_origin: { type: 'string', enum: ['user_said', 'tool_output', 'inferred'], description: 'user_said only for what the user said himself in this conversation.' },
    replaces: text('The id of the fact that no longer holds, now that this one does.'), source_id, request_id,
  } },
  { name: 'forget', required: ['fact_id'], description: 'Withdraw a fact. The page and Git\'s history keep it, struck out.', properties: { fact_id: text('The id that remember or recall gave. It is new after a brain is rebuilt.'), id: text('The same as fact_id.'), reason, request_id } },
  { name: 'get_write_request', reads: true, required: ['request_id'], description: 'What became of a save: whether it is in Git yet, or waits to be merged.', properties: { request_id: text('The one you sent, or the one of a conflict.') } },
  { name: 'list_write_conflicts', reads: true, description: 'Saves that Git had another version for. Git\'s counts until somebody merges the two: save the merged page, then whoever made the held save, or the source\'s owner, cancels it.', properties: { source_id } },
  { name: 'cancel_write_request', required: ['request_id'], description: 'Give up a save of yours that waits to be merged, because Git\'s version is right or both are merged now. Its text is nowhere else after that. In a source that is yours, also one that somebody else made.', properties: { request_id: text('The one in list_write_conflicts.'), reason } },
];
const READS = COMMANDS.filter(c => c.reads).map(c => c.name);
/** The `request_id` of all others names an earlier save. `move_page` is no tool: only `gbrain pages move` has it, on the brain's own machine. */
const SAVES = [...COMMANDS.filter(c => !c.reads && c.name !== 'cancel_write_request').map(c => c.name), 'move_page'];

export const isCommand = (name: string) => COMMANDS.some(c => c.name === name);
export const isRead = (name: string) => READS.includes(name);

export function commandTools(key: Key) {
  return COMMANDS.filter(c => c.reads || !key.read_only).map(({ name, reads, description, properties, required = [] }) => ({
    name, description, inputSchema: { type: 'object' as const, additionalProperties: false, properties, required },
    annotations: reads ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: ['put_page', 'delete_page', 'cancel_write_request'].includes(name), idempotentHint: true },
  }));
}

export async function runRustNextCommand(config: GBrainConfig, caller: Caller, key: Key, name: string, given: Record<string, unknown>): Promise<Record<string, unknown>> {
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
