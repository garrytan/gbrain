import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { resolveHarnessDeps } from '../src/core/bootstrap/harness.ts';
import { defaultRunner } from '../src/core/repo-visibility.ts';

describe('bootstrap harness runner disables gbrain hooks for claude children (#10849)', () => {
  test('sets GBRAIN_HOOKS=0 for bare and resolved claude binary paths, not other binaries', async () => {
    const seen: Array<{ argv: string[]; env?: Record<string, string> }> = [];
    const deps = resolveHarnessDeps({
      runner: async (argv: string[], opts?: { env?: Record<string, string> }) => {
        seen.push({ argv, env: opts?.env });
        return { code: 0, stdout: '', stderr: '' };
      },
      gbrainHome: tmpdir(),
    } as never);

    await deps.runner(['claude', 'mcp', 'get', 'gbrain']);
    await deps.runner(['/usr/local/bin/claude', 'mcp', 'list']);
    await deps.runner(['C:\\Users\\alice-example\\.local\\bin\\claude.exe', 'mcp', 'get', 'gbrain']);
    await deps.runner(['git', 'status']);
    await deps.runner(['/usr/local/bin/codex', 'mcp', 'list']);

    expect(seen[0]!.env?.GBRAIN_HOOKS).toBe('0');
    expect(seen[1]!.env?.GBRAIN_HOOKS).toBe('0');
    expect(seen[2]!.env?.GBRAIN_HOOKS).toBe('0');
    expect(seen[3]!.env?.GBRAIN_HOOKS).toBeUndefined();
    expect(seen[4]!.env?.GBRAIN_HOOKS).toBeUndefined();
  });

  test('defaultRunner forwards opts.env while keeping GIT_TERMINAL_PROMPT=0 un-overridable', async () => {
    const res = await defaultRunner(
      [
        process.execPath,
        '-e',
        'console.log(JSON.stringify({ h: process.env.GBRAIN_HOOKS, p: process.env.GIT_TERMINAL_PROMPT }))',
      ],
      { env: { GBRAIN_HOOKS: '0', GIT_TERMINAL_PROMPT: '1' } } as never,
    );
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout.trim()) as { h?: string; p?: string };
    expect(parsed.h).toBe('0');
    expect(parsed.p).toBe('0');
  });
});
