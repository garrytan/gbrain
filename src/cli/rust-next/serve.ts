/**
 * `gbrain serve` on the opt-in Rust engine: `query`, `search`, `recall` and the commands in save.ts, over stdio or HTTP. The caller comes from how the server was started
 * (`--stdio-member`) or from the connection's token, never from a request. A caller nobody named is the owner's own agent on this machine: it reads
 * and writes what isn't private.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import { redirectStdoutLoggingToStderr } from '../../core/console-prefix.ts';
import { parseStdioMemberFlag } from '../../core/stdio-member-flag.ts';
import { exitAfterStdoutDrains, installStdioShutdownTriggers, mcpStdioTransport, probeWatchdogAvailable, readLiveParentPid, resolveEofDrainMs } from '../../mcp/stdio-lifecycle.ts';
import { VERSION } from '../../version.ts';
import { hold, rustNextConfig, START_MS, stillStarting, type RustNextConfig } from './client.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { keepEmbedded, lacksEmbeddings } from './embed.ts';
import { commandTools, isCommand, isRead, runRustNextCommand, type Key } from './save.ts';
import { armsOf, noticesOf, pinnedSource, runRustNextQuery, runRustNextSearch, type Caller } from './query.ts';
import { runRustNextRecall } from './recall.ts';

const INSTRUCTIONS = 'Ask `query` before answering from memory, and `recall` for what is known about a person or thing and what the user said before. Every result of query and search cites its page and revision. A block that starts with [gbrain degraded: means that results may be missing: say so instead of saying there is nothing. It takes the words as they are: pass types and dates as arguments, and search again with other words, or a name you found, if the first results don\'t answer. The list_coverage notice says how many pages have those types and dates. Save what the user asks you to remember, and say in which source it is.';
const SOURCES = {
  source_id: { type: 'string', description: 'Only this source. __all__: every one you can read.' },
  source_ids: { type: 'array', items: { type: 'string' }, description: 'Only these sources.' },
};
const FOUND = {
  offset: { type: 'integer', description: 'Results to skip.' },
  types: { type: 'array', items: { type: 'string' }, description: 'Only pages of these types.' },
  since: { type: 'string', description: 'Only pages about this day or later: YYYY-MM-DD or 7d/2w/1y. Turn "last year" into since and until.' },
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
    ...SOURCES,
  }),
];

/** What a harness sends when the answer isn't for the caller alone, in `_meta` or as a header. */
const FOR_OTHERS = ['on_behalf_of', 'room', 'guest'];
const FOR_OTHERS_HEADERS = ['x-gbrain-on-behalf-of', 'x-gbrain-room', 'x-gbrain-guest', 'x-qm-actor', 'x-qm-audience'];

let running = 0;
/** Tells whoever embeds that there may be something to do. */
let unembedded = () => {};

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

function server(config: GBrainConfig, caller: Caller, key: Key, { header, pinned }: { header?: string; pinned?: string }): Server {
  const mcp = new Server({ name: 'gbrain', version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS, ...commandTools(key)] }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    running++;
    try {
      const isSearch = TOOLS.some(t => t.name === params.name);
      if (!isSearch && !isCommand(params.name)) throw rustNextRefusal(`the tool ${params.name}`);
      const others = header ?? FOR_OTHERS.find(name => name in (params._meta ?? {}));
      if (others) throw rustNextRefusal(`a request that names other people or a room (${others})`);
      await ready();
      if (!isSearch) {
        const answer = await runRustNextCommand(config, caller, { program: mcp.getClientVersion()?.name, ...key }, params.name, params.arguments ?? {});
        if (!isRead(params.name)) unembedded();
        return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
      }
      if (params.name === 'recall') {
        const { answer, notices, meta } = await runRustNextRecall(config, caller, params.arguments ?? {}, pinned);
        if (meta && lacksEmbeddings(meta)) unembedded();
        return { content: [JSON.stringify(answer), ...notices].map(text => ({ type: 'text' as const, text })), ...(meta ? { _meta: { retrieval: meta } } : {}) };
      }
      const answer = await (params.name === 'search' ? runRustNextSearch : runRustNextQuery)(config, caller, params.arguments ?? {}, pinned);
      if (lacksEmbeddings(answer.meta)) unembedded();
      return { content: [JSON.stringify(answer.rows), ...noticesOf(answer)].map(text => ({ type: 'text' as const, text })), _meta: { retrieval: answer.meta } };
    } catch (e) {
      if (!(e instanceof OperationError)) process.stderr.write(`[gbrain serve] ${params.name} failed: ${(e as Error).message}\n`);
      const error = e instanceof OperationError ? e : opError('internal_error', `${params.name} failed.`, 'Try again. The server log says why it failed.');
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.toJSON()) }] };
    } finally { running--; }
  });
  return mcp;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** `http_tokens` in config.json: the SHA-256 of each token, the one member it belongs to, and if the owner likes a name for it, the source it writes to and that it only reads. */
function tokens(config: GBrainConfig): Array<{ hash: Buffer; member: string; key: Key }> {
  const given = (config as { http_tokens?: unknown }).http_tokens;
  const list = (Array.isArray(given) ? given : []) as Array<{ sha256?: unknown; member?: unknown; name?: unknown; source?: unknown; read_only?: unknown }>;
  if (list.length === 0) throw opError('config_error', '`gbrain serve --http` needs http_tokens on a rust-next brain.', 'Add one entry for each token to http_tokens in config.json: its SHA-256 in sha256, and a member\'s id in member.');
  return list.map(t => {
    if (typeof t.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(t.sha256) || typeof t.member !== 'string' || !t.member) throw opError('config_error', 'An entry of http_tokens isn\'t {"sha256", "member"}.', 'Correct http_tokens in config.json.');
    const { name, source, read_only, sha256: _hash, member: _member, ...other } = t;
    // A misspelled read_only would leave the key able to save.
    if (Object.keys(other).length > 0) throw opError('config_error', `An entry of http_tokens has ${Object.keys(other).join(', ')}. It takes sha256, member, name, source and read_only.`, 'Correct http_tokens in config.json.');
    if ([name, source].some(v => v !== undefined && typeof v !== 'string') || (read_only !== undefined && typeof read_only !== 'boolean')) throw opError('config_error', 'name and source of an entry in http_tokens are text, and read_only is true or false.', 'Correct http_tokens in config.json.');
    return { hash: Buffer.from(t.sha256, 'hex'), member: t.member, key: { name, source, read_only } as Key };
  });
}

async function serveHttp(config: GBrainConfig, port: number): Promise<void> {
  tokens(config);
  const http = createServer(async (req, res) => {
    try {
      // Read for every request: a token that was taken out of config.json opens nothing from then on.
      const known = tokens(loadConfigFileOnly() ?? {} as GBrainConfig);
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const hash = bearer ? sha256(bearer) : null;
      const token = hash ? known.find(t => timingSafeEqual(t.hash, hash)) : undefined;
      if (!token) { res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }).end('{"error":"invalid_token"}'); return; }
      if (req.url?.split('?')[0] !== '/mcp') { res.writeHead(404).end(); return; }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      const mcp = server(config, { member: token.member }, token.key, { header: FOR_OTHERS_HEADERS.find(name => name in req.headers) });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport as unknown as Parameters<typeof mcp.connect>[0]);
      await transport.handleRequest(req, res);
    } catch (e) {
      process.stderr.write(`[gbrain serve] request failed: ${(e as Error).message}\n`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(port, '127.0.0.1', resolve); });
  process.stderr.write(`[gbrain serve] rust-next engine, http://127.0.0.1:${port}/mcp\n`);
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
    const embedding = keepEmbedded(config);
    [unembedded, stopEmbedding] = [embedding.wake, embedding.close];
  });
  const release = () => { stopEmbedding(); letGo(); };

  if (values.has('--http')) {
    if (values.has('--stdio-member')) throw opError('invalid_params', '--stdio-member is for stdio.', 'Over HTTP the token names the member: see http_tokens in config.json.');
    const port = Number(values.get('--port') ?? 3131);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw opError('invalid_params', '--port must be from 1 to 65535.', 'Correct --port.');
    await serveHttp(config, port);
    await new Promise<void>(resolve => { for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => resolve()); });
    release();
    process.exit(0);
  }

  const mcp = server(config, member === undefined ? {} : { member }, { source: values.get('--save-to') ?? pinned, read_only: values.get('--access') === 'read-only' }, { pinned });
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
