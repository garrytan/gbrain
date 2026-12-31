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

/**
 * What the owner turns on or off for a source with one command: whether it's hidden, and whether everybody reads it. The last one counts, and nothing has to
 * be guessed as long as nobody else is named. Hidden there means that its pages stay, so here it gets no day on which they are deleted, and one that he
 * showed again loses that day. Returns whether anything was changed.
 */
async function bringSwitches(engine: BrainEngine, there: Raw[], here: Raw[]): Promise<boolean> {
  const plain = (x: Raw) => ({ ...x, archived: null, owner_only: null });
  let changed = false;
  for (const source of there) {
    const was = here.find(x => x.id === source.id);
    if (!was || !sameAccess(plain(was), plain(source))) continue;
    const hidden = source.archived === true, isOpen = !hidden && source.owner_only !== true;
    await writeRows(engine, tx => tx.executeRaw(`UPDATE sources SET config = config || jsonb_build_object('federated', $2::boolean), archived = $3::boolean,
      archived_at = CASE WHEN $3::boolean THEN COALESCE(archived_at, now()) END, archive_expires_at = CASE WHEN $3::boolean THEN archive_expires_at END WHERE id = $1`, [String(source.id), isOpen, hidden]));
    changed = true;
  }
  return changed;
}

/** `now` reads who may read what in this brain. */
export async function bringAccess(engine: BrainEngine, there: Access, now: () => Promise<Access>): Promise<Difference[]> {
  let here = await now();
  if ((there.owner || 'owner') !== (here.owner || 'owner')) {
    throw opError('config_error', `The brain on the Rust engine belongs to ${there.owner || 'owner'}, and this one to ${here.owner || 'owner'}.`, 'Private pages would get another reader, so nothing was brought back. Give the brain on the Rust engine its former owner first.');
  }
  const notes: Difference[] = [];
  // Nobody but the owner reads one that is hidden here, whatever it says of others.
  const shown = (x: Raw) => (x.archived === true ? { ...x, owner_only: true } : x);
  const same = (all: Raw[], one: Raw) => all.some(x => x.id === one.id && sameAccess(shown(x), shown(one)));
  if (await bringSwitches(engine, there.sources.filter(x => !same(here.sources, x)), here.sources)) here = await now();
  for (const source of there.sources.filter(x => !same(here.sources, x))) {
    const id = String(source.id), isNew = !here.sources.some(x => x.id === id);
    // One that was only added is read by everybody who is in, or by nobody without its name.
    const plain = isNew ? [{ id }, { id, owner_only: true }].findIndex(x => sameAccess({ ...source, archived: null }, x)) : -1, isHidden = isNew && source.archived === true;
    const config = plain < 0 ? { owner_only: true } : { federated: plain === 0 && !isHidden };
    if (isNew) await writeRows(engine, tx => tx.executeRaw('INSERT INTO sources (id, name, config, archived, archived_at) VALUES ($1, $1, $2::text::jsonb, $3::boolean, CASE WHEN $3::boolean THEN now() END) ON CONFLICT DO NOTHING', [id, JSON.stringify(config), isHidden]));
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
