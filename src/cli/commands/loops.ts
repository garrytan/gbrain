/**
 * `gbrain loops`: post-connect dispatch, run by handleCliOnly with the
 * engine connectEngine() opened. Moved verbatim from the src/cli.ts
 * handleCliOnly switch (refactor wave 1, W4 cli); the record lives in
 * src/cli/command-table.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { tryLoadConfig } from '../safe-config.ts';

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  const { runLoops } = await import('../../commands/loops.ts');
  const { isThinClient } = await import('../../core/config.ts');
  const cfg = tryLoadConfig();
  if (isThinClient(cfg)) {
    const { getCliOptions } = await import('../../core/cli-options.ts');
    const { DEFAULT_READ_WALLCLOCK_MS } = await import('../../core/cli-socket/protocol.ts');
    const timeoutMs = getCliOptions().timeoutMs ?? DEFAULT_READ_WALLCLOCK_MS;
    await runLoops(null, args, {
      thinClient: true,
      remoteMcpUrl: cfg!.remote_mcp!.mcp_url,
      call: async (tool, params) => {
        const { callRemoteTool, unpackToolResult } = await import('../../core/mcp-client.ts');
        const raw = await callRemoteTool(cfg!, tool, params, { timeoutMs });
        const { checkHostHonoredParams } = await import('../source-scope.ts');
        checkHostHonoredParams({ name: tool, params: Object.fromEntries(Object.keys(params).map(k => [k, {}])) } as never, params, raw);
        return unpackToolResult(raw);
      },
    });
    return;
  }
  await runLoops(engine, args);
}
