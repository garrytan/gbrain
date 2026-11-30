/**
 * Child process for test/rust-owner-client-http-gate.serial.test.ts: owns one multi-user Rust brain (argv: <dir>
 * <addon>), seeds an owner member, another member, their keys and an unbound key, a public page, and (when the parent passes
 * their bodies) a private page and a page only the owner may read, then prints `READY`
 * and keeps serving its owner socket until its stdin ends. The parent is the owner's client, as a second
 * `gbrain serve --http` process on the brain host is.
 */
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { loadRustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { hashToken } from '../../src/core/utils.ts';

const [dir, addonPath] = process.argv.slice(2);
if (!dir || !addonPath) throw new Error('usage: rust-multiuser-owner-child <dir> <addon>');
process.env.GBRAIN_RUST_MULTIUSER = '1';
const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
const owner = openRustEngine({ addon, databasePath: dir });
await owner.connect({ engine: 'rust', database_path: dir } as never);
for (const id of ['owner-example', 'alice-example']) {
  await owner.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
}
await owner.setConfig('access.owner_member', 'owner-example');
for (const [name, secret, member] of [['owner-key', 'secret-owner', 'owner-example'], ['alice-key', 'secret-alice', 'alice-example'], ['unbound-key', 'secret-unbound', null]] as const) {
  const row = { name, token_hash: hashToken(secret), scopes: ['read', 'write'], permissions: {}, member_id: member };
  await (owner as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken(row);
}
await owner.putPage('notes/hello', { type: 'note', title: 'Hello', compiled_truth: process.env.CHILD_BODY ?? 'Hello from the owner.', timeline: '' } as never);
for (const [slug, body, frontmatter] of [['notes/private', process.env.CHILD_PRIVATE_BODY, { visibility: 'private' }],
  ['notes/owner-only', process.env.CHILD_READERS_BODY, { readable_by: ['owner-example'] }]] as const) {
  if (body) await owner.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter } as never);
}
process.stdout.write(`READY ${JSON.stringify({ role: (owner as unknown as { ownerRole: unknown }).ownerRole, multiuser: owner.openStore('child').multiuser })}\n`);
process.stdin.resume();
process.stdin.on('end', () => { void owner.disconnect().finally(() => process.exit(0)); });
