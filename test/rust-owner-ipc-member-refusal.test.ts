/**
 * The refusal an owner client announces before a call (member-refusal.ts, installed by installOwnerClient).
 *
 * 1. Protects: a connection whose every call is a remote caller's (a member key's served connection, `remoteOnly`) announces the
 *    same refusal the request path gives, even when this process's own caller is local; a local caller on an ordinary
 *    connection is refused nothing; a remote caller is refused a member off the remote read list and not one on it.
 * 2. Fails on: a refusal check that looks only at this process's caller, so a read that is then refused on the wire is not announced.
 * 3. Seam: a fake connection that sends nothing; the real client install and the real refusal check.
 */
import { describe, expect, test } from 'bun:test';
import { refusesMember } from '../src/core/member-refusal.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { installOwnerClient, type OwnerConnection } from '../src/core/rust-engine/owner-ipc/client.ts';

function install(remoteOnly?: boolean) {
  const engine: Record<string, unknown> = {};
  const connection = { hello: { pid: 1, capabilities: [] }, closed: false, request: async () => null, pending: () => 0, close() {},
    ...(remoteOnly === undefined ? {} : { remoteOnly }) } as unknown as OwnerConnection;
  return { engine, undo: installOwnerClient(engine, connection) };
}

describe('the refusal an owner client announces', () => {
  test('a remote-only connection announces a refusal to a local caller; an ordinary connection does not', () => {
    const plain = install(); const floor = install(true);
    expect({ plain: refusesMember(plain.engine, 'getAllConfig'), floor: refusesMember(floor.engine, 'getAllConfig') }).toEqual({ plain: false, floor: true });
    plain.undo(); floor.undo();
  });

  test('a remote caller is refused a member off the remote read list and not one on it', () => {
    const { engine, undo } = install();
    expect(withRemoteCaller(true, () => ({ off: refusesMember(engine, 'getAllConfig'), on: refusesMember(engine, 'getPage') }))).toEqual({ off: true, on: false });
    undo();
  });
});
