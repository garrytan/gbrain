/**
 * gskills G8: a thin client whose brain answers unknown_tool for known_names (src/cli/known-names-cli.ts
 * knownNamesRemoteError) must say why, so the caller treats names as unchecked instead of reading "no names".
 *
 * 1. Protects: an unknown_tool on a brain that advertises known_names_v1 in whoami reads known_names_surface_hidden
 *    (the connection's surface leaves the tool out); otherwise owner_unavailable (an older brain); any other error
 *    passes through unchanged.
 * 2. Fails when: the whoami probe is skipped, its feature flag is ignored, or a failed probe is read as a newer brain.
 * 3. Real seams: the CLI helper; the remote MCP call is mocked (serial file: mock.module is process-wide).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let whoami: () => unknown = () => ({ features: { known_names_v1: true } });
const realMcpClient = await import('../src/core/mcp-client.ts');
mock.module('../src/core/mcp-client.ts', () => ({
  ...realMcpClient,
  callRemoteTool: async (_cfg: unknown, name: string) => {
    if (name !== 'whoami') throw new Error(`unexpected remote call ${name}`);
    return whoami();
  },
  unpackToolResult: (r: unknown) => r,
}));

const { knownNamesRemoteError } = await import('../src/cli/known-names-cli.ts');
const unknownTool = Object.assign(new Error('unknown tool'), { code: 'unknown_tool' });
const cfg = {} as never;
const codeOf = (e: unknown) => (e as { code?: string }).code;

describe('thin-client known_names unknown_tool', () => {
  beforeEach(() => { whoami = () => ({ features: { known_names_v1: true } }); });

  test('a brain that advertises known_names_v1 means the surface hides it', async () => {
    expect(codeOf(await knownNamesRemoteError(cfg, unknownTool, 1000))).toBe('known_names_surface_hidden');
  });

  test('a brain without the feature, or one whose whoami fails, is an older owner', async () => {
    whoami = () => ({ features: { room: true } });
    expect(codeOf(await knownNamesRemoteError(cfg, unknownTool, 1000))).toBe('owner_unavailable');
    whoami = () => { throw new Error('whoami unreachable'); };
    expect(codeOf(await knownNamesRemoteError(cfg, unknownTool, 1000))).toBe('owner_unavailable');
  });

  test('any other error passes through unchanged', async () => {
    const other = Object.assign(new Error('denied'), { code: 'known_names_not_granted' });
    expect(await knownNamesRemoteError(cfg, other, 1000)).toBe(other);
  });
});
