/** Send a final refusal and bound socket teardown; this helper owns no session state. */
import type { Socket } from 'node:net';
import type { Wire } from '../owner-ipc/codec.ts';
import { encodeLengthFrame } from './framing.ts';

export function refuseSessionConnection(socket: Socket, network: boolean, send: ((frame: object) => void) | undefined, encodeErr: (error: unknown) => Wire, error: unknown): void {
  if (socket.destroyed) return;
  const frame = { t: 'refused', error: encodeErr(error) };
  const drain = setTimeout(() => socket.destroy(), 1000).unref();
  socket.once('close', () => clearTimeout(drain));
  if (network) socket.end(encodeLengthFrame(frame)!);
  else { send!(frame); socket.end(); }
}
