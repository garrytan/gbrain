/**
 * `gbrain waiting`: pre-connect dispatch that routes thin clients straight to
 * remote `open_loops` (omitting the local ALL_SOURCES sentinel so the host
 * applies the caller's grant), delegates through a live PGLite serve socket
 * when one owns the local brain, or opens a local engine otherwise. The record
 * lives in src/cli/command-table.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { finishCliTeardown } from '../../core/cli-force-exit.ts';
import type { CliDispatchContext } from '../command-table.ts';
import { tryLoadConfig } from '../safe-config.ts';

export async function run(args: string[], ctx: CliDispatchContext): Promise<void> {
  const { runWaiting } = await import('../../commands/loops.ts');
  let engine: BrainEngine | null = null;
  try {
    const { isThinClient } = await import('../../core/config.ts');
    const cfg = tryLoadConfig();
    const thinClient = isThinClient(cfg);
    await runWaiting(
      async (params, sourceId) => {
        const { getCliOptions } = await import('../../core/cli-options.ts');
        const { DEFAULT_READ_WALLCLOCK_MS } = await import('../../core/cli-socket/protocol.ts');
        const cli = getCliOptions();
        if (thinClient) {
          if (cli.brain) {
            const { exitCliError, usageError } = await import('../cli-error.ts');
            exitCliError(
              usageError(
                '--brain is not supported on a thin-client install: the remote server is a single brain.',
                'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).',
              ),
              'waiting',
            );
          }
          const { ALL_SOURCES } = await import('../../core/source-id.ts');
          const { callRemoteTool, unpackToolResult } = await import('../../core/mcp-client.ts');
          const wireParams: Record<string, unknown> = { ...params };
          if (sourceId !== ALL_SOURCES) wireParams.source_id = sourceId;
          const raw = await callRemoteTool(cfg!, 'open_loops', wireParams, {
            timeoutMs: cli.timeoutMs ?? DEFAULT_READ_WALLCLOCK_MS,
          });
          const { checkHostHonoredParams } = await import('../source-scope.ts');
          checkHostHonoredParams({ name: 'open_loops', params: Object.fromEntries(Object.keys(wireParams).map(k => [k, {}])) } as never, wireParams, raw);
          return unpackToolResult(raw);
        }
        const { maybeDelegateLocalOperation } = await import('../../core/persistence/local-client.ts');
        const delegated = await maybeDelegateLocalOperation('open_loops', params, cfg, {
          brain: cli.brain,
          source: sourceId,
          timeoutMs: cli.timeoutMs ?? DEFAULT_READ_WALLCLOCK_MS,
          refuseEnvMismatch: true,
        });
        const { keepHostNotices, keepOpNotice } = await import('../op-notices.ts');
        if (delegated.handled) { keepHostNotices(delegated.meta?.gbrain_notices); return delegated.result; }
        engine = await ctx.connectEngine();
        const { handleToolCall } = await import('../../mcp/server.ts');
        return handleToolCall(engine, 'open_loops', params, { sourceId, emitNotice: keepOpNotice });
      },
      args,
      { thinClient },
    );
  } catch (error) {
    const { reportPersistenceCliError } = await import('../../commands/persistence-delegate.ts');
    if (!(await reportPersistenceCliError(error, args.includes('--json')))) throw error;
  } finally {
    if (engine) await finishCliTeardown({ engine });
  }
}
