/**
 * The first step of the way back, before anything else is written: whatever is private in one of the two brains is marked here itself. A page can be private
 * only because of its source, or of a page it was made from, and the steps after this one move, open and remove those. So wherever they stop, nothing private
 * is open.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { sealPageTextProjection } from '../page-state/text-seal.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite, withTrustKeep } from '../persistence/context.ts';
import { dependentsOf } from '../repair/origin-carry.ts';
import { withoutCallerAccess } from '../search/private-visibility.ts';
import type { Reading } from './bring-back.ts';
import { openFacts, pagesNamed } from './read-postgres.ts';

const AT_ONCE = 500;
/** One transaction that writes rows itself, also in a brain whose writes are managed. The old brain is closed, so this command is its only writer. */
export async function writeRows<T>(engine: BrainEngine, what: (tx: BrainEngine) => Promise<T>): Promise<T> {
  const attribution = await maintenanceAttribution(engine);
  return engine.transaction(async tx => {
    const sources = (await tx.executeRaw<{ id: string }>("SELECT id, set_config('gbrain.topology_change', 'on', true) FROM sources ORDER BY id")).map(x => x.id);
    return withCoordinatedWrite(tx, sources, () => withTrustKeep(tx, ['pages', 'facts'], () => what(tx)), attribution);
  });
}
interface Place { id: number; source: string; slug: string }

type Sealed = Place & { in_pieces: boolean };
/** Those of the pages that searches find now. A changed row isn't found until it is sealed again. */
export const sealedOf = (tx: BrainEngine, ids: number[]): Promise<Sealed[]> => tx.executeRaw<Sealed>("SELECT id, slug, source_id AS source, body_storage = 'segmented' AS in_pieces FROM pages WHERE id = ANY($1::int[]) AND deleted_at IS NULL AND text_projection_revision = knowledge_revision ORDER BY id FOR UPDATE", [ids]);
export const sealAgain = (tx: BrainEngine, page: Sealed): Promise<void> => (page.in_pieces ? tx.sealSegmentedPage(page.id) : sealPageTextProjection(tx, page.slug, page.source));

/** The mark alone, on the row: a deleted page and one that is stored in pieces take it too. */
export async function closePages(engine: BrainEngine, ids: number[]): Promise<void> {
  for (let at = 0; at < ids.length; at += AT_ONCE) {
    const some = ids.slice(at, at + AT_ONCE);
    await writeRows(engine, async tx => {
      const sealed = await sealedOf(tx, some);
      await tx.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility": "private"}'::jsonb WHERE id = ANY($1::int[])`, [some]);
      for (const page of sealed) await sealAgain(tx, page);
    });
  }
}

export async function closeFacts(engine: BrainEngine, reading: Reading, ids: number[]): Promise<void> {
  for (let at = 0; at < ids.length; at += AT_ONCE) {
    const open = await reading(tx => openFacts(tx, ids.slice(at, at + AT_ONCE)));
    if (open.length) await writeRows(engine, tx => tx.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = ANY($1::bigint[])", [open]));
  }
}

/** `there` are private in the other brain, `replaced` get another page's text, and `leaving` go away, are opened or get another place. */
export async function closeFirst(engine: BrainEngine, reading: Reading, { there, replaced, leaving }: Record<'there' | 'replaced' | 'leaving', Place[]>): Promise<void> {
  const isOpen = async (some: Place[]) => new Map((await reading(tx => pagesNamed(tx, some))).map(p => [p.id, p.open]));
  for (const [some, wanted] of [[there, true], [replaced, false]] as const) {
    for (let at = 0; at < some.length; at += AT_ONCE) await closePages(engine, [...await isOpen(some.slice(at, at + AT_ONCE))].filter(([, open]) => open === wanted).map(([id]) => id));
  }
  if (!leaving.length) return;
  // All at once: a page that was made from two of them is private until both are gone.
  const origins = leaving.map(p => ({ id: p.id, source_id: p.source, slug: p.slug }));
  const done = new Set<number>();
  for (;;) {
    const left = (await withoutCallerAccess(() => reading(tx => dependentsOf(tx, origins))));
    const some = [...new Set(left.map(p => p.id))].filter(id => !done.has(id));
    if (left.length && !some.length) throw opError('internal_error', `${left[0]!.source_id}/${left[0]!.slug} is private only because of another page, and can't be marked private itself.`, 'Nothing was changed but private marks. The brain on the Rust engine is still in use. Tell us, at https://github.com/garrytan/gbrain/issues, without private names.');
    if (!some.length) return;
    await closePages(engine, some);
    some.forEach(id => done.add(id));
  }
}
