/**
 * Who may read what, on the way back from the Rust engine. A source whose readers are others there is the owner's alone here, before any page comes back,
 * and is named: nobody guesses which of the two is meant.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import type { Difference } from './bring-back.ts';
import { writeRows } from './bring-close.ts';
import { sameAccess, type Access } from './read-postgres.ts';

type Raw = Record<string, unknown>;

/** `now` reads who may read what in this brain. */
export async function bringAccess(engine: BrainEngine, there: Access, now: () => Promise<Access>): Promise<Difference[]> {
  const here = await now();
  if ((there.owner || 'owner') !== (here.owner || 'owner')) {
    throw opError('config_error', `The brain on the Rust engine belongs to ${there.owner || 'owner'}, and this one to ${here.owner || 'owner'}.`, 'Private pages would get another reader, so nothing was brought back. Give the brain on the Rust engine its former owner first.');
  }
  const notes: Difference[] = [];
  const same = (all: Raw[], one: Raw) => all.some(x => x.id === one.id && sameAccess(x, one));
  for (const source of there.sources.filter(x => !same(here.sources, x))) {
    const id = String(source.id), isNew = !here.sources.some(x => x.id === id);
    // One that was only added is read by everybody who is in, or by nobody without its name.
    const plain = isNew ? [{ id }, { id, owner_only: true }].findIndex(x => sameAccess(source, x)) : -1;
    const config = plain < 0 ? { owner_only: true } : { federated: plain === 0 };
    if (isNew) await writeRows(engine, tx => tx.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT DO NOTHING', [id, JSON.stringify(config)]));
    else await engine.executeRaw('UPDATE sources SET config = config || $2::text::jsonb WHERE id = $1', [id, JSON.stringify(config)]);
    if (plain < 0) notes.push({ name: id, how: 'on the Rust engine others read this source than here, so only you read it here now', what: 'note' });
    if (isNew) notes.push({ name: id, how: 'this source was added on the Rust engine, and is here now without a folder of its own', what: 'note' });
  }
  for (const member of there.members.filter(x => !same(here.members, x))) {
    const id = String(member.id), was = here.members.find(x => x.id === id);
    if (was && was.disabled !== true) await engine.executeRaw('UPDATE access_members SET disabled_at = COALESCE(disabled_at, now()), updated_at = now() WHERE id = $1', [id]);
    notes.push({ name: id, how: was ? 'what this member may read was changed on the Rust engine, so he is disabled here until you enable him' : 'this member was added on the Rust engine and isn\'t in this brain', what: 'note' });
  }
  const after = await now();
  for (const source of there.sources) {
    if (!same(after.sources, source) && after.sources.find(x => x.id === source.id)?.all_private !== true) notes.push({ name: String(source.id), how: 'more people would read this source here than there', what: 'lost' });
  }
  return notes;
}
