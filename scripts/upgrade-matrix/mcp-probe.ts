/**
 * Upgrade matrix: a minimal stdio MCP client for the serve a cell starts the
 * way an agent harness does (stdin held open, newline-delimited JSON-RPC).
 * It reads the server's reported version from initialize and calls one tool.
 */
import type { Subprocess } from 'bun';

/** Wait for a subprocess exit promise up to timeoutMs without leaking a ref'd timer. */
export function waitForExit(exited: Promise<number>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    void exited.then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(true); },
    );
  });
}

export class StdioMcp {
  private buffer = '';
  private waiters = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private nextId = 1;
  private stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  readonly stderr: string[] = [];

  constructor(readonly proc: Subprocess<'pipe', 'pipe', 'pipe'>) {
    void this.pump();
    void this.pumpStderr();
  }

  private async pump(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    this.stdoutReader = reader;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (!line.startsWith('{')) continue;
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === 'number') {
              const waiter = this.waiters.get(msg.id);
              if (waiter) {
                clearTimeout(waiter.timer);
                this.waiters.delete(msg.id);
                waiter.resolve(msg);
              }
            }
          } catch { /* not a JSON-RPC line */ }
        }
      }
    } catch { /* stream closed */ }
    finally {
      this.stdoutReader = null;
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  private async pumpStderr(): Promise<void> {
    const reader = this.proc.stderr.getReader();
    this.stderrReader = reader;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderr.push(decoder.decode(value, { stream: true }));
      }
    } catch { /* stream closed */ }
    finally {
      this.stderrReader = null;
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  get alive(): boolean { return this.proc.exitCode === null && this.proc.signalCode === null; }

  async request(method: string, params: unknown, timeoutMs = 60_000): Promise<any> {
    const id = this.nextId++;
    const reply = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(method + ' timed out after ' + timeoutMs + ' ms')); }, timeoutMs);
      timer.unref?.();
      this.waiters.set(id, { resolve, reject, timer });
    });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    this.proc.stdin.flush();
    const msg = await reply;
    if (msg.error) throw new Error(method + ': ' + JSON.stringify(msg.error).slice(0, 400));
    return msg.result;
  }

  /** initialize + initialized; returns serverInfo.version. */
  async initialize(): Promise<string> {
    const result = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gbrain-upgrade-matrix', version: '1' } }, 120_000);
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    this.proc.stdin.flush();
    return String(result?.serverInfo?.version ?? '');
  }

  /** tools/call; returns the concatenated text content. */
  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.request('tools/call', { name, arguments: args });
    const text = (result?.content ?? []).map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
    if (result?.isError) throw new Error(name + ' returned an error: ' + text.slice(0, 400));
    return text;
  }

  async close(): Promise<void> {
    for (const [id, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      this.waiters.delete(id);
      waiter.reject(new Error('StdioMcp closed'));
    }
    try { this.proc.stdin.end(); } catch { /* already closed */ }
    const exited = await waitForExit(this.proc.exited, 10_000);
    if (!exited) {
      try { this.proc.kill('SIGTERM'); } catch { /* already gone */ }
      await waitForExit(this.proc.exited, 5_000);
    }
    if (this.alive) {
      try { this.proc.kill('SIGKILL'); } catch { /* already gone */ }
      await waitForExit(this.proc.exited, 5_000);
    }
    await Promise.allSettled([
      this.stdoutReader?.cancel(),
      this.stderrReader?.cancel(),
    ]);
  }
}
