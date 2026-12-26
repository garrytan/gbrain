/** Entry point: one stdio MCP server for one harness. */
import { parseArgs } from 'node:util';
import { exitAfterStdoutDrains, installStdioShutdownTriggers, mcpStdioTransport, probeWatchdogAvailable, readLiveParentPid, resolveEofDrainMs } from '../mcp/stdio-lifecycle.ts';
import type { Principal } from './grants.ts';
import { createServiceServer } from './runtime.ts';

/** Who this process acts for. All three are required, so a missing one can never match a grant by accident. */
export function parsePrincipal(args: string[]): Principal {
  const { values } = parseArgs({ args, options: { user: { type: 'string' }, brain: { type: 'string' }, client: { type: 'string' } }, strict: true });
  const { user, brain, client } = values;
  if (!user || !brain || !client) throw new Error('--user, --brain and --client are all required');
  return { user, brain, client };
}

async function main(): Promise<void> {
  const { server, pendingCalls } = createServiceServer(parsePrincipal(process.argv.slice(2)));
  const exit = exitAfterStdoutDrains();
  let closing = false;
  const mcpStdio = process.env.MCP_STDIO === '1';
  // Under MCP_STDIO=1 the end of stdin is not a disconnect, and nothing else here keeps the process running.
  const keepAlive = mcpStdio ? setInterval(() => {}, 1 << 30) : undefined;
  const triggers = installStdioShutdownTriggers({
    stdin: process.stdin, signals: process, exit, log: line => console.error(line), getParentPid: readLiveParentPid,
    setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: h => clearInterval(h as ReturnType<typeof setInterval>), probeWatchdog: probeWatchdogAvailable,
  }, {
    beginShutdown: () => {
      if (closing) return;
      closing = true;
      triggers.stopWatchdog();
      clearInterval(keepAlive);
      void server.close().finally(() => exit(0));
    },
    isShuttingDown: () => closing, pendingRpcs: pendingCalls, eofDrainMs: resolveEofDrainMs(), mcpStdio, logPrefix: '[gbrain-connect]',
  });
  await server.connect(mcpStdioTransport());
}

if (import.meta.main) {
  main().catch(e => {
    console.error(`[gbrain-connect] ${(e as Error).message}`);
    process.exit(2);
  });
}
