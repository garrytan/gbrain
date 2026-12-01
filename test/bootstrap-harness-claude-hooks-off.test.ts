/** Issue #10849: gbrain's own `claude` children must not fire gbrain's hooks (GBRAIN_HOOKS=0). */
import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { resolveHarnessDeps } from '../src/core/bootstrap/harness.ts';

describe('bootstrap harness runner', () => {
  test('claude children get GBRAIN_HOOKS=0; other binaries do not', async () => {
    const seen: Array<{ argv: string[]; env?: Record<string, string> }> = [];
    const d = resolveHarnessDeps({
      runner: async (argv, opts) => {
        seen.push({ argv, env: opts?.env });
        return { code: 0, stdout: '', stderr: '' };
      },
      gbrainHome: tmpdir(),
    } as any);
    await d.runner(['claude', 'mcp', 'get', 'gbrain']);
    await d.runner(['git', 'status']);
    expect(seen[0].env?.GBRAIN_HOOKS).toBe('0');
    expect(seen[1].env?.GBRAIN_HOOKS).toBeUndefined();
  });
});
