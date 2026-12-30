/**
 * One contact applied to the pages a contacts source owns, shared by the Google contacts sweep
 * (google/people-calendar-sweep.ts) and the apple-contacts source (apple-contacts/apple-contacts-source.ts). Each page
 * carries its contact id in frontmatter; ownership is decided on that id, never on the path alone:
 *
 *   - the page a contact owns is found by its id first, in any directory, because a deletion carries only the id, a
 *     renamed contact derives a different slug and a changed contacts directory moves every page;
 *   - a deletion retires only the page this contact owns (found by id, else among its slug candidates);
 *   - a page another contact owns at the same slug (two "Alice Example"s) is neither rewritten nor deleted: the
 *     contact gets a disambiguated slug; a hand-authored page at the slug (no id) is skipped, body and frontmatter;
 *   - the path finally rendered is checked again: one another contact still owns refuses the contact before anything
 *     is written or retired (#10450);
 *   - a rename lands the new page first, then retires the one it owned at the old path, so a run that dies in
 *     between leaves the contact with a page rather than none; the old page is retired only when the import landed a
 *     different slug, so a replacement it skipped (a purge tombstone) or kept on the old slug never deletes the only
 *     page (#10579). The move is recorded like any page rename, so the owner's decisions about the contact follow it
 *     (#13325).
 */
import type { BrainEngine } from './engine.ts';
import { linkPendingDecisions } from './entities/identity-decisions.ts';
import { recordRenameAlias } from './page-state/rename-alias.ts';
import { maintenanceAttribution } from './persistence/attribution.ts';
import { withCoordinatedWrite, withWriteAttribution } from './persistence/context.ts';
import { managedPersistenceEnabled } from './persistence/ownership.ts';
import { opError } from './ops/contract.ts';
import { slugifyPath } from './sync.ts';

export interface ContactPageIO {
  /** The source_path of the live page this contact owns, or null. */
  existingPath(): Promise<string | null>;
  /** Who owns the page at relPath: a contact id, 'hand-authored', or null when there is no page. */
  owner(relPath: string): Promise<string | null>;
  /** The contact's base slug (no disambiguation), or null when it has none. */
  baseSlug(): string | null;
  /** Slugs a deleted contact may own when no page is found by id. */
  tombstoneSlugs(): Array<string | null>;
  render(disambiguate: boolean): { relPath: string; markdown: string } | null;
  /** Imports the page; returns the slug that landed, or null when the import was skipped and landed nothing. */
  write(relPath: string, markdown: string): Promise<string | null>;
  /** `movedTo`: the page the contact has now, when the one at relPath is retired because of a rename. */
  remove(relPath: string, movedTo?: string): Promise<void>;
  /** The contact's page moved to a new slug; runs before the page at the old one is retired. */
  moved?(oldSlug: string, newSlug: string): Promise<void>;
  /** A contact came in at `slug` because the page of its name, `named`, is another contact's. */
  setApart?(named: string, slug: string): Promise<void>;
  skippedHandAuthored(relPath: string): void;
  applied(): void;
}

/** `before` runs in the same transaction, while the move is not on record yet. Records that a contact's page moved, then links the new page to the group a "same" decision puts it in before a contacts linker looks at it. */
export async function recordContactMove(engine: BrainEngine, sourceId: string, oldSlug: string, newSlug: string, before?: (tx: BrainEngine) => Promise<unknown>): Promise<void> {
  await engine.transaction(async tx => {
    const record = async () => { await before?.(tx); await recordRenameAlias(tx, sourceId, oldSlug, newSlug); };
    const attribution = await maintenanceAttribution(tx);
    return await managedPersistenceEnabled(tx) ? withCoordinatedWrite(tx, [sourceId], record, attribution) : withWriteAttribution(tx, attribution, record);
  });
  const { pending } = await engine.listIdentityDecisions();
  if (pending.some(p => p.source_id === sourceId && p.slug === newSlug)) await linkPendingDecisions(engine);
}

/**
 * The other contact whose hidden page has this name, or null. The name stays that contact's while the page can come back:
 * whoever got it would get the notes and tags somebody put on the page too.
 */
export async function ownerOfLeftPage(engine: BrainEngine, sourceId: string, relPath: string, idKey: 'google_contact_id' | 'apple_contact_id', contactId: string): Promise<string | null> {
  const [left] = await engine.executeRaw<{ owner: string | null }>('SELECT frontmatter->>$3 AS owner FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NOT NULL', [sourceId, slugifyPath(relPath), idKey]);
  return left?.owner && left.owner !== contactId ? left.owner : null;
}

/** What the sync says when a new contact got a page of its own because the page of its name is hidden, or null. */
export async function hiddenPageKept(engine: BrainEngine, sourceId: string, named: string, slug: string): Promise<string | null> {
  if (!(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NOT NULL', [sourceId, named])).length) return null;
  return `${slug} is a page of its own: ${named} is the hidden page of an earlier contact who had this name. `
    + `If this is the same person, copy your notes and tags over before that page expires: gbrain get ${named} --source-id ${sourceId} --include-deleted`;
}

/** False when the rendered replacement landed no page: the contact's existing page and decisions stay as they were. */
export async function applyContactPage(contactId: string, deleted: boolean, io: ContactPageIO): Promise<boolean> {
  const existingPath = await io.existingPath();
  if (deleted) {
    if (existingPath && await io.owner(existingPath) === contactId) {
      await io.remove(existingPath);
    } else {
      for (const slug of io.tombstoneSlugs()) {
        if (slug && await io.owner(`${slug}.md`) === contactId) await io.remove(`${slug}.md`);
      }
    }
    return true;
  }
  const baseSlug = io.baseSlug();
  if (!baseSlug) return true;
  const baseOwner = await io.owner(`${baseSlug}.md`);
  const collides = baseOwner !== null && baseOwner !== 'hand-authored' && baseOwner !== contactId;
  const rendered = io.render(collides);
  if (!rendered) return true;
  const owner = await io.owner(rendered.relPath);
  if (owner === 'hand-authored') {
    io.skippedHandAuthored(rendered.relPath);
    return true;
  }
  if (owner !== null && owner !== contactId) {
    throw opError('contact_page_owned', `Contact page ${rendered.relPath} belongs to another contact.`,
      `Contact ${contactId} was not written and its existing page was kept; it is retried on the next sync and held after repeated refusals. Rename one of the two contacts, or remove the other page, to clear it.`);
  }
  const landed = await io.write(rendered.relPath, rendered.markdown);
  if (landed === null) return false;
  if (collides && !existingPath) await io.setApart?.(baseSlug, landed);
  if (existingPath && landed !== slugifyPath(existingPath) && await io.owner(existingPath) === contactId) {
    await io.moved?.(slugifyPath(existingPath), landed);
    await io.remove(existingPath, landed);
  }
  io.applied();
  return true;
}
