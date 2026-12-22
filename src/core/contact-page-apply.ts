/**
 * One contact applied to the pages a contacts source owns, shared by the Google contacts sweep
 * (google/people-calendar-sweep.ts) and the apple-contacts source (apple-contacts/apple-contacts-source.ts). Each page
 * carries its contact id in frontmatter; ownership is decided on that id, never on the path alone:
 *
 *   - a page keeps the name it was created with (#13087): the page a contact owns is found by its id, in any
 *     directory, and updated where it is, so everything added to it stays. A renamed contact changes its title and
 *     content, and a changed contacts directory applies to contacts that have no page yet. A contact deleted and added
 *     again gets the page sync deleted back. One an earlier version left with two pages keeps both, and one is updated;
 *   - a deletion retires only the page this contact owns (found by id, else among its slug candidates);
 *   - a page another contact owns at the same slug (two "Alice Example"s) is neither rewritten nor deleted: the
 *     contact gets a disambiguated slug, as it does when a deleted page that is not its own still holds the name
 *     (heldName); a hand-authored page at the slug (no id) is skipped, body and frontmatter;
 *   - the path finally rendered is checked again: one another contact still owns refuses the contact before anything
 *     is written (#10450).
 */
import { opError } from './ops/contract.ts';
import { slugifyPath } from './sync.ts';

export interface ContactPageIO {
  /** The path of the page this contact owns (a deleted one for a contact that came back), or null; page-names.ts picks it. */
  existingPath(): Promise<string | null>;
  /** Who owns the page at relPath: a contact id, 'hand-authored', or null when there is no page. */
  owner(relPath: string): Promise<string | null>;
  /** The contact's base slug (no disambiguation), or null when it has none. */
  baseSlug(): string | null;
  /** Slugs a deleted contact may own when no page is found by id. */
  tombstoneSlugs(): Array<string | null>;
  /** Whether something other than this contact's own page still holds a slug with no live page (page-names.ts); says so when it does. */
  heldName?(slug: string): Promise<boolean>;
  render(disambiguate: boolean): { relPath: string; markdown: string } | null;
  /** Imports the page; returns the slug that landed, or null when the import was skipped and landed nothing. */
  write(relPath: string, markdown: string): Promise<string | null>;
  remove(relPath: string): Promise<void>;
  skippedHandAuthored(relPath: string): void;
  applied(): void;
}

/** False when an import was skipped and landed no page: the contact's existing page and decisions stay as they were. */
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
  if (existingPath) {
    const inPlace = io.render(false);
    if (!inPlace) return true;
    if (await io.owner(existingPath) === 'hand-authored') { io.skippedHandAuthored(existingPath); return true; }
    if (await io.write(existingPath, inPlace.markdown) === null) return false;
    io.applied();
    return true;
  }
  const baseOwner = await io.owner(`${baseSlug}.md`);
  const collides = baseOwner === null ? await io.heldName?.(baseSlug) === true : baseOwner !== 'hand-authored' && baseOwner !== contactId;
  const rendered = io.render(collides);
  if (!rendered) return true;
  const owner = await io.owner(rendered.relPath);
  if (owner === null && collides && await io.heldName?.(slugifyPath(rendered.relPath))) {
    throw opError('contact_page_owned', `Contact page ${rendered.relPath} is held by a page that was removed.`,
      `Contact ${contactId} was not written; it is retried on the next sync and held after repeated refusals. Restore or purge what holds the name, or rename one of the two contacts, to clear it.`);
  }
  if (owner === 'hand-authored') {
    io.skippedHandAuthored(rendered.relPath);
    return true;
  }
  if (owner !== null && owner !== contactId) {
    throw opError('contact_page_owned', `Contact page ${rendered.relPath} belongs to another contact.`,
      `Contact ${contactId} was not written and its existing page was kept; it is retried on the next sync and held after repeated refusals. Rename one of the two contacts, or remove the other page, to clear it.`);
  }
  if (await io.write(rendered.relPath, rendered.markdown) === null) return false;
  io.applied();
  return true;
}
