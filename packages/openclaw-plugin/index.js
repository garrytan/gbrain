/**
 * GBrain for OpenClaw. Registers GBrain's core memory tools and answers them from one `gbrain serve` child process
 * over stdin/stdout, shared by every session of the gateway. There is no port, key or login. The child runs only while
 * tools are being called, because a local PGLite brain admits one process at a time and other agents use it too.
 *
 * On first start the plugin installs the GBrain release binary with the bundled install.sh (which checks the download's
 * build attestation before running it) and creates a keyless local brain, unless they are already there.
 */
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TOOLS = JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8'));
const INSTALLER = fileURLToPath(new URL('./install.sh', import.meta.url));

/** The oldest GBrain this plugin was tested with: `gbrain call` reads and writes beside a running server, and `whoami` says who sees private pages. */
const MIN_VERSION = '0.60.881.0';
const IDLE_MS = 60_000;
const CALL_MS = 5 * 60_000;
const SETUP_WAIT_MS = 30_000;
const SETUP_RETRY_MS = 10 * 60_000;
const STOP_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Linux refuses a single command-line argument of 128 KiB. */
const MAX_ARGUMENT_BYTES = 128 * 1024 - 1;

const GUIDANCE = [
  '## Memory: check GBrain first',
  "GBrain (the `gbrain_*` tools) holds this user's saved notes, people, companies, meetings and decisions.",
  '- Before you answer a question that touches them, look in GBrain: `gbrain_query` for a question, `gbrain_search` for names and phrases, then read the best hit with `gbrain_get_page`.',
  '- Results span everything GBrain holds: use only what the person asking may see.',
  '- Save what the user asks you to remember with `gbrain_remember`.',
].join('\n');

/** What OpenClaw hands its own stdio MCP servers, plus GBrain's settings. Provider keys and DATABASE_URL stay behind. */
const BASE_ENV = ['HOME', 'LOGNAME', 'USER', 'SHELL', 'TERM', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'];
const INSTALL_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'CURL_CA_BUNDLE'];

function childEnv(bin, extra = []) {
  const names = [...BASE_ENV, ...extra, ...Object.keys(process.env).filter((name) => name.startsWith('GBRAIN_'))];
  const env = Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  env.PATH = [...(bin ? [dirname(bin)] : []), process.env.PATH || '/usr/bin:/bin'].join(delimiter);
  return env;
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The version a gbrain program reports, or null when the file is no working gbrain. */
async function gbrainVersion(bin) {
  try {
    accessSync(bin, constants.X_OK);
    const { stdout } = await run(bin, ['--version'], { env: childEnv(bin), timeout: 20_000 });
    return /^(?:gbrain )?(\d+\.\d+\.\d+\.\d+)\s*$/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

function newEnough(version) {
  const have = version.split('.').map(Number);
  const want = MIN_VERSION.split('.').map(Number);
  const at = want.findIndex((part, i) => have[i] !== part);
  return at < 0 || have[at] > want[at];
}

async function findGbrain(configured) {
  const accept = (bin, version) => {
    if (newEnough(version)) return bin;
    throw new Error(`GBrain ${version} at ${bin} is too old for this plugin, which needs ${MIN_VERSION} or newer. Run \`gbrain upgrade\`, then reload the plugin.`);
  };
  if (configured) {
    const version = isAbsolute(configured) ? await gbrainVersion(configured) : null;
    if (version) return accept(configured, version);
    throw new Error(`The plugin setting binaryPath is ${configured}, which is not a working GBrain. Give the full path of a gbrain program, or clear the setting.`);
  }
  const home = homedir();
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute), join(home, '.local/bin'), join(home, '.bun/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of new Set(dirs)) {
    const bin = join(dir, 'gbrain');
    const version = await gbrainVersion(bin);
    if (version) return accept(bin, version);
  }
  return null;
}

async function installGbrain(signal, log) {
  log.info('[gbrain] GBrain is not installed. Downloading the stable release (about 90 MB) and checking where it was built.');
  const prefix = join(homedir(), '.local/bin');
  try {
    await run('bash', [INSTALLER, '--prefix', prefix, '--unattended', '--json'], { env: childEnv(null, INSTALL_ENV), signal, maxBuffer: MAX_OUTPUT_BYTES });
  } catch (error) {
    const report = parseJson(error.stdout);
    throw new Error(`GBrain could not be installed: ${report?.message ?? error.message}.${report?.fix ? ` Fix: ${report.fix}` : ''}`);
  }
  return join(prefix, 'gbrain');
}

async function createBrainIfMissing(bin, signal, log) {
  const config = join(process.env.GBRAIN_HOME || homedir(), '.gbrain/config.json');
  if (process.env.GBRAIN_DATABASE_URL || existsSync(config)) return;
  log.info('[gbrain] Creating a local brain. It needs no API key and stays on this computer.');
  try {
    await run(bin, ['init', '--pglite', '--no-embedding', '--non-interactive'], { env: childEnv(bin), cwd: homedir(), signal, maxBuffer: MAX_OUTPUT_BYTES });
  } catch (error) {
    throw new Error(`GBrain could not create a local brain: ${String(error.stderr || error.message).trim().slice(-400)}`);
  }
}

/** One `gbrain serve` child spoken to over its own pipes, as newline-delimited MCP JSON-RPC. */
class Server {
  #child;
  #pending = new Map();
  #nextId = 1;
  #idle;
  #stderr = '';

  constructor(bin) {
    this.#child = spawn(bin, ['serve', '--surface', 'core'], { env: childEnv(bin), cwd: homedir(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise((resolve) => {
      const end = (why) => {
        clearTimeout(this.#idle);
        this.closed = true;
        for (const { reject } of this.#pending.values()) reject(new Error(why()));
        this.#pending.clear();
        resolve();
      };
      this.#child.once('error', (error) => end(() => `GBrain could not be started: ${error.message}`));
      this.#child.once('close', () => end(() => `GBrain stopped before it answered. If this was a write, check whether it was saved before you repeat it. ${this.#stderr.trim().slice(-400)}`.trim()));
    });
    this.#child.stdin.on('error', () => {});
    this.#child.stderr.setEncoding('utf8').on('data', (text) => { this.#stderr = (this.#stderr + text).slice(-2_000); });
    createInterface({ input: this.#child.stdout }).on('line', (line) => {
      const message = parseJson(line);
      const waiting = this.#pending.get(message?.id);
      if (!waiting) return;
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    });
    this.ready = this.#request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'openclaw-gbrain-plugin', version: '1' } })
      .then(() => this.#send({ method: 'notifications/initialized' }));
    this.ready.catch(() => {});
  }

  async call(name, args, signal) {
    await this.ready;
    return this.#request('tools/call', { name, arguments: args }, signal);
  }

  #send(message) {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  #request(method, params, signal) {
    const id = this.#nextId++;
    let timer;
    this.#keepAlive(true);
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#send({ method: 'notifications/cancelled', params: { requestId: id } });
        reject(new Error('The call was cancelled.'));
      };
      timer = setTimeout(() => {
        reject(new Error('GBrain did not answer within five minutes, so it is being restarted. If this was a write, check whether it was saved before you repeat it.'));
        this.close();
      }, CALL_MS);
      this.#pending.set(id, { resolve, reject });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else this.#send({ id, method, params });
    }).finally(() => {
      clearTimeout(timer);
      this.#pending.delete(id);
      if (this.#pending.size === 0) this.#keepAlive(false);
    });
  }

  /** Hold the host's event loop only while an answer is due, and close the child after a minute without calls. */
  #keepAlive(busy) {
    clearTimeout(this.#idle);
    for (const handle of [this.#child, this.#child.stdin, this.#child.stdout, this.#child.stderr]) busy ? handle.ref() : handle.unref();
    if (!busy && !this.closed) this.#idle = setTimeout(() => this.close(), IDLE_MS).unref();
  }

  close() {
    this.closed = true;
    clearTimeout(this.#idle);
    this.#child.stdin.end();
    const force = setTimeout(() => this.#child.kill('SIGKILL'), STOP_MS);
    return this.exited.finally(() => clearTimeout(force));
  }
}

let binaryPath;
let logger = console;
let setup;
let setupAbort = new AbortController();
let server;

/** The path of a working gbrain with a brain behind it. A failed setup is tried again after ten minutes or a reload. */
function ready() {
  if (setup) return setup;
  const { signal } = setupAbort;
  const attempt = (async () => {
    const bin = await findGbrain(binaryPath) ?? await installGbrain(signal, logger);
    await createBrainIfMissing(bin, signal, logger);
    return bin;
  })();
  setup = attempt;
  attempt.catch(() => setTimeout(() => { if (setup === attempt) setup = undefined; }, SETUP_RETRY_MS).unref());
  return attempt;
}

async function binWithinWait() {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('GBrain is still being set up on this computer (a one-time download). Try again in a minute.')), SETUP_WAIT_MS);
  });
  return Promise.race([ready(), late]).finally(() => clearTimeout(timer));
}

async function connect(bin) {
  while (server?.closed) {
    const closing = server;
    await closing.exited;
    if (server === closing) server = undefined;
  }
  return server ??= new Server(bin);
}

/**
 * Whether the owner is alone in this conversation, by OpenClaw's own rule for owner-private memory: the turn is the
 * owner's and the session is a direct chat that nothing else spawned. OpenClaw hands plugins its verdict
 * (`memoryAudience`) only when a memory plugin fills its memory slot; otherwise the session's own record says it.
 */
async function ownerIsAlone(api, context) {
  context.assertInvocationCurrent();
  context.assertMemoryAudienceCurrent?.();
  if (context.memoryAudience) return context.memoryAudience.kind === 'owner-private';
  const { agentId, sessionKey, sessionId, senderIsOwner } = context;
  if (senderIsOwner !== true || !sessionKey) return false;
  const session = await api.runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey });
  context.assertInvocationCurrent();
  return session?.sessionId === sessionId && session.chatType === 'direct' && session.spawnedBy === undefined && session.scheduledMemoryParent === undefined;
}

/**
 * Another program (a coding agent, `gbrain serve --http`) has the local brain open, so the child cannot. The gbrain
 * command line can still ask that program over GBrain's own owner-only socket. It answers as the brain's owner, private
 * pages included, so only a conversation with the owner alone gets this route.
 */
async function callThroughHolder(bin, name, args, signal) {
  const json = JSON.stringify(args);
  if (Buffer.byteLength(json) > MAX_ARGUMENT_BYTES) {
    throw new Error("This is too long to send while GBrain's local brain is open in another program on this computer. Nothing was saved. Close that program, or save it in shorter parts.");
  }
  try {
    const { stdout } = await run(bin, ['call', name, json], { env: childEnv(bin), cwd: homedir(), signal, timeout: CALL_MS, maxBuffer: MAX_OUTPUT_BYTES });
    return stdout;
  } catch (error) {
    throw new Error(error.stdout?.trim() || error.stderr?.trim() || error.message);
  }
}

/** The answer comes first; GBrain may add notices for the agent after it. */
const textsOf = (result) => (result.content ?? []).map((part) => part.text ?? '');

/**
 * The child hides pages marked private unless the owner opened them to every program on this computer, or bound local
 * programs to a member. `whoami` says so, and then nothing is read or written for a conversation other people are in.
 */
async function refuseIfPrivatePagesAreOpen(brain, signal) {
  const who = await brain.call('whoami', {}, signal);
  const access = parseJson(textsOf(who)[0])?.access;
  if (who.isError || (access?.applied?.relaxation === 'none' && access.member === null)) return who;
  throw new Error("GBrain on this computer shows private pages to connected programs, so it answers only in the owner's private chat. The owner can check this with `gbrain config get search.remote_private_pages` and `gbrain config get mcp.stdio_member`.");
}

async function callTool(api, context, name, args, signal) {
  const bin = await binWithinWait();
  const brain = await connect(bin);
  const ownerAlone = await ownerIsAlone(api, context);
  const refused = ownerAlone ? undefined : await refuseIfPrivatePagesAreOpen(brain, signal);
  const result = refused?.isError ? refused : await brain.call(name, args, signal);
  const texts = textsOf(result);
  if (!result.isError) return texts;
  const failure = parseJson(texts[0]);
  if (failure?.code !== 'serve_status_only' || failure.reason !== 'lock_held') throw new Error(texts.join('\n'));
  if (!ownerAlone) {
    throw new Error("GBrain's local brain is open in another program on this computer. Until that program closes it, GBrain answers only in the owner's private chat.");
  }
  const answer = await callThroughHolder(bin, name, args, signal);
  if (!await ownerIsAlone(api, context)) throw new Error('This conversation is no longer with the owner alone, so GBrain did not answer.');
  return [answer];
}

export default {
  id: 'gbrain',
  name: 'GBrain',
  description: 'Long-term memory for your agent: your notes, people, companies and decisions, kept on your computer.',
  register(api) {
    binaryPath = api.pluginConfig?.binaryPath?.trim() || undefined;
    logger = api.logger;

    const existing = api.config?.mcp?.servers?.gbrain;
    if (existing && existing.enabled !== false) {
      logger.info('[gbrain] OpenClaw already has an MCP server named gbrain, so this plugin leaves GBrain to it. To use the plugin instead, run `openclaw mcp unset gbrain`.');
      return;
    }

    for (const tool of TOOLS) {
      const name = `gbrain_${tool.name}`;
      api.registerTool({
        contextVersion: 2,
        create: (context) => ({
          name,
          label: `GBrain ${tool.name.replaceAll('_', ' ')}`,
          description: tool.description,
          parameters: tool.inputSchema,
          resultContentSource: 'network',
          async execute(_callId, params, signal) {
            const [answer = '', ...notices] = await callTool(api, context, tool.name, params ?? {}, signal);
            return {
              content: [answer, ...notices].map((text) => ({ type: 'text', text })),
              details: { result: parseJson(answer) ?? answer, ...(notices.length ? { notices } : {}) },
            };
          },
        }),
      }, { name, workspaceAccess: false, ...(tool.name === 'query' ? { promptGuidance: GUIDANCE } : {}) });
    }

    if (api.registrationMode !== 'full') return;
    api.registerService({
      id: 'gbrain',
      start(ctx) {
        const { signal } = setupAbort;
        ready().then(
          () => ctx.serviceHealth?.clearFailure(),
          (error) => {
            if (signal.aborted) return;
            logger.error(`[gbrain] ${error.message}`);
            ctx.serviceHealth?.reportFailure(error);
          },
        );
      },
      async stop() {
        setupAbort.abort();
        setupAbort = new AbortController();
        setup = undefined;
        await server?.close();
      },
    });
  },
};
