/** `gbrain services serve`: one stdio MCP server for one agent. */
import { write } from 'node:fs';
import { Writable } from 'node:stream';
import { exitAfterStdoutDrains, installStdioShutdownTriggers, mcpStdioTransport, probeWatchdogAvailable, readLiveParentPid, resolveEofDrainMs } from '../mcp/stdio-lifecycle.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import type { Principal } from './grants.ts';
import { createServiceServer } from './runtime.ts';

/** Straight to the pipe, because the CLI's own process.stdout hides that nobody reads it any more. */
function writeOut(bytes: Buffer, done: (e?: Error) => void): void {
  write(1, bytes, (e, sent) => {
    if (e?.code === 'EAGAIN' || e?.code === 'EINTR') setTimeout(() => writeOut(bytes, done), 5);
    else if (e || sent === bytes.length) done(e ?? undefined);
    else writeOut(bytes.subarray(sent), done);
  });
}

/** Resolves when the agent has gone and the process may exit. */
export async function serveServices(who: Principal): Promise<void> {
  const mcpStdio = process.env.MCP_STDIO === '1';
  const parent = readLiveParentPid();
  let written = Promise.resolve(true);
  const stdout = new Writable({ write: (chunk, _encoding, done) => { written = new Promise(resolve => writeOut(chunk, e => { resolve(!e); done(e); })); } });
  stdout.on('error', () => {}); // SIGPIPE ends the process; `written` says what was lost
  const { server, pendingCalls } = createServiceServer(who, {
    // A pipe also takes an answer that nobody will read any more, so an agent that has closed its end counts as gone.
    delivered: async () => await written && !process.stdin.readableEnded && !process.stdin.destroyed && readLiveParentPid() === parent,
  });
  const exit = exitAfterStdoutDrains(undefined, stdout);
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
    server.connect(mcpStdioTransport(process.stdin, stdout)).catch(reject);
  });
}
