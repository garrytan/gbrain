/**
 * Who may read what, on the way back from the Rust engine. Sources that were added there are made here. Whatever was narrowed there is narrowed here
 * before any page comes back, and whatever was opened there is only named: the owner opens it here himself.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import type { Difference } from './bring-back.ts';
import { sameAccess, type Access } from './read-postgres.ts';

type Raw = Record<string, unknown>;
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

export async function bringAccess(engine: BrainEngine, there: Access, here: Access): Promise<Difference[]> {
  if ((there.owner || 'owner') !== (here.owner || 'owner')) {
    throw opError('config_error', `The brain on the Rust engine belongs to ${there.owner || 'owner'}, and this one to ${here.owner || 'owner'}.`, 'Private pages would get another reader, so nothing was brought back. Give the brain on the Rust engine its former owner first.');
  }
  const notes: Difference[] = [];
  for (const source of there.sources) {
    const id = String(source.id), was = here.sources.find(x => x.id === id);
    if (was && sameAccess(source, was)) continue;
    const had: Raw = was ?? {};
    const isPersonal = (x: Raw) => x.all_private === true || list(x.owners).length > 0 || Boolean(x.private_to);
    const narrow = { ...(isPersonal(source) && !isPersonal(had) ? { owner_only: true } : {}), ...(source.owner_only === true && had.owner_only !== true ? { federated: false } : {}) };
    if (!was) await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT DO NOTHING', [id, JSON.stringify({ federated: true, ...narrow })]);
    else if (Object.keys(narrow).length) await engine.executeRaw('UPDATE sources SET config = config || $2::text::jsonb WHERE id = $1', [id, JSON.stringify(narrow)]);
    if (source.archived === true && had.archived !== true) await engine.executeRaw('UPDATE sources SET archived = true, archived_at = now() WHERE id = $1', [id]);
    const out = list(had.readers).filter(m => !list(source.readers).includes(m));
    if (out.length) await engine.executeRaw('DELETE FROM access_member_sources WHERE source_id = $1 AND member_id = ANY($2::text[])', [id, out]);
    notes.push({ name: id, how: was ? 'who reads this source was changed on the Rust engine. Nobody reads more of it here than there; whoever was added there has to be added here' : 'this source was added on the Rust engine, and is here now without a folder of its own', what: 'note' });
  }
  for (const member of there.members) {
    const id = String(member.id), was = here.members.find(x => x.id === id);
    if (was && sameAccess(member, was)) continue;
    if (!was) { notes.push({ name: id, how: 'this member was added on the Rust engine and isn\'t in this brain', what: 'note' }); continue; }
    const isLimited = member.disabled === true || member.sources != null;
    if (isLimited && was.disabled !== true) await engine.executeRaw('UPDATE access_members SET disabled_at = COALESCE(disabled_at, now()), updated_at = now() WHERE id = $1', [id]);
    notes.push({ name: id, how: `what this member may read was changed on the Rust engine${isLimited ? ', so he is disabled here until you enable him' : ''}`, what: 'note' });
  }
  return notes;
}
