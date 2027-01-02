/**
 * `gbrain serve` on the opt-in Rust engine: `query`, `search`, `recall`, the lookups in links.ts and the commands in save.ts, over stdio or HTTP. The caller comes from how the server was started
 * (`--stdio-member`) or from the connection's token, never from a request. A caller nobody named is the owner's own agent on this machine: it reads
 * and writes what isn't private.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import { requestCaller, resolveTrustProxy } from '../../core/request-caller.ts';
import { startOnePasswordSchedule } from '../../core/creds/onepassword-schedule.ts';
import { redirectStdoutLoggingToStderr } from '../../core/console-prefix.ts';
import { parseStdioMemberFlag } from '../../core/stdio-member-flag.ts';
import { logProtocolCalls } from '../../mcp/request-log.ts';
import { exitAfterStdoutDrains, installStdioShutdownTriggers, mcpStdioTransport, probeWatchdogAvailable, readLiveParentPid, resolveEofDrainMs } from '../../mcp/stdio-lifecycle.ts';
import { VERSION } from '../../version.ts';
import { httpTokens, tokenId } from './auth.ts';
import { keepRequestLog, mountOwner, type Call } from './request-log.ts';
import { hold, rustNextConfig, START_MS, stillStarting, type RustNextConfig } from './client.ts';
import { aboutBackups } from '../../core/rust-next/backup-settings.ts';
import { notCollectedOnRust } from '../../core/messages/report.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { forPart } from '../../core/search/rerank-parts.ts';
import { keepEmbedded, lacksEmbeddings } from './embed.ts';
import { commandTools, isCommand, isRead, runRustNextCommand, type Key } from './save.ts';
import { fitCommand, fitRecall, fitSearch, takePlace } from './fit.ts';
import { armsOf, pinnedSource, runRustNextQuery, runRustNextSearch, type Caller } from './query.ts';
import { runRustNextRecall } from './recall.ts';
import { answerHooks } from './hooks.ts';
import { isLinksOp, runRustNextLinks, runRustNextWhoami } from './links.ts';
import { toolResultWithNotices, type Transport } from '../../core/agent-output.ts';

const INSTRUCTIONS = 'Ask `query` before answering from memory, and `recall` for what is known about a person or thing and what the user said before. Every result of query and search cites its page and revision. A block that starts with [gbrain degraded: means that results may be missing: say so instead of saying there is nothing. It takes the words as they are: pass types and dates as arguments, and search again with other words, or a name you found, if the first results don\'t answer. The list_coverage notice says how many pages have those types and dates. Save what the user asks you to remember, and say in which source it is.';
const SOURCES = {
  source_id: { type: 'string', description: 'Only this source. __all__: every one you can read.' },
  source_ids: { type: 'array', items: { type: 'string' }, description: 'Only these sources.' },
};
const cursor = { type: 'string', description: 'From the "Next part" line.' };
const FOUND = {
  cursor,
  offset: { type: 'integer', description: 'Results to skip.' },
  types: { type: 'array', items: { type: 'string' }, description: 'Only pages of these types.' },
  since: { type: 'string', description: 'Only pages about this day or later: YYYY-MM-DD or 7d/2w/1y. A page without a date counts by the day it was made. Turn "last year" into since and until.' },
  until: { type: 'string', description: 'Only pages about this day or earlier.' },
  fields: { type: 'string', enum: ['lean', 'full'], description: 'lean (default) or full.' },
  explain: { type: 'boolean', description: 'Show which search found each result, and at which rank.' },
  include_meta: { type: 'boolean', description: 'false leaves only the mode and what is degraded.' },
  token_budget: { type: 'integer', description: 'Most tokens of evidence.' },
  snippet_chars: { type: 'integer', description: 'Characters per result. 0 for all.' },
};
const reads = (name: string, description: string, properties: Record<string, object>, required: string[] = []) =>
  ({ name, description, annotations: { readOnlyHint: true }, inputSchema: { type: 'object' as const, additionalProperties: false, properties, required } });
const TOOLS = [
  reads('query', 'Search the brain for a question, a topic or a name. Returns passages with their citations, best first. Without query, lists the pages of the given types and dates, newest first.', {
    query: { type: 'string', description: 'Question, topic or name. Leave it out to list every page of types, since and until.' },
    limit: { type: 'integer', description: 'Most results to return, up to 100. Default 10.' },
    ...FOUND,
    expand: { type: 'boolean', description: 'Only false: this engine never rewrites the question.' },
    cross_modal: { type: 'string', enum: ['text', 'auto'], description: 'Text only: this engine has no images.' },
    ...SOURCES,
  }),
  reads('search', 'Find pages by words, a name or a title. The same search as query, with more results.', {
    query: { type: 'string', description: 'Words, a name or a title.' },
    limit: { type: 'integer', description: 'Most results to return, up to 100. Default 20.' },
    match: { type: 'string', enum: ['hybrid', 'keyword'], description: 'keyword: only by the words themselves, and nothing goes to an embedding model. Default hybrid.' },
    ...FOUND, ...SOURCES,
  }, ['query']),
  reads('recall', 'The facts that were saved about a person or thing, or that answer a question, and with query or question also the pages that do. With nothing at all: the newest facts.', {
    entity: { type: 'string', description: 'Whom or what: a page, such as people/alice-example, or a name.' },
    question: { type: 'string', description: 'The user\'s question. Facts come in the order in which they answer it.' },
    query: { type: 'string', description: 'What to look for in pages, next to the facts.' },
    grep: { type: 'string', description: 'Only facts with exactly this text.' },
    since: { type: 'string', description: 'Only facts that hold from then on, or were saved since if they have no date: a date, a time or "8 hours ago".' },
    until: { type: 'string', description: 'Only with query or question: pages up to this day come first.' },
    include_undated: { type: 'boolean', description: 'With since: also facts without a date.' },
    include_expired: { type: 'boolean', description: 'Also facts that no longer hold.' },
    limit: { type: 'integer', description: 'Most facts, and most pages, up to 100. Default 50.' },
    budget_tokens: { type: 'integer', description: 'Most tokens of facts and pages.' },
    budget_policy: { type: 'string', enum: ['facts_first', 'query_first'], description: 'What the budget goes to first. Default facts_first.' },
    max_chars: { type: 'integer', description: 'Most characters of the whole answer.' },
    cursor,
    ...SOURCES,
  }),
  reads('list_pages', 'The pages you can read, by when they changed or by name, without their text. What changed lately: leave out sort. To walk all of them: sort: "updated_asc", and then the updated_at_iso, slug and source_id of the last row.', {
    type: { type: 'string', description: 'Only pages of this type.' },
    tag: { type: 'string', description: 'Only pages with this tag.' },
    slug_prefix: { type: 'string', description: 'Only pages whose slug begins with this, such as deals/.' },
    where: { type: 'object', description: 'Only pages with these fields, such as {"status": "active"}. A list matches any of its values.' },
    sort: { type: 'string', enum: ['updated_desc', 'updated_asc', 'created_desc', 'slug'], description: 'Default updated_desc: the last changed first.' },
    updated_after: { type: 'string', description: 'Only pages changed after this time: 2026-08-11T00:00:00Z.' },
    updated_after_slug: { type: 'string', description: 'With updated_after: the slug of the last row, to go on after it.' },
    updated_after_source_id: { type: 'string', description: 'With updated_after_slug: the source_id of the last row.' },
    limit: { type: 'integer', description: 'Most rows, up to 100. Default 50.' },
    offset: { type: 'integer', description: 'How many rows to leave out first.' },
    ...SOURCES,
  }),
  reads('resolve_slugs', 'Find the page that a part of a slug or title means. Returns up to 5 slugs, the likeliest first.', {
    partial: { type: 'string', description: 'A part of a slug or title.' }, source_id: SOURCES.source_id,
  }, ['partial']),
  reads('get_backlinks', 'What links to a page: who works there, who attended, what mentions it. group: "page" gives one row for each page that links there, newest first.', {
    slug: { type: 'string', description: 'The page, such as companies/acme-example.' },
    status: { type: 'string', enum: ['live', 'all'], description: 'all: also what ended, with its dates. Default live.' },
    as_of: { type: 'string', description: 'What was true on this day: YYYY-MM-DD.' },
    type: { type: 'string', description: 'Only links from pages of this type, such as meeting.' },
    group: { type: 'string', enum: ['page'], description: 'One row for each page.' },
    limit: { type: 'integer', description: 'Most rows, up to 5000, or 500 with group. Default 500, or 50.' },
    cursor: { type: 'string', description: 'next_cursor, or with group cursor, of the last answer.' },
    source_id: SOURCES.source_id,
  }, ['slug']),
  reads('traverse_graph', 'Follow links from a page to those around it, step by step.', {
    slug: { type: 'string', description: 'Where to start.' },
    depth: { type: 'integer', description: 'How many steps, up to 10. Default 2, or 5 with direction.' },
    link_type: { type: 'string', description: 'Only links of this type, such as works_at.' },
    direction: { type: 'string', enum: ['in', 'out', 'both'], description: 'Default both.' },
    source_id: SOURCES.source_id,
  }, ['slug']),
  reads('entity', 'Who or what somebody or something is, at a glance: a card with how the page begins, what is open, relationships with their dates, and the newest facts. Read the page before you state its details. found: false comes with the names that are most alike.', {
    name: { type: 'string', description: 'A name, an alias or a slug.' },
    names: { type: 'array', items: { type: 'string' }, description: 'Up to 50 names, for a short row each.' },
    include_meta: { type: 'boolean', description: 'true: also the pages that link to it, and the text around each link.' },
    source_id: { type: 'string', description: 'Only this source. Default: yours first, then every one you can read.' },
    prefer_source_id: { type: 'string', description: 'The source to look in first.' },
  }),
  reads('entity_timeline', 'What happened to somebody or something, and when: timeline entries, also on pages that link there and name it, and facts with a date. The oldest first, each with where it is from.', {
    slug: { type: 'string', description: 'The page, such as people/alice-example.' },
    after: { type: 'string', description: 'From this day on: YYYY-MM-DD.' },
    before: { type: 'string', description: 'Up to this day: YYYY-MM-DD.' },
    limit: { type: 'integer', description: 'Most events, up to 200. The newest are kept. Default 50.' },
    source_id: SOURCES.source_id,
  }, ['slug']),
  reads('get_recent_salience', 'Pages that were changed lately, with those first that somebody holds a take on.', {
    days: { type: 'number', description: 'How far back. Default 14.' },
    limit: { type: 'integer', description: 'Most pages, up to 100. Default 20.' },
    slugPrefix: { type: 'string', description: 'Only pages whose slug begins with this.' },
    source_id: SOURCES.source_id,
  }),
  reads('context_pack', 'What to know at the start of a session: cards of the people and projects it is about, what is open with them, and the newest facts, also as one text. Nothing in it is marked private.', {
    entities: { type: 'array', items: { type: 'string' }, description: 'Up to 8 names or slugs.' },
    budget_tokens: { type: 'integer', description: 'Most tokens of the text.' },
    since: { type: 'string', description: 'Only what is open since this time: 2026-08-11T00:00:00Z.' },
    session_id: { type: 'string', description: 'Any name for the session. It changes nothing here.' },
    source_id: { type: 'string', description: 'Only this source. Default: yours first, then every one you can read.' },
    entity_refs: { type: 'array', items: { type: 'object', properties: { source_id: { type: 'string' }, slug: { type: 'string' } }, required: ['source_id', 'slug'] }, description: 'Pages of one source each: [{"source_id": "wiki", "slug": "people/alice-example"}].' },
    prefer_source_id: { type: 'string', description: 'The source to look in first.' },
  }),
  reads('delta', 'What is new since you last asked: changed pages and saved facts, the oldest first, also as one text. With the same session_id each time it goes on by itself. Nothing in it is marked private.', {
    session_id: { type: 'string', description: 'A name that stays the same, such as agent-main. The first call says where it starts.' },
    cursor: { type: 'string', description: 'next_cursor.cursor of the last answer, to go on without a session.' },
    since: { type: 'string', description: 'What came after this time: 2026-08-11T00:00:00Z.' },
    entities: { type: 'array', items: { type: 'string' }, description: 'Up to 8 names, for what is open with them too.' },
    budget_tokens: { type: 'integer', description: 'Most tokens of the text. What has no room comes with the next call.' },
    source_id: SOURCES.source_id,
  }),
  reads('synthesize', 'An answer to a broad question, made from many pages and saved facts by a model, with the page of each claim. Slow, and each answer costs money. For one name or fact use entity or recall.', {
    question: { type: 'string', description: 'The question.' },
    since: { type: 'string', description: 'Only what is from this day on: 2026-08-11.' },
    until: { type: 'string', description: 'Only what is up to this day.' },
    source_id: SOURCES.source_id,
  }, ['question']),
  reads('whoami', 'Who you are to this brain, where your saves go and what you can read.', {}),
];

/** What a harness sends when the answer isn't for the caller alone, in `_meta` or as a header. */
const FOR_OTHERS = ['on_behalf_of', 'room', 'guest'];
const FOR_OTHERS_HEADERS = ['x-gbrain-on-behalf-of', 'x-gbrain-room', 'x-gbrain-guest', 'x-qm-actor', 'x-qm-audience'];

let running = 0;
/** Tells whoever embeds that there may be something to do. */
let unembedded = () => {};

/** What a running server reads again for each call: a reranker that was turned off costs nothing from then on, and private notes stay out of the next brief. */
function current(config: GBrainConfig): GBrainConfig {
  const now = loadConfigFileOnly();
  return now ? { ...config, search: now.search, context: now.context } : config;
}

function server(started: GBrainConfig, caller: Caller, key: Key, { transport, header, pinned, keyed, log }: { transport: Transport; header?: string; pinned?: string; keyed?: string; log?: (call: Omit<Call, 'key' | 'token'>) => void }): Server {
  const mcp = new Server({ name: 'gbrain', version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  const who = JSON.stringify([caller, key]);
  mcp.setRequestHandler(ListToolsRequestSchema, async () => { log?.({ operation: 'tools/list', ms: 0 }); return { tools: [...TOOLS, ...commandTools(key)] }; });
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    running++;
    const began = Date.now();
    let failed: string | undefined;
    try {
      const isSearch = TOOLS.some(t => t.name === params.name);
      if (!isSearch && !isCommand(params.name)) throw rustNextRefusal(`the tool ${params.name}`);
      const others = header ?? FOR_OTHERS.find(name => name in (params._meta ?? {}));
      if (others) throw rustNextRefusal(`a request that names other people or a room (${others})`);
      await ready();
      const config = current(started);
      if (!isSearch) {
        const run = (args: Record<string, unknown>) => runRustNextCommand(config, caller, { program: mcp.getClientVersion()?.name, ...key }, params.name, args);
        const asked = params.arguments ?? {};
        const answer = await fitCommand(params.name, asked, await run(asked), run);
        if (params.name === 'remember' && pinned !== undefined && answer.source_id !== pinned) {
          answer.notices = [...(answer.notices as object[] | undefined ?? []), { code: 'saved_elsewhere', why: `This fact is in the source ${answer.source_id}, and questions here go only to ${pinned}. To find it, ask with source_id: ${answer.source_id}.` }];
        }
        if (!isRead(params.name)) unembedded();
        return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
      }
      if (params.name === 'recall') {
        const { params: asked, at } = takePlace('recall', params.arguments ?? {});
        const recalled = await forPart({ caller: who, isNext: at !== null }, () => runRustNextRecall(config, caller, asked, pinned));
        if (recalled.meta && lacksEmbeddings(recalled.meta)) unembedded();
        return { ...fitRecall(recalled, asked, at) };
      }
      if (params.name === 'whoami') {
        return { content: [{ type: 'text' as const, text: JSON.stringify(await runRustNextWhoami(config, caller, key, params.arguments ?? {}, transport)) }] };
      }
      if (isLinksOp(params.name)) {
        const { answer, notices, meta } = await runRustNextLinks(config, caller, params.name, params.arguments ?? {}, transport, pinned, { source: key.source, keyed });
        const result = toolResultWithNotices(answer, notices, { transport, isCallable: name => TOOLS.some(t => t.name === name), preapproved: () => false });
        return { ...result, _meta: { ...result._meta, ...meta } };
      }
      const { params: asked, at } = takePlace(params.name, params.arguments ?? {});
      const answer = await forPart({ caller: who, isNext: at !== null }, () => (params.name === 'search' ? runRustNextSearch : runRustNextQuery)(config, caller, asked, pinned));
      if (lacksEmbeddings(answer.meta)) unembedded();
      return { ...fitSearch(params.name, answer, asked, at) };
    } catch (e) {
      if (!(e instanceof OperationError)) process.stderr.write(`[gbrain serve] ${params.name} failed: ${(e as Error).message}\n`);
      const error = e instanceof OperationError ? e : opError('internal_error', `${params.name} failed.`, 'Try again. The server log says why it failed.');
      failed = error.message.slice(0, 1000);
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.toJSON()) }] };
    } finally { running--; log?.({ operation: params.name.slice(0, 200), ms: Date.now() - began, error: failed }); }
  });
  return mcp;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** The keys of `gbrain auth create`, for comparing. */
const tokens = (config: GBrainConfig | null) => httpTokens(config).map(({ sha256: hash, member, ...key }) => ({ hash: Buffer.from(hash, 'hex'), caller: member === null ? {} : { member }, key: key as Key }));

async function serveHttp(config: GBrainConfig, port: number): Promise<void> {
  if (tokens(config).length === 0) throw opError('config_error', '`gbrain serve --http` has no key that opens it.', 'Make one for each agent: gbrain auth create, and a name.');
  const log = keepRequestLog();
  const app = express().disable('x-powered-by').set('trust proxy', resolveTrustProxy(process.env.GBRAIN_HTTP_TRUST_PROXY));
  await mountOwner(app, port, log.reads, async () => (await import('./sources.ts')).sourceStates(rustNextConfig(config)));
  app.use(async (req, res) => {
    try {
      // For whoever watches the server. It says nothing about the brain.
      if (req.url === '/health' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', version: VERSION, engine: 'rust-next' })); return; }
      // Read for every request: a token that was taken out of config.json opens nothing from then on.
      const file = loadConfigFileOnly(), known = tokens(file);
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const hash = bearer ? sha256(bearer) : null;
      const token = hash ? known.find(t => timingSafeEqual(t.hash, hash)) : undefined;
      const from = requestCaller(req.ip, req.headers['user-agent']);
      // While config.json can't be read nobody gets in, and no key was taken away.
      if (!token && hash && file) log.addRefused(tokenId(hash.toString('hex')), from);
      if (!token) { res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }).end('{"error":"invalid_token"}'); return; }
      if (req.url?.split('?')[0] !== '/mcp') { res.writeHead(404).end(); return; }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      const hex = token.hash.toString('hex'), key = token.key.name ?? `no-name-${hex.slice(0, 8)}`;
      const add = (call: Omit<Call, 'key' | 'token'>) => log.add({ key, token: tokenId(hex), ...call }, from);
      const mcp = server(config, token.caller, token.key, { log: add, transport: 'http', header: FOR_OTHERS_HEADERS.find(name => name in req.headers), keyed: hex });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void mcp.close(); });
      logProtocolCalls(transport as unknown as Parameters<typeof logProtocolCalls>[0], add);
      await mcp.connect(transport as unknown as Parameters<typeof mcp.connect>[0]);
      await transport.handleRequest(req, res);
    } catch (e) {
      process.stderr.write(`[gbrain serve] request failed: ${(e as Error).message}\n`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  const http = createServer(app);
  await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(port, '127.0.0.1', resolve); });
  process.stderr.write(`[gbrain serve] rust-next engine, http://127.0.0.1:${port}/mcp\n`);
}

/** An engine that opens at once, or a config that can't work, is known by then. Some clients wait only 10 seconds for a server. */
const FIRST_MS = 3000;
/** Until the engine is ready, however long that takes: each try starts the program again. */
const TRY_MS = 3_600_000;
const PAUSE_MS = 10_000;
/** What a tool waits for before it asks the engine. */
let ready = async () => {};

/** Keeps the engine running. If it needs long to start, the server answers meanwhile, and its tools say that they wait for it. */
async function holdWhenReady(engine: RustNextConfig, begin: () => void): Promise<() => void> {
  const first = hold(engine, TRY_MS);
  let letGo = await Promise.race([first, Bun.sleep(FIRST_MS)]);
  if (letGo) { begin(); return letGo; }
  process.stderr.write('[gbrain serve] The rust-next engine is still getting this brain ready. Until then the tools say so.\n');
  let isOpen = true, failure: OperationError | null = null;
  const held = (async () => {
    for (let now = first; isOpen; now = hold(engine, TRY_MS)) {
      try {
        letGo = await now;
        if (!isOpen) return letGo();
        ready = async () => {};
        return begin();
      } catch (e) {
        failure = (e as OperationError).code === 'rust_engine_starting' ? null : e as OperationError;
        if (failure) process.stderr.write(`[gbrain serve] ${failure.message}\n`);
      }
      await Bun.sleep(PAUSE_MS);
    }
  })();
  ready = async () => {
    if (failure) throw failure;
    await Promise.race([held, Bun.sleep(START_MS).then(() => { throw failure ?? stillStarting(); })]);
  };
  return () => { isOpen = false; letGo?.(); };
}

/** `--save-to` names the source that saves go to if they name none. `--surface`, `--advertise` and `--fail-fast` change nothing here: every tool is shown, and it never starts half open. */
const VALUED = ['--surface', '--advertise', '--access', '--save-to', '--stdio-member', '--port', '--bind'];
const BARE = ['--http', '--fail-fast'];

export async function runRustNextServe(config: GBrainConfig, args: string[]): Promise<null> {
  redirectStdoutLoggingToStderr();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i]!.split(/=(.*)/s) as [string, string?];
    if (BARE.includes(flag) && inline === undefined) values.set(flag, '');
    else if (VALUED.includes(flag)) values.set(flag, inline ?? args[++i] ?? '');
    else throw rustNextRefusal(`gbrain serve ${flag}`);
  }
  if ((values.get('--bind') ?? '127.0.0.1') !== '127.0.0.1') throw rustNextRefusal('gbrain serve --bind with another address than 127.0.0.1');
  if (!['full', 'read-only'].includes(values.get('--access') ?? 'full')) throw opError('invalid_params', '--access is full or read-only.', 'Correct --access.');
  if (values.has('--http') && (values.has('--access') || values.has('--save-to'))) throw opError('invalid_params', '--access and --save-to are for stdio.', 'Over HTTP, read_only and source of an entry in http_tokens do it.');
  const member = parseStdioMemberFlag(args);
  armsOf(config);
  const pinned = pinnedSource();
  // Each token has a member and a source of its own.
  if (pinned !== undefined && values.has('--http')) throw rustNextRefusal(`\`gbrain serve --http\` for one source (${pinned}, from GBRAIN_SOURCE or .gbrain-source)`);
  const { configureGateway } = await import('../../core/ai/gateway.ts');
  configureGateway((await import('../../core/ai/build-gateway-config.ts')).buildGatewayConfig(config));
  const engine = rustNextConfig(config);
  let stopEmbedding = () => {};
  const letGo = await holdWhenReady(engine, () => {
    const embedding = keepEmbedded(config, () => current(config));
    [unembedded, stopEmbedding] = [embedding.wake, embedding.close];
  });
  const hooks = answerHooks(() => current(config), () => ready());
  try { const { says, late } = aboutBackups(config, rustNextConfig(config).dir); if (late) process.stderr.write(`[gbrain serve] ${says}\n`); } catch (e) { process.stderr.write(`[gbrain serve] ${(e as Error).message}\n`); }
  const apps = notCollectedOnRust();
  if (apps) process.stderr.write(`[gbrain serve] ${apps}\n`);
  const onePassword = startOnePasswordSchedule({ log: line => { process.stderr.write(`[gbrain serve] ${line}\n`); } });
  const release = () => { onePassword.stop(); hooks.close(); stopEmbedding(); letGo(); };

  if (values.has('--http')) {
    if (values.has('--stdio-member')) throw opError('invalid_params', '--stdio-member is for stdio.', 'Over HTTP the token names the member: see http_tokens in config.json.');
    const port = Number(values.get('--port') ?? 3131);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw opError('invalid_params', '--port must be from 1 to 65535.', 'Correct --port.');
    await serveHttp(config, port);
    // As on the other engines: sign-ins that were saved before encryption are encrypted in the background.
    void import('../../core/connectors/sign-in-custody.ts').then(m => m.tendSignIns()).catch(() => { /* silent-read-ok: doctor names what is still readable */ });
    await new Promise<void>(resolve => { for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => resolve()); });
    release();
    process.exit(0);
  }

  const mcp = server(config, member === undefined ? {} : { member }, { source: values.get('--save-to') ?? pinned, read_only: values.get('--access') === 'read-only' }, { transport: 'stdio', pinned });
  let closing = false;
  const mcpStdio = process.env.MCP_STDIO === '1';
  const triggers = installStdioShutdownTriggers({
    stdin: process.stdin, signals: process, exit: code => process.exit(code), log: line => { process.stderr.write(`${line}\n`); }, getParentPid: readLiveParentPid,
    setInterval: (f: () => void, ms: number) => setInterval(f, ms), clearInterval: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>), probeWatchdog: probeWatchdogAvailable,
  }, {
    beginShutdown: () => {
      if (closing) return;
      closing = true;
      triggers.stopWatchdog();
      release();
      void mcp.close().catch(() => {}).finally(() => exitAfterStdoutDrains()(0));
    },
    isShuttingDown: () => closing, pendingRpcs: () => running, eofDrainMs: resolveEofDrainMs(), mcpStdio,
  });
  mcp.onclose = () => triggers.drainThenShutdown('transport-close');
  await mcp.connect(mcpStdioTransport());
  return null;
}
