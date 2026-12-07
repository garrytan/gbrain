/**
 * T-C3: a raw protocol v3 peer of the served arm's brain server, speaking the framed wire itself
 * (rust-engine/served/framing.ts), so a test can send a member frame the served CLIENT would refuse
 * before sending it (served/client.ts request) and prove the SERVER refuses it too, with the owner
 * member never running (recordServedCalls). TLS, because the parity served arm listens with TLS
 * (rust-arm.ts servedArmTls); the credentials come from servedPeerCredentials(engine).
 */
import * as tls from 'node:tls';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../../src/core/rust-engine/served/framing.ts';
import { decodeError, encodeValue, type Wire } from '../../src/core/rust-engine/owner-ipc/codec.ts';
import { servedPeerCredentials } from './rust-arm.ts';
import { randomUUIDv7 } from 'bun';

export type RawServedAnswer = { ok: true; value: unknown } | { ok: false; code?: string; reason?: string };
export type RawServedPeer = {
  hello: Record<string, unknown>;
  /** One `call` frame as sent, with `remote: true`; the decoded answer or refusal. */
  call: (member: string, args: unknown[]) => Promise<RawServedAnswer>;
  close: () => void;
};

/** A raw TLS v3 peer of the served arm's server, or undefined for any engine that is not a served arm. */
export async function rawServedPeer(engine: object): Promise<RawServedPeer | undefined> {
  const creds = servedPeerCredentials(engine);
  if (!creds) return undefined;
  const at = /^gbrain\+tls:\/\/([^:]+):(\d+)$/.exec(creds.url);
  if (!at) return undefined;
  const socket = await new Promise<tls.TLSSocket | null>(resolve => {
    const s = tls.connect({ host: at[1]!, port: Number(at[2]), ca: Buffer.from(creds.ca, 'utf8'), rejectUnauthorized: false, servername: at[1] }, () => resolve(s));
    s.on('error', () => resolve(null));
  });
  if (socket === null) return undefined;
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(f: Record<string, unknown>) => void> = [];
  readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
  const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<Record<string, unknown>>(r => waiters.push(r));
  socket.write(encodeLengthFrame({ t: 'hello', v: 3, version: 3, caps: [], auth: { scheme: 'bearer', token: creds.token } })!);
  const hello = await next();
  let id = 0;
  return {
    hello,
    call: async (member, args) => {
      const frame = { t: 'call', id: ++id, member, args: encodeValue(args), req: randomUUIDv7(), remote: true };
      socket.write(encodeLengthFrame(frame)!);
      const result = await next();
      if (result.ok === true) return { ok: true, value: (result as { value: Wire }).value };
      const error = decodeError((result as { error: Wire }).error) as { code?: string; reason?: string; message?: string };
      return { ok: false, code: error.code, reason: error.reason, ...(error.message !== undefined ? { message: error.message } : {}), ...( (error as Record<string, unknown>).detail !== undefined ? { detail: (error as Record<string, unknown>).detail } : {}) };
    },
    close: () => socket.destroy(),
  };
}
