/**
 * GST-3058: the brain owner's wider remote reads (CallerAccess.ownerReads, read through ownerWidened()) are off unless
 * dispatch switches them on for a direct remote call from an owner-bound credential with no room declared. Every other
 * context (agent jobs, on-behalf-of audiences, stdio, attested actors) then reads as before without anyone having to
 * remember it. This census fails when a second site sets the flag.
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('census: only dispatch switches the owner widening on', () => {
  // The Rust page and fact policy translator only copies a caller's own flag into the reference text it compares that
  // caller's policy with (it never sets the flag for a call). A write request's record of whether its caller read as the
  // owner (WriteAuthority.ownerReads: the field in persistence/model.ts, copied from CallerAccess.owner in
  // persistence/authority.ts) is a different field of the same name: a stored write reads as the owner through the
  // writer read policy's owner flag and never switches the widening on (write-authority-owner-reads-gst3058.test.ts).
  const grep = (args: string[]) => Bun.spawnSync(['git', 'grep', ...args, '--', 'src'], { cwd: join(import.meta.dir, '..') }).stdout.toString().trim().split('\n');
  expect(grep(['-l', '-E', 'ownerReads\\??:']).sort()).toEqual(['src/core/persistence/authority.ts', 'src/core/persistence/model.ts',
    'src/core/rust-engine/store-members/private-provenance.ts', 'src/core/search/private-visibility.ts', 'src/mcp/dispatch.ts']);
  expect(grep(['-c', '-E', 'ownerReads\\??:'])).toEqual(expect.arrayContaining(['src/core/persistence/authority.ts:1', 'src/core/persistence/model.ts:1']));
  expect(grep(['-c', '-E', 'ownerReads\\??:'])).toEqual(expect.arrayContaining(['src/core/search/private-visibility.ts:2', 'src/mcp/dispatch.ts:1']));
  expect(grep(['-c', 'ownerReads: true'])).toEqual(['src/mcp/dispatch.ts:1']);
});
