/**
 * people-calendar-sweep — the Contacts and Calendar sweeps of the google
 * source kind (peeled from google-source.ts). Cursor discipline per service:
 * the syncToken is committed only after that service's fully-successful
 * sweep; an expired token drops it and re-lists windowed. A full contacts
 * re-list checkpoints its pageToken page by page and resumes there (#8906).
 *
 * GBRA-130 A-3: each contact (`contact:<resourceName>`) and each event
 * (`event:<calendarId>:<eventId>`) goes through the connector item holds
 * (connectors/connector-hold-session.ts). An item-scoped failure is reported
 * and the sweep goes on; only a content-class one counts toward a hold.
 * While a failing item is not held the service's token stays where it is, so
 * the next sync lists it again; once it is held the token moves past it. A held item that retry-held or a due
 * reconsideration re-admits and no listing returns is re-fetched by id; one the provider no longer has (its
 * deletion passed in a delta while it was held) retires the page it owns through the same ownership-checked
 * deletion as a contact tombstone or a cancelled event, and its hold clears only once that deletion lands.
 * Run-scoped failures stop the sweep as before.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { abortsManagedRun, type ConnectorHoldSession } from '../connectors/connector-hold-session.ts';
import { classifyConnectorError } from '../connectors/item-holds.ts';
import { assertConnectorIdentity } from '../connectors/connector-text.ts';
import { classifyItemFailure } from '../item-failure.ts';
import { applyContactPage, hiddenPageKept, ownerOfLeftPage, recordContactMove } from '../contact-page-apply.ts';
import { slugifyPath } from '../sync.ts';

import { CALENDAR_HORIZON_DAYS, CalendarSyncWindow, planCalendarPage, staleCalendarPages } from './calendar-window.ts';
import { wasHere } from '../connectors/purged-item.ts';
import { idAtGoogle, withFirstIds } from './contact-ids.ts';
import { CalendarClient, calendarUnreadableStatus, CONTACT_PERSON_FIELDS, GoogleCursorExpiredError, GoogleSyncTokenRejectedError, PeopleClient } from './google-clients.ts';
import { calendarRelPath, contactIdSlug, personSlugFromContact, renderCalendarEventPage, renderPersonPage } from './google-render.ts';
import { contactHoldKey, DEFAULT_CALENDAR_ID, eventHoldKey, type CalendarEventData, type ContactData, type GoogleSourceState } from './types.ts';
import { carryContextFacts } from '../persistence/context-facts.ts';
import { canHandOver, keptApart } from '../connectors/fence-carry.ts';
import { deletePageByRelPath, importRendered, markPartial, type ActivePack, type GoogleSyncDeps, type GoogleSyncSummary } from './sweep-shared.ts';
import { endsInHashOf, connectorTextSql, isPageOfItem, isSurelyPageOfItem, keptPageSql, onceConnectorTextSql } from '../connectors/owner-labels.ts';
import { readIdentityReviews } from '../apple-contacts/identity-match.ts';
import { identityLinksOn, linkGoogleContacts, unlinkGoogleContactPage, type ContactLinkCounts } from './contact-identity.ts';

// ── Contacts sweep ───────────────────────────────────────────────────────────

/** #8906: pages of a full re-list one run applies before the rest of the sync gets its turn; the next run resumes after them. */
export const CONTACT_RELIST_PAGES_PER_RUN = 10;

/**
 * The contacts sweep, then, when google_contacts.identity_links is on (google/contact-identity.ts), the identity links
 * of the contact pages it wrote and of those waiting for the owner.
 */
async function linkContactBatch(
  deps: GoogleSyncDeps,
  slugs: Iterable<string>,
  opts: { includeReviews: boolean },
): Promise<{ aborted: boolean; held: boolean; counts: ContactLinkCounts }> {
  const zero: ContactLinkCounts = { contacts: 0, linked: 0, already_linked: 0, waiting: 0, name_disagrees: 0, no_match: 0, rejected: 0, ignored: 0, other_writer: 0, unlinked: 0 };
  const batch = new Set(slugs);
  if (deps.opts.signal?.aborted) return { aborted: true, held: false, counts: zero };
  if (!batch.size && !opts.includeReviews) return { aborted: false, held: false, counts: zero };
  if (!await identityLinksOn(deps.engine)) return { aborted: false, held: false, counts: zero };
  let held = false;
  let pendingSlugs: ReadonlySet<string> | undefined;
  if (deps.managed) {
    const initialPending = deps.managed.pendingSlugs?.();
    if (!initialPending || initialPending.size > 0) {
      const targets = new Set(batch);
      if (opts.includeReviews) {
        for (const r of await readIdentityReviews(deps.engine, deps.sourceId)) targets.add(r.slug);
      }
      const toDrain = initialPending ? new Set([...targets].filter(s => initialPending.has(s))) : targets;
      if (toDrain.size > 0) {
        await deps.managed.drainPending?.({ slugs: toDrain, signal: deps.opts.signal });
        if (deps.opts.signal?.aborted) return { aborted: true, held: false, counts: zero };
        const after = deps.managed.pendingSlugs?.();
        if (after && after.size > 0) {
          pendingSlugs = after;
          for (const slug of targets) {
            if (after.has(slug)) { held = true; break; }
          }
        }
      }
    }
  }
  if (!await identityLinksOn(deps.engine)) return { aborted: false, held: false, counts: zero };
  const newlyLinked: string[] = [];
  const counts = await linkGoogleContacts(deps.engine, deps.sourceId, {
    apply: true,
    slugs: batch,
    includeReviews: opts.includeReviews,
    skipSlugs: pendingSlugs,
    signal: deps.opts.signal,
    stopIfOff: true,
    onProgress: (slug) => deps.tick(`contact-link ${slug}`),
    onLinked: (slug) => newlyLinked.push(slug),
  });
  if (newlyLinked.length > 0 && !await identityLinksOn(deps.engine)) {
    for (const slug of newlyLinked) await unlinkGoogleContactPage(deps.engine, deps.sourceId, slug);
    return { aborted: false, held: false, counts: zero };
  }
  return { aborted: Boolean(counts.aborted || deps.opts.signal?.aborted), held, counts };
}

export async function sweepContacts(
  deps: GoogleSyncDeps,
  people: PeopleClient,
  state: GoogleSourceState,
  activePack: ActivePack,
  summary: GoogleSyncSummary,
  countedSlugs: Set<string>,
  holds?: ConnectorHoldSession,
  checkpoint: () => Promise<void> = async () => {},
): Promise<void> {
  const linkOn = !deps.opts.signal?.aborted && await identityLinksOn(deps.engine);
  const touched = new Set<string>();
  const totals = { contacts: 0, linked: 0, unlinked: 0, waiting: 0 };
  const addCounts = (c: ContactLinkCounts) => {
    totals.contacts += c.contacts; totals.linked += c.linked; totals.unlinked += c.unlinked; totals.waiting += c.waiting;
  };
  let stoppedEarly = false;
  const onPageComplete = linkOn
    ? async (pageTouched: Set<string>): Promise<boolean> => {
        const res = await linkContactBatch(deps, pageTouched, { includeReviews: false });
        addCounts(res.counts);
        if (res.aborted || res.held) { stoppedEarly = true; return false; }
        return true;
      }
    : undefined;
  const commitCursor = await sweepContactList(deps, people, state, activePack, summary, countedSlugs, holds, checkpoint, touched, onPageComplete);
  if (deps.opts.signal?.aborted) return;
  if (!linkOn) {
    commitCursor?.();
    return;
  }
  let holdCursor = stoppedEarly;
  if (!stoppedEarly && touched.size > 0) {
    const tail = await linkContactBatch(deps, touched, { includeReviews: false });
    addCounts(tail.counts);
    if (tail.aborted) return;
    if (tail.held) holdCursor = true;
  }
  if (holdCursor) {
    markPartial(summary, 'contacts identity linking deferred: contact writes still unsettled');
    deps.log('[google] contacts identity linking deferred: contact writes still unsettled; cursor held');
  } else {
    const hasReviews = !deps.opts.signal?.aborted && (await readIdentityReviews(deps.engine, deps.sourceId)).length > 0;
    if (commitCursor) {
      commitCursor();
      if (hasReviews && !deps.opts.signal?.aborted) await checkpoint();
    }
    if (hasReviews && !deps.opts.signal?.aborted) {
      const rev = await linkContactBatch(deps, [], { includeReviews: true });
      addCounts(rev.counts);
    }
  }
  if (totals.contacts) deps.log(`[google] contacts identity links: ${totals.linked} linked, ${totals.unlinked} unlinked, ${totals.waiting} waiting for the owner (gbrain sync status --source ${deps.sourceId})`);
}

async function sweepContactList(
  deps: GoogleSyncDeps,
  people: PeopleClient,
  state: GoogleSourceState,
  activePack: ActivePack,
  summary: GoogleSyncSummary,
  countedSlugs: Set<string>,
  holds: ConnectorHoldSession | undefined,
  checkpoint: () => Promise<void>,
  touched: Set<string>,
  onPageComplete?: (pageTouched: Set<string>) => Promise<boolean>,
): Promise<(() => void) | null> {
  const signal = deps.opts.signal ? { signal: deps.opts.signal } : {};
  // #6324: a syncToken is only valid with the request parameters that minted
  // it. A token minted under another `personFields` (legacy state has none
  // recorded) is unusable, so the sweep lists fully once and then records the
  // new token with the mask it was minted under.
  const maskChanged = state.contacts_person_fields !== CONTACT_PERSON_FIELDS;
  // #8906: a full re-list that a deadline or the page budget stopped resumes at its checkpointed page. --full lists
  // from page 1 to the end in one run, as it did before the checkpoint.
  const relist = !deps.opts.full && state.contacts_relist?.person_fields === CONTACT_PERSON_FIELDS ? state.contacts_relist : null;
  const resumeToken = relist?.page_token ?? null;
  const pageBudget = deps.opts.full ? Infinity : CONTACT_RELIST_PAGES_PER_RUN;
  if (deps.opts.full) state.contacts_relist = null;
  const syncToken = deps.opts.full || maskChanged || resumeToken ? null : state.contacts_sync_token;
  if (maskChanged && state.contacts_sync_token && !deps.opts.full && !resumeToken) deps.log('[google] contacts field mask changed; full re-list');
  let groupNames: Record<string, string> | null = null;
  const sweep = (target: Set<string> = touched) => ({ activePack, summary, countedSlugs, touched: target, groupNames: groupNames ?? state.contact_groups ?? {} });
  // A re-list that passed a failing contact not yet held stays blocked until it ends, so its sync token is never saved.
  let blocked = relist?.blocked === true;
  // One listed batch through the holds; false when the run was aborted part-way.
  const apply = async (listedNow: ContactData[], target: Set<string> = touched): Promise<boolean> => {
    const { contacts, later, isNew } = await withFirstIds(listedNow, state.contact_ids, async id => {
      const pages = await itemPages(deps, 'google_contact_id', id);
      if (pages.length) return pages.some(page => page.frontmatter.visibility === 'private') ? 3 : 2;
      return await wasHere(deps.engine, deps.sourceId, { google_contact_id: id }) ? 1 : 0;
    });
    if (isNew) {
      // Google may not say them again.
      state.contact_ids = later;
      await checkpoint();
    }
    groupNames ??= contacts.some((c) => !c.deleted && c.groups.length > 0) ? await resolveContactGroups(deps, people, state) : null;
    const ctx = sweep(target);
    for (const c of contacts) {
      if (deps.opts.signal?.aborted) return false;
      const item = { key: contactHoldKey(c.resourceName), version: c.etag ?? null, title: c.displayName };
      if (!await throughHolds(deps, summary, holds, item, () => applyContact(deps, c, ctx))) blocked = true;
    }
    return true;
  };
  let delta = null;
  if (syncToken) {
    try {
      delta = await people.listConnections({ syncToken, ...signal });
    } catch (e) {
      // One bounded recovery: an expired or rejected token drops to a single
      // full re-list; a failure of that list propagates and commits nothing.
      if (e instanceof GoogleCursorExpiredError) deps.log('[google] contacts syncToken expired; full re-list');
      else if (e instanceof GoogleSyncTokenRejectedError) deps.log('[google] contacts syncToken rejected (HTTP 400); one full re-list');
      else throw e;
      state.contacts_sync_token = null;
    }
  }
  let nextSyncToken: string | null = null;
  let listed = false;
  if (delta) {
    if (!await apply(delta.contacts)) return null;
    nextSyncToken = delta.nextSyncToken;
    listed = true;
  } else {
    // #8906: a full re-list goes page by page. Once a page has landed the
    // next page's token is checkpointed, so a run its job deadline stops keeps
    // every page before it. A saved token Google no longer honors restarts the
    // list from page 1, once.
    let pageToken = resumeToken;
    if (resumeToken) deps.log('[google] contacts full re-list resuming at its checkpointed page');
    for (let pages = 0; pages < pageBudget && !listed; pages++) {
      let page;
      try {
        page = await people.listConnectionsPage(pageToken, signal);
      } catch (e) {
        if (pages > 0 || !resumeToken || !(e instanceof GoogleCursorExpiredError)) throw e;
        deps.log('[google] contacts re-list page token expired; restarting the full re-list from page 1');
        state.contacts_relist = null;
        blocked = false;
        page = await people.listConnectionsPage(pageToken = null, signal);
      }
      const pageTouched = new Set<string>();
      if (!await apply(page.contacts, pageTouched)) return null;
      if (!page.nextPageToken) {
        for (const slug of pageTouched) touched.add(slug);
        nextSyncToken = page.nextSyncToken;
        listed = true;
        continue;
      }
      if (onPageComplete && !await onPageComplete(pageTouched)) return null;
      pageToken = page.nextPageToken;
      // A managed lease cannot write once aborted.
      if (deps.opts.signal?.aborted) continue;
      state.contacts_relist = { page_token: pageToken, person_fields: CONTACT_PERSON_FIELDS, ...(blocked ? { blocked: true } : {}) };
      await checkpoint();
    }
    if (!listed) deps.log(`[google] contacts full re-list paused after ${CONTACT_RELIST_PAGES_PER_RUN} pages; the next sync resumes it`);
  }
  const prefix = contactHoldKey('');
  for (const key of holds?.dueHeldKeys().filter(k => k.startsWith(prefix)) ?? []) {
    if (deps.opts.signal?.aborted) return null;
    await throughHolds(deps, summary, holds, { key, version: null, title: null }, async () => {
      const resourceName = key.slice(prefix.length);
      const now = await people.getContact(idAtGoogle(state.contact_ids, resourceName), signal);
      const c = now ? { ...now, resourceName } : { resourceName, displayName: null, emails: [], phones: [], organization: null, title: null, groups: [], deleted: true };
      await applyContact(deps, c, sweep());
    });
  }
  // A blocked re-list that reached its last page starts over at page 1 next sync, retrying the contact that failed.
  if (blocked && listed) {
    state.contacts_relist = null;
    if (!delta) state.contacts_sync_token = null;
  }
  if (blocked || !listed) return null;
  // Cursor and the mask it was minted under commit together, only after the
  // whole sweep (including identity linking when enabled) succeeded. A full
  // list that returned no replacement token leaves no cursor behind (the next
  // sweep lists fully again); a same-mask list without one keeps the token it
  // already had.
  return () => {
    if (nextSyncToken) state.contacts_sync_token = nextSyncToken;
    else if (maskChanged) state.contacts_sync_token = null;
    state.contacts_person_fields = CONTACT_PERSON_FIELDS;
    state.contacts_relist = null;
  };
}

/**
 * One contact applied to the brain: a tombstone retires the page this
 * contact owns, anything else renders (disambiguated on a name collision)
 * and lands, retiring the page it owned at an older path.
 */
async function applyContact(deps: GoogleSyncDeps, c: ContactData,
  sweep: { activePack: ActivePack; summary: GoogleSyncSummary; countedSlugs: Set<string>; touched: Set<string>; groupNames: Record<string, string> }): Promise<void> {
  assertConnectorIdentity({ google_contact_id: c.resourceName, emails: c.emails });
  const contactsDir = deps.cfg.contactsDir;
  // The id-keyed lookup, ownership, collision and staged-rename rules are shared with the apple-contacts source
  // (contact-page-apply.ts); the id lookup mirrors the calendar sweep's event_id keying.
  let existing: string | null = null;
  await applyContactPage(c.resourceName, !!c.deleted, {
    existingPath: async () => (existing = await contactPageRelPathByContactId(deps, c.resourceName, !!c.deleted)),
    owner: async (relPath) => {
      const owner = await contactOwner(deps, relPath, c.resourceName);
      const isOpen = relPath !== existing && (c.deleted ? owner === c.resourceName : existing && (owner === null || owner === c.resourceName));
      return isOpen && await isSomebodysPage(deps, slugifyPath(relPath), c.resourceName, !!c.deleted) ? `a page of somebody's own` : owner;
    },
    baseSlug: () => personSlugFromContact(c, false, contactsDir),
    tombstoneSlugs: () => [personSlugFromContact(c, false, contactsDir), personSlugFromContact(c, true, contactsDir), contactIdSlug(c.resourceName, contactsDir)],
    render: (collides) => renderPersonPage(
      { ...c, groups: c.groups.map((g) => ({ id: g.id, name: sweep.groupNames[g.id] ?? null })) },
      collides,
      contactsDir,
    ),
    write: async (relPath, markdown) => {
      const affectedBefore = sweep.summary.pagesAffected.length;
      let landed = await importRendered(deps, relPath, markdown, sweep.activePack, sweep.summary, sweep.countedSlugs);
      const renamed = landed !== null && existing !== null && landed !== slugifyPath(existing);
      if (renamed) landed = await storedSlug(deps, landed);
      if (landed !== null && (sweep.summary.pagesAffected.length > affectedBefore || renamed || deps.managed?.pendingSlugs?.().has(landed))) sweep.touched.add(landed);
      return landed;
    },
    moved: async (oldSlug, newSlug) => { if (await canHandOver(deps.engine, deps.sourceId, oldSlug, newSlug)) await recordContactMove(deps.engine, deps.sourceId, oldSlug, newSlug, tx => carryContextFacts(tx, deps.sourceId, oldSlug, newSlug)); },
    remove: async (relPath, movedTo) => {
      if (movedTo && !await canHandOver(deps.engine, deps.sourceId, slugifyPath(relPath), movedTo)) { deps.log(keptApart('google', slugifyPath(relPath), movedTo)); return; }
      await unlinkGoogleContactPage(deps.engine, deps.sourceId, slugifyPath(relPath));
      await deletePageByRelPath(deps, relPath, sweep.summary, movedTo);
    },
    setApart: async (named, slug) => {
      const line = await storedSlug(deps, slug) && await hiddenPageKept(deps.engine, deps.sourceId, named, slug);
      if (line) deps.log(`[google] ${line}`);
    },
    skippedHandAuthored: (relPath) => deps.log(`[google] skipping hand-authored ${relPath}`),
    applied: () => deps.tick(`contact ${c.resourceName}`),
  });
}

/**
 * The slug an import landed, or null. On a managed brain an accepted write can still be pending when the sweep moves
 * on and be refused at publication (a purge tombstone the session's screen missed), so the stored page is read back,
 * which waits for this run's own outstanding write, before anything is retired in its favour.
 */
async function storedSlug(deps: GoogleSyncDeps, slug: string | null): Promise<string | null> {
  if (slug === null || !deps.managed) return slug;
  return await deps.managed.page(slug) ? slug : null;
}

/**
 * Ownership is keyed on google_contact_id, not path alone: a page owned by
 * a DIFFERENT contact (name collision — two "John Smith"s) must neither be
 * rewritten nor deleted; the colliding contact gets a disambiguated slug.
 * So is the name of a page another contact left (`ownerOfLeftPage`).
 */
async function contactOwner(deps: GoogleSyncDeps, relPath: string, contactId: string): Promise<string | null> {
  const left = () => ownerOfLeftPage(deps.engine, deps.sourceId, relPath, 'google_contact_id', contactId);
  if (deps.managed) {
    const page = await deps.managed.page(relPath.replace(/\.md$/, ''));
    if (!page) return left();
    return typeof page.frontmatter.google_contact_id === 'string' ? page.frontmatter.google_contact_id : 'hand-authored';
  }
  const filePath = join(deps.cfg.dir, relPath);
  if (!existsSync(filePath)) return left();
  const m = readFileSync(filePath, 'utf-8').match(/^google_contact_id:\s*(["']?)([^"'\s]+)\1\s*$/m);
  return m ? m[2]! : 'hand-authored';
}

/**
 * One contact or event through the connector item holds. A held item is
 * skipped unless re-admitted; an item-scoped failure is reported and the
 * sweep goes on, and only a content-class one (the item fails the same way
 * until it changes) counts toward a hold; a run-scoped failure, and on a
 * managed brain a failed coordinator write, stop the sweep uncounted as
 * before. Returns false
 * when the item failed and was not already held: the service's token must
 * not move past it.
 */
async function throughHolds(deps: GoogleSyncDeps, summary: GoogleSyncSummary, holds: ConnectorHoldSession | undefined,
  item: { key: string; version: string | null; title: string | null }, apply: () => Promise<void>): Promise<boolean> {
  if (!holds) {
    await apply();
    return true;
  }
  if (!holds.shouldAttempt(item.key, item.version)) {
    deps.tick(`${item.key} held`);
    return true;
  }
  try {
    await apply();
    holds.succeed(item.key);
    return true;
  } catch (e) {
    // A failed managed write keeps its own path (the run ends; `--retry-failed` re-admits it), as before.
    if (classifyItemFailure(e).scope === 'run' || deps.managed && abortsManagedRun(e)) throw e;
    const classified = classifyConnectorError(e);
    if (classified.scope !== 'item') throw e;
    const wasHeld = holds.isHeld(item.key);
    // Only a failure the item will repeat until it changes counts toward a hold; a transient one is retried next sync.
    if (classified.class === 'content') await holds.fail(item.key, e, { version: item.version, meta: { title: item.title } });
    summary.failedFiles++;
    deps.log(`[google] ${JSON.stringify(item.key)} failed (${classified.code}): ${classified.message}; `
      + (classified.class === 'content' ? `counted toward a hold (see: gbrain sources status ${deps.sourceId})` : 'retried on the next sync'));
    if (wasHeld) return true;
    markPartial(summary, `${JSON.stringify(item.key)} failed (${classified.code}): ${classified.message}`, true);
    return false;
  }
}

/**
 * #6324: group names for this sweep's pages. The sweep reads the directory
 * once, when a listed contact first carries a user group; a complete read
 * replaces the cache (a deleted or renamed group is current for every page
 * rendered from now on, an untouched contact's page refreshes when it next
 * changes or on `--full`),
 * an incomplete read is merged over it and said so, an unreadable directory
 * falls back to the cache. A group no entry names is rendered as its raw id.
 */
async function resolveContactGroups(
  deps: GoogleSyncDeps,
  people: PeopleClient,
  state: GoogleSourceState,
): Promise<Record<string, string>> {
  const cached = state.contact_groups ?? {};
  try {
    const { names, complete } = await people.listContactGroups(deps.opts.signal ? { signal: deps.opts.signal } : {});
    if (!complete) deps.log('[google] contact groups directory exceeds the bounded read; groups it did not name keep their ids');
    state.contact_groups = complete ? names : { ...cached, ...names };
    return state.contact_groups;
  } catch (e) {
    deps.log(`[google] contact groups unavailable (${e instanceof Error ? e.message : String(e)}); pages keep cached names or raw ids`);
    return cached;
  }
}

type ItemPage = { rel_path: string; slug: string; type: string; title: string; frontmatter: Record<string, unknown>; text: boolean; kept: boolean; lone: boolean };

/** A page from before gbrain noted who writes one, in the shape the calendar sweep gives an event. */
const OLD_EVENT_PAGE = `(revision_principal_kind IS NULL AND content_author IS NULL AND ingested_via IS NULL AND type = 'meeting'
  AND frontmatter->>'event_id' IS NOT NULL AND frontmatter->>'start' IS NOT NULL AND frontmatter->>'end' IS NOT NULL)`;

/**
 * The live pages a sweep made for its items (a managed page kept out of Git has no source_path). A page of somebody's own that names an item is not the item's.
 * `lone`: nothing says who wrote the page, and no other page names the item.
 */
async function itemPages(deps: GoogleSyncDeps, key: 'google_contact_id' | 'event_id', id?: string): Promise<ItemPage[]> {
  const rows = await deps.engine.executeRaw<ItemPage>(
    `SELECT COALESCE(source_path, slug || '.md') AS rel_path, slug, type, title, frontmatter, ${(id ? onceConnectorTextSql : connectorTextSql)('pages')} OR ${OLD_EVENT_PAGE} AS text, ${keptPageSql('pages')} AS kept, write_origin IS NULL AND count(*) OVER () = 1 AS lone FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND (source_path IS NOT NULL OR $3::boolean)
        AND frontmatter->>'${key}' IS NOT NULL AND ($2::text IS NULL OR frontmatter->>'${key}' = $2) ORDER BY id`, [deps.sourceId, id ?? null, !!deps.managed]);
  return rows.filter(page => isPageOfItem(page, { [key]: page.frontmatter[key] }, deps.cfg.contactsDir));
}

/** Existing person page's path for a google contact id (a managed page kept out of Git has no source_path), or null. */
async function contactPageRelPathByContactId(
  deps: GoogleSyncDeps,
  resourceName: string,
  toDelete = false,
): Promise<string | null> {
  try {
    const pages = (await itemPages(deps, 'google_contact_id', resourceName)).filter(page => !toDelete || page.lone || isSurelyPageOfItem(page, { google_contact_id: resourceName }));
    // A page of somebody's own that has the contact's id and name is the contact's only if there is no other, and doesn't go when the contact does.
    return (pages.find(page => isSurelyPageOfItem(page, { google_contact_id: resourceName })) ?? pages[0])?.rel_path ?? null;
  } catch (error) {
    if (deps.managed) throw error;
    return null;
  }
}

/** Whether the page at `slug` isn't the contact's: the contact has another one, or is deleted at Google and no sync wrote this one. */
async function isSomebodysPage(deps: GoogleSyncDeps, slug: string, resourceName: string, isDeleted: boolean): Promise<boolean> {
  if (endsInHashOf(slug, resourceName)) return false;
  const own = (await itemPages(deps, 'google_contact_id', resourceName)).filter(page => isDeleted && page.lone || isSurelyPageOfItem(page, { google_contact_id: resourceName }));
  return (isDeleted || own.length > 0) && !own.some(page => page.slug === slug) && !!await deps.engine.getPage(slug, { sourceId: deps.sourceId });
}

/** Existing calendar page's path for an event id (a managed page kept out of Git has no source_path), or null. */
async function calendarPageRelPathByEventId(
  deps: GoogleSyncDeps,
  eventId: string,
): Promise<string | null> {
  try {
    return (await itemPages(deps, 'event_id', eventId)).find(page => page.slug.startsWith('calendar/'))?.rel_path ?? null;
  } catch (error) {
    if (deps.managed) throw error;
    return null;
  }
}

export async function sweepCalendar(
  deps: GoogleSyncDeps,
  calendar: CalendarClient,
  state: GoogleSourceState,
  activePack: ActivePack,
  summary: GoogleSyncSummary,
  countedSlugs: Set<string>,
  holds?: ConnectorHoldSession,
): Promise<void> {
  const range = new CalendarSyncWindow(Date.now(), deps.cfg.historyDays, deps.cfg.futureDays ?? CALENDAR_HORIZON_DAYS);
  const list = (query: { syncToken: string } | { timeMinIso: string; timeMaxIso: string }) =>
    calendar.listEvents(deps.cfg.account, { calendarId: deps.cfg.calendarId, ...query, ...(deps.opts.signal ? { signal: deps.opts.signal } : {}) });
  // The stored token is bound to the calendar it was minted for (legacy state
  // without calendar_id predates secondary calendars, so it was primary's).
  // A re-pointed source starts a fresh window; pairing the NEW calendar with
  // the OLD cursor would silently import a foreign delta.
  const tokenCalendarId = state.calendar_id ?? DEFAULT_CALENDAR_ID;
  if (state.calendar_sync_token && tokenCalendarId !== deps.cfg.calendarId) {
    deps.log(
      `[google] calendar changed (${tokenCalendarId} → ${deps.cfg.calendarId}); discarding its sync token, windowed re-list`,
    );
    state.calendar_sync_token = null;
  }
  const deltaToken = deps.opts.full ? null : state.calendar_sync_token;
  let wholeWindow = deltaToken === null;
  let result;
  try {
    result = await list(deltaToken === null ? range.listBounds() : { syncToken: deltaToken });
  } catch (e) {
    if (deltaToken === null || !(e instanceof GoogleCursorExpiredError)) {
      if (recordCalendarUnreadable(deps, state, e)) return;
      throw e;
    }
    deps.log('[google] calendar syncToken expired; windowed re-list');
    state.calendar_sync_token = null;
    wholeWindow = true;
    try {
      result = await list(range.listBounds());
    } catch (relist) {
      if (recordCalendarUnreadable(deps, state, relist)) return;
      throw relist;
    }
  }
  state.calendar_unreadable = null;
  const tally = { outside: 0, blocked: 0 };
  const sweepCtx = { activePack, summary, countedSlugs, holds };
  if (!await applyCalendarList(deps, result.events, range, sweepCtx, tally)) return;
  // A failing event that is not held yet keeps the token here, so the next sync lists it again.
  if (result.nextSyncToken && !tally.blocked) {
    state.calendar_sync_token = result.nextSyncToken;
    state.calendar_id = deps.cfg.calendarId;
  }
  // A delta never names unchanged instances that crossed the leading edge
  // since the last list, so list that stretch on its own. This list's sync
  // token is discarded (the delta cursor stays authoritative), and the
  // horizon moves only once a list really reached the ceiling.
  const catchUpFrom = range.coverageStartMs(state.calendar_horizon_ms, wholeWindow);
  if (catchUpFrom !== null) {
    const caughtUp = await list(range.listBounds(catchUpFrom));
    if (!await applyCalendarList(deps, caughtUp.events, range, sweepCtx, tally)) return;
  }
  if (!tally.blocked && (wholeWindow || catchUpFrom !== null)) state.calendar_horizon_ms = range.ceilMs;
  const prefix = eventHoldKey(deps.cfg.calendarId, '');
  for (const key of holds?.dueHeldKeys().filter(k => k.startsWith(prefix)) ?? []) {
    if (deps.opts.signal?.aborted) return;
    await throughHolds(deps, summary, holds, { key, version: null, title: null }, async () => {
      const eventId = key.slice(prefix.length);
      const ev = await calendar.getEvent(deps.cfg.account, deps.cfg.calendarId, eventId, deps.opts.signal ? { signal: deps.opts.signal } : {});
      if (ev) return applyEvent(deps, ev, range, sweepCtx, tally);
      const owned = await calendarPageRelPathByEventId(deps, eventId);
      if (owned) await deletePageByRelPath(deps, owned, summary);
    });
  }
  if (tally.outside > 0) {
    deps.log(`[google] calendar: ${tally.outside} listed event(s) outside the sync window (${deps.cfg.historyDays} days back, ${range.futureDays} ahead) were not imported`);
  }
  if (deps.opts.full) await reconcileCalendarWindow(deps, new Set(result.events.map(ev => ev.id)), range, summary);
}

/**
 * #5012 item 9: a 403 or 404 from `events.list` on the configured calendar
 * means this account cannot read it. Instead of a sweep that looks like an
 * empty calendar, the typed result is recorded in source state (doctor's
 * `google_calendar_readable` reads it with no network call) and the log line
 * names the fix. The run is not failed: the calendar stays unreadable until
 * the user changes the source, and a failed run would also hold back Gmail's
 * freshness on every sync.
 */
function recordCalendarUnreadable(deps: GoogleSyncDeps, state: GoogleSourceState, e: unknown): boolean {
  const httpStatus = calendarUnreadableStatus(e);
  if (httpStatus === null) return false;
  state.calendar_unreadable = { code: 'calendar_unreadable', calendar_id: deps.cfg.calendarId, http_status: httpStatus, at: new Date().toISOString() };
  deps.log(`[google] calendar_unreadable: ${deps.cfg.account} cannot read calendar "${deps.cfg.calendarId}" (HTTP ${httpStatus}); no events were synced. `
    + `List the calendars it can read: gbrain google calendars --account ${deps.cfg.account}; `
    + `then point the source at one: gbrain sources set-calendar ${deps.sourceId} <calendar-id>`);
  return true;
}

type CalendarSweepCtx = { activePack: ActivePack; summary: GoogleSyncSummary; countedSlugs: Set<string>; holds?: ConnectorHoldSession };

/**
 * Apply one calendar list to the brain, event by event, each through the
 * item holds (`tally.blocked` counts failing events not held yet). Returns
 * false when the sweep was aborted part-way, so the caller commits no cursor
 * state.
 */
async function applyCalendarList(deps: GoogleSyncDeps, events: CalendarEventData[], range: CalendarSyncWindow,
  ctx: CalendarSweepCtx, tally: { outside: number; blocked: number }): Promise<boolean> {
  for (const ev of events) {
    if (deps.opts.signal?.aborted) return false;
    const item = { key: eventHoldKey(deps.cfg.calendarId, ev.id), version: ev.etag ?? null, title: ev.summary };
    if (!await throughHolds(deps, ctx.summary, ctx.holds, item, () => applyEvent(deps, ev, range, ctx, tally))) tally.blocked++;
  }
  return !deps.opts.signal?.aborted;
}

/** One event: written, moved or removed by where it falls against the sync window. */
async function applyEvent(deps: GoogleSyncDeps, ev: CalendarEventData, range: CalendarSyncWindow, ctx: CalendarSweepCtx,
  tally: { outside: number }): Promise<void> {
  assertConnectorIdentity({ event_id: ev.id, attendees: ev.attendees.map((a) => a.email) });
  const page = renderCalendarEventPage(ev);
  const side = page ? range.side(ev.startIso, ev.endIso) : 'inside';
  if (side !== 'inside') tally.outside++;
  // Nothing is written or removed for an event that already ended before
  // the window, so skip the page lookup.
  if (side === 'before') return;
  const change = planCalendarPage(side, page?.relPath ?? null, await calendarPageRelPathByEventId(deps, ev.id), calendarRelPath(ev));
  if (change.kind === 'remove') await deletePageByRelPath(deps, change.relPath, ctx.summary);
  if (change.kind !== 'write' || !page) return;
  const legacyPage = /^\d{4}-\d{2}-\d{2}/.test(ev.startIso) ? renderCalendarEventPage(ev, { includeEventDate: false }) : null;
  const landed = await importRendered(deps, page.relPath, page.markdown, ctx.activePack, ctx.summary, ctx.countedSlugs, {}, legacyPage?.markdown);
  if (change.retireAfter && landed !== null && landed !== slugifyPath(change.retireAfter) && await storedSlug(deps, landed) !== null) {
    await deletePageByRelPath(deps, change.retireAfter, ctx.summary, landed);
  }
  deps.tick(`event ${ev.id}`);
}

/**
 * `--full`: delete the sweep's calendar pages whose event starts inside the
 * listed window but that the complete list no longer names (cancelled or
 * deleted upstream), and the sweep's pages whose event starts at or past the
 * horizon (#5442: a windowed list never names those). Nothing before the
 * floor qualifies. More than 200 at once needs GBRAIN_ALLOW_MASS_RECONCILE,
 * and a refusal aborts the whole cleanup and marks the run partial.
 */
async function reconcileCalendarWindow(deps: GoogleSyncDeps, listedIds: ReadonlySet<string>, range: CalendarSyncWindow,
  summary: GoogleSyncSummary): Promise<void> {
  const pages = (await itemPages(deps, 'event_id')).filter(page => page.slug.startsWith('calendar/')).map(page => ({ source_path: page.rel_path,
    event_id: page.frontmatter.event_id == null ? null : String(page.frontmatter.event_id), start_iso: page.frontmatter.start == null ? null : String(page.frontmatter.start) }));
  const gone = staleCalendarPages(pages, listedIds, range).map(page => page.source_path);
  if (gone.length === 0) return;
  const { massReconcileAllowed } = await import('../../commands/sync.ts');
  if (gone.length > 200 && !massReconcileAllowed()) {
    deps.log(`[google] mass-delete guard refused ${gone.length} deletes for source ${deps.sourceId}`);
    markPartial(summary, `mass-delete guard refused ${gone.length} calendar deletes`);
    return;
  }
  for (const relPath of gone) await deletePageByRelPath(deps, relPath, summary);
}
