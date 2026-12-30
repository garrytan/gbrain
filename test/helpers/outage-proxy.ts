/**
 * A TCP proxy in front of Postgres that takes the server away the ways an outage does, and gives it back on the same port:
 * `refuse` nothing listens; `reset` connections are accepted and closed at once; `hang` the live ones drop and new ones are
 * never answered; `freeze` nothing is closed and nothing answers, the live ones included.
 */
import { createConnection, createServer, type Server, type Socket } from 'node:net';

export type Outage = 'refuse' | 'reset' | 'hang' | 'freeze';

export class OutageProxy {
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  private state: Outage | 'up' = 'up';
  private cut: { first: RegExp; last: RegExp; on?: Socket; done: () => void } | null = null;
  port = 0;
  /** How long, in ms, each answer of the server is held back. */
  delay = 0;
  constructor(private target: { host: string; port: number }) {}

  async listen(): Promise<void> {
    const server = createServer(client => this.accept(client));
    await new Promise<void>(done => server.listen(this.port, '127.0.0.1', done));
    this.port = (server.address() as { port: number }).port;
    this.server = server;
  }

  /** `url` with the proxy's address. */
  through(url: string): string {
    const u = new URL(url);
    u.hostname = '127.0.0.1';
    u.port = String(this.port);
    return u.toString();
  }

  async fail(outage: Outage): Promise<void> {
    this.state = outage;
    if (outage === 'freeze') return;
    if (outage === 'refuse') this.stopListening();
    this.drop();
  }

  async restore(): Promise<void> {
    if (this.state !== 'refuse') this.drop();
    this.state = 'up';
    if (!this.server) await this.listen();
  }

  /** Once `first` and then `last` have gone out on one connection (in one packet, perhaps), forwards `last` and takes the server away before its answer; resolves then. */
  cutAfter(first: RegExp, last: RegExp): Promise<void> {
    return new Promise(done => { this.cut = { first, last, done }; });
  }

  async close(): Promise<void> { this.stopListening(); this.drop(); }

  /** New connections are refused; the ones there stay. */
  stopListening(): void { this.server?.close(); this.server = null; }
  private drop(): void { for (const socket of this.sockets) socket.destroy(); }

  private accept(client: Socket): void {
    this.track(client);
    if (this.state === 'reset') { client.destroy(); return; }
    if (this.state !== 'up') { client.resume(); return; }
    const upstream = createConnection(this.target);
    this.track(upstream);
    let answered = true;
    client.on('close', () => { if (answered) upstream.destroy(); });
    upstream.on('close', () => { if (this.state !== 'freeze') client.destroy(); });
    client.on('data', (chunk: Buffer) => {
      if (this.state === 'freeze') return;
      const text = chunk.toString('latin1');
      if (this.cut && !this.cut.on && this.cut.first.test(text)) this.cut.on = client;
      if (this.cut?.on === client && this.cut.last.test(text)) {
        const { done } = this.cut;
        this.cut = null;
        answered = false;
        this.sockets.delete(upstream);
        upstream.removeAllListeners('data');
        upstream.on('data', () => upstream.end());
        upstream.write(chunk, () => { void this.fail('refuse').then(done); });
        return;
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (this.state === 'freeze') return;
      if (this.delay) setTimeout(() => client.write(chunk), this.delay);
      else client.write(chunk);
    });
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }
}
