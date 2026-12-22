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
 *     page (#10579);
 *   - a contact that already has a live page at the path it renders to and another one elsewhere keeps both (#13087):
 *     each can hold memory of its own, so neither is folded into the other. Only a move that already carried the
 *     memory over is finished by retiring the old page.
 */
import type { BrainEngine } from './engine.ts';
import { opError } from './ops/contract.ts';
import { slugifyPath } from './sync.ts';

/** `ContactPageIO.separatePages` over the stored pages: a move records its old slug as an alias of the new one when it carries the memory. */
export async function storedContactPagesSeparate(engine: Pick<BrainEngine, 'getPage' | 'resolveSlugWithAlias'>, sourceId: string, fromSlug: string, toSlug: string): Promise<boolean> {
  return await engine.getPage(fromSlug, { sourceId }) !== null && await engine.getPage(toSlug, { sourceId }) !== null
    && await engine.resolveSlugWithAlias(fromSlug, sourceId) !== toSlug;
}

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
  /** Both slugs hold a live page and no finished move from the first to the second carried its memory over. */
  separatePages?(fromSlug: string, toSlug: string): Promise<boolean>;
  /** Imports the page; returns the slug that landed, or null when the import was skipped and landed nothing. */
  write(relPath: string, markdown: string, movedFrom?: string): Promise<string | null>;
  remove(relPath: string, movedTo?: string): Promise<void>;
  skippedHandAuthored(relPath: string): void;
  applied(): void;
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
  const existingSlug = existingPath ? slugifyPath(existingPath) : null;
  const targetSlug = slugifyPath(rendered.relPath);
  const movedFrom = existingSlug && existingSlug !== targetSlug ? existingSlug : undefined;
  const separate = movedFrom !== undefined && await io.separatePages?.(movedFrom, targetSlug) === true;
  const landed = await io.write(rendered.relPath, rendered.markdown, separate ? undefined : movedFrom);
  if (landed === null) return false;
  if (!separate && existingPath && landed !== slugifyPath(existingPath) && await io.owner(existingPath) === contactId) {
    await io.remove(existingPath, landed);
  }
  io.applied();
  return true;
}
