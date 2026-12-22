/** `gbrain services serve`: one stdio MCP server for one agent. */
import { exitAfterStdoutDrains, installStdioShutdownTriggers, mcpStdioTransport, probeWatchdogAvailable, readLiveParentPid, resolveEofDrainMs } from '../mcp/stdio-lifecycle.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import type { Principal } from './grants.ts';
import { createServiceServer } from './runtime.ts';

/** Resolves when the agent has gone and the process may exit. */
export async function serveServices(who: Principal): Promise<void> {
  const mcpStdio = process.env.MCP_STDIO === '1';
  const parent = readLiveParentPid();
  const { server, pendingCalls } = createServiceServer(who, {
    // A pipe also takes an answer that nobody will read any more.
    delivered: async () => {
      const failed = await new Promise<unknown>(done => process.stdout.write('', done));
      return !failed && (mcpStdio || !(process.stdin.readableEnded || process.stdin.destroyed)) && readLiveParentPid() === parent;
    },
  });
  const exit = exitAfterStdoutDrains();
  let closing = false;
  // Under MCP_STDIO=1 the end of stdin is not a disconnect, and nothing else here keeps the process running.
  const keepAlive = mcpStdio ? setInterval(() => {}, 1 << 30) : undefined;
  // The shutdown below handles these; the CLI's own handler would exit in the middle of it.
  registerSignalOwner('services serve', () => {}, ['SIGTERM', 'SIGHUP']);
  await new Promise<void>((resolve, reject) => {
    const triggers = installStdioShutdownTriggers({
      stdin: process.stdin, signals: process, exit, log: line => console.error(line), getParentPid: readLiveParentPid,
      setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: h => clearInterval(h as ReturnType<typeof setInterval>), probeWatchdog: probeWatchdogAvailable,
    }, {
      beginShutdown: () => {
        if (closing) return;
        closing = true;
        triggers.stopWatchdog();
        clearInterval(keepAlive);
        void server.close().finally(() => { resolve(); exit(0); });
      },
      isShuttingDown: () => closing, pendingRpcs: pendingCalls, eofDrainMs: resolveEofDrainMs(), mcpStdio, logPrefix: '[gbrain-connect]',
    });
    server.connect(mcpStdioTransport()).catch(reject);
  });
}
