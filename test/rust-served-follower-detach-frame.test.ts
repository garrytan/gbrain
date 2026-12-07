/**
 * The follower's receive path against a primary that sends a `repl_detached` whose `replica` cannot convert to a primitive.
 *
 * 1. Protects: a malformed reply from the connected primary never throws out of the follower's socket reader; the follower
 *    reports a `frame_malformed` stop (reason `repl_detached_replica`) and closes that link.
 * 2. Fails on: `String(header.replica)` run on the raw field in the follower's socket callback (review G20).
 * 3. Existing coverage: rust-served-follower-serve.serial.test.ts and rust-served-replica-ack.serial.test.ts follow a real
 *    primary; neither sends a malformed detach reply.
 * 4. Seam: a stand-in primary over loopback TCP speaking the hello and the length framing of served/framing.ts; the follower
 *    store is a stub that holds nothing. No addon needed.
 */
import { expect, test } from 'bun:test';
import net, { type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { followPrimary } from '../src/core/rust-engine/served/follower-serve.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../src/core/rust-engine/served/framing.ts';

// Value: protects=a repl_detached whose replica is not a string is a protocol stop of the follower link, not an exception out of its socket reader; fails_when=the follower converts header.replica with String() before checking its type; why_new=review G20
test('a repl_detached whose replica cannot convert to a primitive stops the follower link with frame_malformed and throws nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-follower-detach-'));
  const sockets: Socket[] = [];
  const primary = net.createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});
    readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onBad: () => {}, onFrame: header => {
      if (header.t === 'hello') socket.write(encodeLengthFrame({ t: 'hello', version: 3, caps: ['follower'] })!);
      if (header.t === 'repl_follow') socket.write(encodeLengthFrame({ t: 'repl_detached', replica: { toString: 1, valueOf: 1 }, detached: true })!);
    } });
  });
  await new Promise<void>(resolve => primary.listen(0, '127.0.0.1', resolve));
  const stopped = new Promise<{ code?: string; reason?: string }>(resolve => {
    void followPrimary({ url: `gbrain+tcp://127.0.0.1:${(primary.address() as net.AddressInfo).port}`, token: 'detach-frame-token', stagingDir: join(dir, 'staging'),
      follower: { cursor: async () => null } as never, onStop: e => resolve(e as { code?: string; reason?: string }) }).then(link => { closeLink = () => link.close(); });
  });
  let closeLink: () => Promise<void> = async () => {};
  try {
    const error = await stopped;
    expect({ code: error.code, reason: error.reason }).toEqual({ code: 'owner_ipc_protocol', reason: 'frame_malformed' });
  } finally {
    await closeLink();
    for (const s of sockets) s.destroy();
    await new Promise<void>(resolve => primary.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
