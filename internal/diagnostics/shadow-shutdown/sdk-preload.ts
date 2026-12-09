/** LOCAL DIAGNOSTIC ONLY; SDK methods retain original behavior and timeouts. */
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { diag } from '../../src/shadow/local-11227-diag.ts';
if (process.env.LOCAL_11227_TRACE_DIR) {
  const proto = StdioClientTransport.prototype as any;
  const original = proto.close;
  proto.close = function (...args: unknown[]) {
    const child = this._process; const start = Date.now();
    if (child) {
      diag('sdk_close_begin', { child: child.pid, termAfterMs: 2000, killAfterMs: 4000 });
      child.once('close', (code: unknown, signal: unknown) => diag('sdk_child_close', { child: child.pid, code, signal, elapsed: Date.now() - start }));
      const kill = child.kill;
      child.kill = function (signal: string) { diag('sdk_send_signal', { child: child.pid, signal, elapsed: Date.now() - start }); return kill.call(this, signal); };
    }
    return original.apply(this, args).finally(() => diag('sdk_close_end', { child: child?.pid ?? null, elapsed: Date.now() - start }));
  };
}
