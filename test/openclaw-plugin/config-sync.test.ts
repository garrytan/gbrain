import { expect, test } from 'bun:test';
import {
  extractBearerTokenFromEntry, inspectExistingGbrainEntry, parseJson5Safe, syncMcpServerConfig,
} from '../../packages/openclaw-plugin/src/config-sync.js';
import { sha256Hex } from '../../packages/openclaw-plugin/src/state.js';
import type { OpenClawConfigMutateParams, OpenClawPluginRuntime } from '../../packages/openclaw-plugin/src/types.js';

const url = 'http://127.0.0.1:8787/mcp';
const token = 'synthetic-local';
const desired = { url, transport: 'streamable-http', headers: { Authorization: `Bearer ${token}` } };
const owned = { url, tokenSha256: sha256Hex(token) };
const config = (gbrain: unknown) => ({ mcp: { servers: { gbrain } } });

function setup(initial: Record<string, unknown>, raw?: string) {
  const state = { config: initial, commits: 0, calls: [] as OpenClawConfigMutateParams[] };
  const runtime: OpenClawPluginRuntime = {
    config: {
      async mutateConfigFile(params) {
        state.calls.push(params);
        const draft = structuredClone(state.config);
        const snapshot = { raw: raw ?? JSON.stringify(state.config) };
        const next = await params.mutate(draft, { snapshot });
        state.config = next ?? draft;
        state.commits++;
        return { config: state.config, snapshot };
      },
    },
  };
  const opts = { runtime, mcpUrl: url, bearerToken: token, expectedOwnership: null };
  return { state, opts };
}

test('writes exactly the streamable HTTP schema via source mutation, then skips commit on re-entry', async () => {
  const other = { command: 'other' };
  const initial = { keep: true, mcp: { setting: 1, servers: { other } } };
  const { state, opts } = setup(initial);
  expect(await syncMcpServerConfig(opts)).toEqual({ action: 'written', url });
  expect(state.calls[0]).toMatchObject({
    base: 'source', afterWrite: { mode: 'auto', changePath: 'mcp.servers.gbrain', note: 'gbrain plugin mcp server sync' },
  });
  expect(state.config).toEqual({ keep: true, mcp: { setting: 1, servers: { other, gbrain: desired } } });
  state.commits = 0;
  expect(await syncMcpServerConfig(opts)).toEqual({ action: 'unchanged', url });
  expect(state.commits).toBe(0);
});

test('JSON5 tolerates quoted comment markers, escaped strings, arrays, comments and trailing commas', () => {
  const raw = String.raw`{/*x*/ $include: 'file', url: "http://example.test/}", // comment
    array: ['it\'s', '"/* */"', { trailing: true, }, ], }`;
  expect(parseJson5Safe(raw)).toEqual({ ok: true, value: {
    $include: 'file', url: 'http://example.test/}', array: ["it's", '"/* */"', { trailing: true }],
  } });
  for (const invalid of ['[]', '/*', '{x:}', '{key:undefined}', '{a:1,,}', '{} extra', '{a:1,a:2}', '{a:"unterminated}']) {
    expect(parseJson5Safe(invalid).ok).toBe(false);
  }
});

for (const [name, initial, reason] of [
  ['hosted', config({ url: 'https://gbrain.io/mcp' }), 'remote'],
  ['oauth', config({ ...desired, auth: 'oauth' }), 'remote'],
  ['root include', { $include: 'file' }, 'include'],
  ['MCP include', { mcp: { $include: 'file' } }, 'include'],
  ['servers include', { mcp: { servers: { $include: 'file' } } }, 'include'],
  ['server include', config({ $include: 'file' }), 'include'],
  ['other command', config({ command: 'other' }), 'custom'],
  ['unowned loopback', config({ ...desired, headers: { Authorization: 'Bearer other' } }), 'custom'],
  ['malformed container', { mcp: { servers: [] } }, 'custom'],
] as const) {
  test(`preserves ${name} in both source and draft with no commit`, async () => {
    for (const { state, opts } of [setup(initial, '{}'), setup({}, JSON.stringify(initial))]) {
      expect(await syncMcpServerConfig(opts)).toMatchObject({ action: 'preserved', reason });
      expect(state.commits).toBe(0);
    }
  });
}

test('preserves stdio and distinguishes a local GBrain command', async () => {
  for (const command of ['gbrain', '/bin/gbrain']) {
    const { state, opts } = setup(config({ command, args: ['serve'] }));
    expect(await syncMcpServerConfig(opts)).toMatchObject({ action: 'preserved', reason: 'custom', isLocalStdio: true });
    expect(state.commits).toBe(0);
  }
});

test('raw template survives even when the draft is already resolved to the desired value', async () => {
  const raw = "{mcp:{servers:{gbrain:{url:'http://localhost/mcp', headers:{authorization:'Bearer ${GBRAIN_TOKEN}',},},},},}";
  const { state, opts } = setup(config(desired), raw);
  expect(await syncMcpServerConfig({ ...opts, expectedOwnership: owned })).toMatchObject({ action: 'preserved', reason: 'env_template' });
  expect(state.commits).toBe(0);
});

test('unparseable raw config fails closed without exposing input', async () => {
  const { state, opts } = setup({}, `{unreadable: ${token}`);
  const result = await syncMcpServerConfig(opts);
  expect(result).toMatchObject({ action: 'preserved', reason: 'parse_error' });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(state.commits).toBe(0);
});

test('only a matching prior URL and digest allow rotation while preserving user-added fields and extra headers', async () => {
  const entry = { ...desired, headers: { authorization: `Bearer ${token}`, 'X-Custom': 'keep-me' }, extra: true };
  expect(extractBearerTokenFromEntry(entry)).toBe(token);
  expect(inspectExistingGbrainEntry(JSON.stringify(config(entry)), owned)).toMatchObject({ kind: 'owned', token });
  const { state, opts } = setup(config(entry));
  const mcpUrl = 'http://127.0.0.1:9999/mcp';
  const rotation = { ...opts, mcpUrl, bearerToken: 'new-value' };
  for (const mismatch of [{ ...owned, url: mcpUrl }, { ...owned, tokenSha256: sha256Hex('other') }]) {
    expect(await syncMcpServerConfig({ ...rotation, expectedOwnership: mismatch })).toMatchObject({ action: 'preserved' });
  }
  expect(state.commits).toBe(0);
  expect(await syncMcpServerConfig({ ...rotation, expectedOwnership: owned })).toEqual({ action: 'written', url: mcpUrl });
  expect(state.config).toEqual(config({
    ...desired,
    extra: true,
    url: mcpUrl,
    headers: { 'X-Custom': 'keep-me', Authorization: 'Bearer new-value' },
  }));
});

test('restart skips config commit when managed fields match even if user added extra fields or headers', async () => {
  const customized = {
    ...desired,
    timeoutMs: 30000,
    headers: { Authorization: `Bearer ${token}`, 'X-Trace': 'abc' },
  };
  const { state, opts } = setup(config(customized));
  expect(await syncMcpServerConfig({ ...opts, expectedOwnership: owned })).toEqual({ action: 'unchanged', url: desired.url });
  expect(state.commits).toBe(0);
  expect(state.config).toEqual(config(customized));
});

test('missing mutation API returns an actionable upgrade result', async () => {
  const { opts } = setup({});
  expect(await syncMcpServerConfig({ ...opts, runtime: undefined })).toMatchObject({ action: 'unsupported_runtime' });
});
