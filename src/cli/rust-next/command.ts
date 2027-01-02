/** `gbrain query` and `search`, `backlinks`, `graph` and `whoami`, and the commands that read and save single pages and facts, on the opt-in rust-next engine. The command line on the brain's own machine is the local caller; `--as` narrows it to one member. */
import { parseArgs } from 'node:util';
import type { GBrainConfig } from '../../core/config.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import { configureGateway } from '../../core/ai/gateway.ts';
import { buildGatewayConfig } from '../../core/ai/build-gateway-config.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { noticesOf, pinnedSource, runRustNextQuery, runRustNextSearch, type QueryRow } from './query.ts';
import { embedLater, lacksEmbeddings } from './embed.ts';
import { isLinksOp, runRustNextLinks, runRustNextWhoami, type LinksOp } from './links.ts';
import { isCommand, isRead, runRustNextCommand } from './save.ts';
import { opError } from '../../core/ops/contract.ts';
import type { SalienceResult } from '../../core/types.ts';
import { searchCostSnapshot, withSearchCost } from '../../core/search/search-cost.ts';
import { searchTimingsDocument, searchTimingsLine } from '../search-timings.ts';
import { writeStdoutFinal } from '../../core/cli-force-exit.ts';

function line(r: QueryRow): string {
  const c = r.citation as { source: string; revision: string; part: string | null; bytes: [number, number] | null };
  const at = c.bytes ? ` ${c.part} ${c.bytes[0]}-${c.bytes[1]}` : '';
  const text = r.chunk_text.replace(/\s+/g, ' ').trim();
  return `[${r.score.toFixed(4)}] [${c.source}] ${r.slug} @${c.revision.slice(0, 12)}${at} -- ${text.length > 100 ? `${text.slice(0, 100)}…` : text}`;
}

/** `--source` is `--source-id`. */
function oneSource({ source, ...params }: Record<string, unknown>): Record<string, unknown> {
  if (source !== undefined && params.source_id !== undefined) throw opError('invalid_params', '--source and --source-id name the same thing.', 'Pass one of them.');
  return source === undefined ? params : { ...params, source_id: source };
}

/** One of the commands in save.ts. `--source` counts for this call alone, GBRAIN_SOURCE and .gbrain-source say which source is the usual one. */
async function runCommand(name: string, config: GBrainConfig, given: Record<string, unknown>, as: string | undefined, format: Format): Promise<void> {
  // The `--source` of an entry in a timeline says from whom it is.
  const { json, ...params } = name === 'add_timeline_entry' ? given : oneSource(given);
  if (as !== undefined && !isRead(name)) throw opError('invalid_params', '--as shows what a member reads. It saves nothing in his name.', 'Leave out --as.');
  // A page that is printed whole is printed as its file is, so that it can be changed and put back.
  const whole = name === 'get_page' && !['lines', 'around_chunk_id'].some(k => k in params) && !/#line=/.test(String(params.slug));
  const answer = await runRustNextCommand(config, as === undefined ? { local: true } : { member: as }, { program: 'gbrain', source: pinnedSource(), read_only: as !== undefined }, name, whole && json !== true ? { ...params, include_content: true } : params);
  for (const { code, why } of (json === true ? [] : answer.notices ?? []) as Array<{ code: string; why: string }>) process.stderr.write(`Note [${code}]: ${why}\n`);
  if (whole && json !== true) {
    process.stderr.write(`[gbrain] revision ${answer.revision}: put or delete this page with --expected-revision ${answer.revision}.\n`);
    return writeStdoutFinal(String(answer.content));
  }
  await writeStdoutFinal(format(name, answer, given));
  if (!isRead(name)) embedLater(config);
}

/** `gbrain correct`. */
export async function runRustNextCorrect(config: GBrainConfig, params: Record<string, unknown>, o: { as?: string; room?: string }): Promise<Record<string, unknown>> {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) throw rustNextRefusal('GBRAIN_ENFORCED_MEMBER');
  if (o.room !== undefined) throw rustNextRefusal('--room');
  if (o.as !== undefined) throw opError('invalid_params', '--as shows what a member reads. It saves nothing in his name.', 'Leave out --as.');
  return runRustNextCommand(config, { local: true }, { program: 'gbrain', source: pinnedSource() }, 'correct', params);
}

async function runLinks(name: LinksOp | 'whoami', config: GBrainConfig, given: Record<string, unknown>, as: string | undefined, format: Format): Promise<void> {
  const { json: _, ...params } = oneSource(given);
  const caller = as === undefined ? { local: true as const } : { member: as };
  if (name === 'whoami') return writeStdoutFinal(format(name, await runRustNextWhoami(config, caller, { source: pinnedSource() }, params, 'cli'), given));
  const { answer, notices, lines } = await runRustNextLinks(config, caller, name, params, 'cli', pinnedSource());
  const { writeCliNotice } = await import('../cli-error.ts');
  for (const line of lines) process.stderr.write(`${line}\n`);
  for (const notice of notices) writeCliNotice(notice);
  if (name === 'entity') (await import('../entity-format.ts')).markEntityMiss(name, answer);
  await writeStdoutFinal(format(name, answer, given));
}

/** `gbrain salience`. */
export async function runRustNextSalience(config: GBrainConfig, params: Record<string, unknown>, o: { as?: string; room?: string }): Promise<SalienceResult[]> {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) throw rustNextRefusal('GBRAIN_ENFORCED_MEMBER');
  if (o.room !== undefined) throw rustNextRefusal('--room');
  const { answer, notices } = await runRustNextLinks(config, o.as === undefined ? { local: true } : { member: o.as }, 'get_recent_salience', params, 'cli', pinnedSource());
  const { writeCliNotice } = await import('../cli-error.ts');
  for (const notice of notices) writeCliNotice(notice);
  return answer as SalienceResult[];
}

type Format = (name: string, answer: unknown, params: Record<string, unknown>) => string;

/** `gbrain forget <id>`. An id of this engine isn't only a number, and names its source by itself. */
export async function runRustNextForget(config: GBrainConfig, args: string[]): Promise<void> {
  if (args.some(a => /^--(purge|dry-run)(=|$)/.test(a))) throw rustNextRefusal('`gbrain forget --purge`');
  const usage = 'Usage: gbrain forget <fact-id> [--source <id>] [--reason <text>] [--request-id <id>] [--json]';
  let given;
  try {
    given = parseArgs({ args, allowPositionals: true, options: { source: { type: 'string' }, 'source-id': { type: 'string' }, reason: { type: 'string' }, 'request-id': { type: 'string' }, json: { type: 'boolean' } } });
  } catch (e) { throw opError('invalid_params', `${(e as Error).message} Nothing was forgotten.`, usage); }
  const { values: { reason, json, source, 'source-id': source_id = source, 'request-id': request_id }, positionals: [id, ...more] } = given;
  if (id === undefined || more.length > 0) throw opError('invalid_params', 'gbrain forget takes one fact id. Nothing was forgotten.', usage);
  await runRustNextOperation('forget', config, { id, json, ...(source_id === undefined ? {} : { source_id }), ...(reason === undefined ? {} : { reason }), ...(request_id === undefined ? {} : { request_id }) }, getCliOptions(), !!process.env.GBRAIN_ENFORCED_MEMBER,
    (_, answer) => json ? `${JSON.stringify(answer, null, 2)}\n` : `Forgot fact id=${id}\n`);
}

/** An operation that this engine doesn't have is refused by name. */
export async function runRustNextOperation(name: string, config: GBrainConfig, params: Record<string, unknown>, o: { as?: string; room?: string; explain?: boolean }, enforced: boolean, format: Format): Promise<void> {
  const isSearch = name === 'query' || name === 'search';
  const isLookup = isLinksOp(name) || name === 'whoami';
  if (!isSearch && !isLookup && !isCommand(name)) throw rustNextRefusal(`\`${name}\``);
  if (enforced) throw rustNextRefusal('GBRAIN_ENFORCED_MEMBER');
  if (o.room !== undefined) throw rustNextRefusal('--room');
  configureGateway(buildGatewayConfig(config));
  if (isLookup) return runLinks(name, config, params, o.as, format);
  if (!isSearch) return runCommand(name, config, params, o.as, format);
  const { json, ...asked } = oneSource(params);
  const answer = await withSearchCost(async () => {
    const got = await (name === 'search' ? runRustNextSearch : runRustNextQuery)(config, o.as === undefined ? { local: true } : { member: o.as }, { ...asked, ...(o.explain ? { explain: true } : {}) }, pinnedSource());
    return { ...got, cost: searchCostSnapshot() };
  });
  const { rows, meta, timings, cost } = answer;
  if (lacksEmbeddings(meta)) embedLater(config);
  for (const notice of noticesOf(answer)) process.stderr.write(`${notice}\n`);
  if (json === true) {
    // As on the other engines: the bare rows, or with --timings a document that has room for the rest.
    const document = searchTimingsDocument(rows, { timings, cost });
    return writeStdoutFinal(`${JSON.stringify(Array.isArray(document) ? document : { ...(document as object), _meta: { retrieval: meta } }, null, 2)}\n`);
  }
  process.stderr.write(searchTimingsLine({ timings, cost }));
  await writeStdoutFinal(rows.length > 0 ? `${rows.map(line).join('\n')}\n` : `No results.${meta.finished ? '' : ' The search did not finish.'}\n`);
}
