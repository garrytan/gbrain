/**
 * Baseline for GBrain Connect: one made-up read-only tracker reached by two
 * clients in three ways: directly, through Docker's MCP Gateway, and through
 * src/service-connect. Everything runs on loopback with made-up data, in a
 * throwaway home folder.
 *
 *   bun scripts/bench/service-connect-baseline.ts [--docker-mcp <path to docker-mcp>] [--runs 5] [--calls 20]
 *
 * Without --docker-mcp the Docker rows are skipped and say so.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { encoding_for_model } from '@dqbd/tiktoken';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { FileVaultBackend } from '../../src/core/creds/vault.ts';
import { startTracker, TRACKER_TOKEN } from '../../test/fixtures/service-connect/tracker.ts';

const { values } = parseArgs({ options: { 'docker-mcp': { type: 'string' }, runs: { type: 'string', default: '5' }, calls: { type: 'string', default: '20' } } });
const RUNS = Number(values.runs);
const CALLS = Number(values.calls);
const CLI = join(import.meta.dir, '..', '..', 'src', 'cli.ts');
const CLIENTS = { 'claude-code': ['list_issues', 'get_issue'], codex: ['list_issues'] } as const;
type ClientId = keyof typeof CLIENTS;

const home = mkdtempSync(join(tmpdir(), 'service-connect-bench-'));
const tracker = startTracker();
const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
const dockerSecrets = join(home, 'docker-secrets.env');
const env = { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, DOCKER_MCP_IN_CONTAINER: '1', DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: '1' };

async function saveSecret(): Promise<void> {
  await vault.put({ id: 'tracker:work', provider: 'tracker', kind: 'bearer', client_ref: 'byo', secret: { token: TRACKER_TOKEN }, meta: { account: 'work', connected_at: new Date().toISOString(), service_login: { service_url: tracker.url } } });
  writeFileSync(dockerSecrets, `tracker.token=${TRACKER_TOKEN}\n`, { mode: 0o600 });
}
async function removeSecret(): Promise<void> {
  await vault.delete('tracker:work');
  writeFileSync(dockerSecrets, '');
}

mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
mkdirSync(join(home, '.docker', 'mcp', 'catalogs'), { recursive: true });
await saveSecret();
writeFileSync(join(home, '.gbrain', 'services.json'), JSON.stringify({ version: 1, services: [{ name: 'tracker', url: tracker.url }],
  grants: Object.entries(CLIENTS).map(([client, tools]) => ({ user: 'alice-example', brain: 'host', client, service: 'tracker', account: 'work', tools })) }), { mode: 0o600 });
writeFileSync(join(home, '.docker', 'mcp', 'catalogs', 'tracker.yaml'), `registry:
  tracker:
    title: Made-up tracker
    description: Made-up tracker
    type: remote
    remote:
      transport_type: streamable-http
      url: ${tracker.url}
      headers:
        Authorization: "Bearer \${TRACKER_TOKEN}"
    secrets:
      - name: tracker.token
        env: TRACKER_TOKEN
`);

interface Route {
  name: string;
  /** What an owner does by hand today, in this script's own setup. */
  setup: { firstClient: string[]; nextClient: string[]; secretCopies: string };
  prefix: string;
  transport(client: ClientId): StdioClientTransport | StreamableHTTPClientTransport;
}
const stdio = (command: string, args: string[]) => new StdioClientTransport({ command, args, env, stderr: 'ignore' });
const ROUTES: Route[] = [
  { name: 'direct', prefix: '',
    setup: { firstClient: ['add the server and its key to the client'], nextClient: ['add the server and its key to the client'], secretCopies: 'one per client' },
    transport: () => new StreamableHTTPClientTransport(new URL(tracker.url), { requestInit: { headers: { Authorization: `Bearer ${TRACKER_TOKEN}` } } }) },
  ...(values['docker-mcp'] ? [{ name: 'docker-gateway', prefix: '',
    setup: { firstClient: ['install docker-mcp', 'write the catalog entry', 'save the key for Docker', 'add the gateway to the client with its tool list'], nextClient: ['add the gateway to the client with its tool list'], secretCopies: 'one, in Docker’s store' },
    transport: (c: ClientId) => stdio(values['docker-mcp']!, ['gateway', 'run', '--catalog', 'tracker.yaml', '--servers', 'tracker', '--secrets', dockerSecrets, ...CLIENTS[c].flatMap(t => ['--tools', t])]) }] : []),
  { name: 'gbrain-connect', prefix: 'tracker__',
    setup: { firstClient: ['save the key with gbrain services login --key-stdin', 'write the service and grant', 'add the server to the client'], nextClient: ['write the grant', 'add the server to the client'], secretCopies: 'one, in GBrain’s vault' },
    transport: c => stdio(process.execPath, [CLI, 'services', 'serve', '--user', 'alice-example', '--brain', 'host', '--client', c]) },
];

const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return Number(s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(1)); };
const tokens = encoding_for_model('gpt-4o');
const works = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  try { return (await c.callTool({ name, arguments: args })).isError !== true; } catch { return false; }
};

const report: Array<Record<string, unknown>> = [];
for (const route of ROUTES) {
  const ready: number[] = [];
  const call: number[] = [];
  let ok = 0;
  let tried = 0;
  let toolTokens = 0;
  for (let run = 0; run < RUNS; run++) for (const id of Object.keys(CLIENTS) as ClientId[]) {
    const client = new Client({ name: id, version: '0.0.0' });
    const t0 = performance.now();
    await client.connect(route.transport(id));
    const { tools } = await client.listTools();
    ready.push(performance.now() - t0);
    if (id === 'claude-code') toolTokens = tokens.encode(JSON.stringify(tools)).length;
    for (let i = 0; i < CALLS; i++) {
      const t1 = performance.now();
      tried++;
      if (await works(client, `${route.prefix}list_issues`, { state: 'open' })) ok++;
      call.push(performance.now() - t1);
    }
    await client.close();
  }

  const codex = new Client({ name: 'codex', version: '0.0.0' });
  await codex.connect(route.transport('codex'));
  await codex.listTools();
  const limitedToItsTools = !(await works(codex, `${route.prefix}get_issue`, { id: 'DEMO-1' }));
  tracker.setMode('drop_after_call');
  const before = tracker.calls.length;
  await works(codex, `${route.prefix}list_issues`);
  const sendsWhenAnswerIsLost = tracker.calls.length - before;
  tracker.setMode('ok');
  await codex.close();

  const running = new Client({ name: 'codex', version: '0.0.0' });
  await running.connect(route.transport('codex'));
  const workedBefore = await works(running, `${route.prefix}list_issues`);
  await removeSecret();
  const stopsWhenKeyIsRemoved = workedBefore && !(await works(running, `${route.prefix}list_issues`));
  await saveSecret();
  await running.close();

  report.push({ route: route.name, setup_first_client: route.setup.firstClient.length, setup_next_client: route.setup.nextClient.length, secret_copies: route.setup.secretCopies,
    ok: `${ok}/${tried}`, ready_ms_p50: quantile(ready, 0.5), call_ms_p50: quantile(call, 0.5), call_ms_p95: quantile(call, 0.95), tool_list_tokens: toolTokens,
    limited_to_its_tools: limitedToItsTools, sends_when_answer_is_lost: sendsWhenAnswerIsLost, running_client_stops_when_key_removed: stopsWhenKeyIsRemoved });
}
if (!values['docker-mcp']) report.push({ route: 'docker-gateway', skipped: 'pass --docker-mcp to measure it' });
console.log(JSON.stringify({ runs_per_client: RUNS, calls_per_run: CALLS, results: report }, null, 2));
await tracker.stop();
rmSync(home, { recursive: true, force: true });
process.exit(0);
