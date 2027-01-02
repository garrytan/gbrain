import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freePortBelowEphemeralRange } from './free-port.ts';
import { pumpText, waitForText } from './stream-text.ts';

const root = resolve(import.meta.dir, '..', '..');
export const SUMMARY_CANARY = 'size-limit-summary-canary';
export const LEFT_OVERSIZED = 'byte-triggered compaction left oversized history';

/** About 400 KB without repetition: OpenClaw 2026.12.x stops a model that repeats itself. */
const longReply = (call: number) => Array.from({ length: 6_000 }, (_, i) => createHash('sha256').update(`${call}:${i}`).digest('hex')).join(' ');

type WireMessage = { role: string; content: unknown };
export interface SizeLimitRun {
  /** The first history message of the last request of each turn. */
  firstMessages: string[];
  /** Characters of history sent with the last request of each turn. */
  sentChars: number[];
  /** Summaries in the stored transcript. */
  storedSummaries: string[];
  /** Whether the plugin's own `unfold` tool was offered to the model on every turn. */
  unfoldOffered: boolean;
  gatewayLog: string;
}

/**
 * Talks to a real OpenClaw gateway with the shipped plugin and a 2 MB
 * `maxActiveTranscriptBytes`. Every turn reads a file and gets a reply of about
 * 400 KB from a loopback provider, so the chat passes the limit after five turns.
 */
export async function runChatPastSizeLimit(host: string, opts: { agent: string; plugin?: Record<string, unknown>; turns: number }): Promise<SizeLimitRun> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-openclaw-size-limit-'));
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'build.txt'), Array.from({ length: 400 }, (_, i) => `build step ${i} finished without a warning`).join('\n'));
  const chat: WireMessage[][] = [];
  let unfoldOffered = true;
  let calls = 0;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (!body || !request.complete) return void response.writeHead(400).end();
    const payload = JSON.parse(body) as { messages: WireMessage[]; tools?: Array<{ function?: { name?: string } }> };
    calls += 1;
    const base = { id: `fixture-${calls}`, object: 'chat.completion.chunk', created: 1, model: 'fixture' };
    const isChat = payload.tools?.some((tool) => tool.function?.name === 'read') === true;
    let delta: Record<string, unknown>;
    let finish = 'stop';
    if (!isChat) {
      delta = { role: 'assistant', content: `## Goal\n${SUMMARY_CANARY}: the build notes were read and answered.` };
    } else {
      chat.push(payload.messages);
      unfoldOffered &&= payload.tools!.some((tool) => tool.function?.name === 'unfold');
      if (payload.messages.at(-1)?.role === 'tool') {
        delta = { role: 'assistant', content: longReply(calls) };
      } else {
        delta = { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'build.txt' }) } }] };
        finish = 'tool_calls';
      }
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}`,
      'data: [DONE]',
      '',
    ].join('\n\n'));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  const slim = join(root, 'plugins', 'gbrain-context-engine');
  const id = JSON.parse(readFileSync(join(slim, 'openclaw.plugin.json'), 'utf8')).id as string;
  const configPath = join(dir, 'openclaw.json');
  const stateDir = join(dir, '.openclaw');
  const gatewayPort = await freePortBelowEphemeralRange();
  const env = { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, GBRAIN_HOME: dir, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: stateDir };
  writeFileSync(configPath, JSON.stringify({
    plugins: { allow: [id], load: { paths: [slim] }, entries: { [id]: { enabled: true, config: opts.plugin ?? {} } }, slots: { contextEngine: id, memory: 'none' } },
    agents: {
      ownership: 'explicit',
      defaults: { workspace, model: { primary: 'fixture/fixture' }, skipBootstrap: true, compaction: { maxActiveTranscriptBytes: '2mb', qualityGuard: { enabled: false }, memoryFlush: { enabled: false } } },
      entries: { [opts.agent]: { workspace } },
    },
    tools: { allow: ['read', 'unfold'] },
    gateway: { mode: 'local', port: gatewayPort, bind: 'loopback', auth: { mode: 'none' } },
    update: { checkOnStart: false },
    models: { mode: 'replace', catalogRefresh: { enabled: false }, providers: { fixture: {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'local-fixture',
      models: [{ id: 'fixture', name: 'Fixture', contextWindow: 1_000_000, maxTokens: 8192, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } },
  }));
  const spawn = async (argv: string[]) => {
    const child = Bun.spawn(argv, { env, cwd: workspace, stdout: 'pipe', stderr: 'pipe', timeout: 90_000, killSignal: 'SIGKILL' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`${argv.slice(1, 3).join(' ')} exited ${code}: ${(stderr + stdout).slice(-2000)}`);
    return stdout;
  };
  // Without the plugin OpenClaw writes the summary by itself and every check on it passes.
  const { plugin } = JSON.parse(await spawn([host, 'plugins', 'inspect', id, '--runtime', '--json'])) as { plugin: { contextEngineIds?: string[] } };
  if (!plugin.contextEngineIds?.includes(id)) throw new Error(`OpenClaw did not load the ${id} engine: ${JSON.stringify(plugin)}`);
  const gateway = Bun.spawn([host, 'gateway', 'run'], { env, cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
  const log = pumpText(gateway.stdout);
  const errors = pumpText(gateway.stderr);
  try {
    if (!(await waitForText(log, '[gateway] ready', 60_000))) throw new Error(`gateway did not start: ${log.text}\n${errors.text}`);
    const sessionKey = `agent:${opts.agent}:size-limit`;
    const firstMessages: string[] = [];
    const sentChars: number[] = [];
    for (let turn = 1; turn <= opts.turns; turn += 1) {
      await spawn([host, 'agent', '--agent', opts.agent, '--session-key', sessionKey, '--message', `Turn ${turn}: read build.txt and tell me what changed.`, '--thinking', 'off', '--timeout', '60', '--json']);
      const history = chat.at(-1)!.filter((message) => message.role !== 'system' && message.role !== 'developer');
      firstMessages.push(JSON.stringify(history[0]));
      sentChars.push(JSON.stringify(history).length);
    }
    const sdk = join(realpathSync(host), '..', 'dist', 'plugin-sdk', 'session-transcript-runtime.js');
    const stored = JSON.parse(await spawn(['node', '--input-type=module', '-e', `
      const sdk = await import(${JSON.stringify(sdk)});
      const { DatabaseSync } = await import('node:sqlite');
      const storePath = ${JSON.stringify(join(stateDir, 'agents', opts.agent, 'agent', 'openclaw-agent.sqlite'))};
      const db = new DatabaseSync(storePath, { readOnly: true });
      const row = db.prepare('SELECT current_session_id AS id FROM session_nodes WHERE session_key = ?').get(${JSON.stringify(sessionKey)});
      db.close();
      const events = await sdk.readSessionTranscriptEvents({ agentId: ${JSON.stringify(opts.agent)}, sessionKey: ${JSON.stringify(sessionKey)}, sessionId: row.id, storePath });
      process.stdout.write(JSON.stringify(events.filter((event) => event.type === 'compaction').map((event) => event.summary)));
    `])) as string[];
    return { firstMessages, sentChars, storedSummaries: stored, unfoldOffered, gatewayLog: log.text + errors.text };
  } finally {
    gateway.kill();
    await gateway.exited;
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
}
