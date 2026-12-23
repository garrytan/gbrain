/**
 * The apple-contacts source sweep (`sources.config.kind = 'apple-contacts'`): GBrain Helper's Contacts changes become
 * owner-only contact pages under the source's contacts directory (default contacts/apple), one per contact, owned by its
 * id (`apple_contact_id`). Plan GST-3256, route contract with ALPH-138 (11-20).
 *
 * Two reads. Contact pages follow the helper's change history; the facts on person pages come from one complete read of
 * every contact, made after the changes of the run are applied (below, "Person pages").
 *
 * Cursor. With no saved cursor (first run, --full, or after 410 cursor_expired) the run reads the whole snapshot, page
 * by page while `meta.more`, before it writes anything, so the delete floor can refuse it whole; the cursor its last
 * page carries is saved after the snapshot is applied. With a cursor the run applies each page of changes and saves
 * that page's `next_cursor` only after the page is applied. Upserts are idempotent: an unchanged contact (its
 * fingerprint) writes nothing.
 *
 * Deletes. A deletion retires only the page that contact owns (soft delete, restorable for the purge window). Absence
 * from a snapshot counts as a delete only when the snapshot's last page had `full: true`. The delete floor: a snapshot
 * that is empty while the source owns contacts, or would delete more than 20% of them, writes nothing at all and stops
 * with apple_contacts_delete_floor. An incremental run applies each page's upserts and records its `op: delete` items
 * as pending deletions in the database before it sends the page's cursor back (the helper commits a page when its
 * cursor is presented, so a held page is never re-sent); at the run's end the pending deletions pass the same floor
 * together, against the contacts the source owns, or stay pending and the run ends with apple_contacts_delete_floor. A
 * later upsert of a pending contact cancels its deletion; a complete snapshot settles them all.
 * GBRAIN_ALLOW_MASS_RECONCILE=1 takes a real large deletion through; it never applies to an empty snapshot or to every
 * contact the source owns.
 *
 * Identity (identity-match.ts) links a contact page to the one person page with the same email or phone; two or more
 * are an identity review for the owner, saved before the cursor moves past the contact.
 *
 * Person pages get only person-facts.ts rows in their ## Facts fence (company, job title, groups), which only this
 * source updates or retires. The run reads every contact into memory, applies whatever the change history left out, and
 * works every page's rows out from that one copy, so nothing is owed across runs (#13336). A run writes none of them
 * when the read did not end complete, a contact failed, or the run was cancelled; a deletion that waits at the floor
 * leaves its rows. When a complete read takes longer than READ_BUDGET_MS the next ones are spaced out (nextReadAt) and
 * gbrain doctor shows the time (apple_contacts_full_read).
 *
 * Records: on a brain with a repository the source can record to Git (--record git with --dir; commits through the
 * door, connectors/api-source.ts); otherwise the database is the record. The source is owner-only.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import { OperationError } from '../ops/contract.ts';
import { runAppleContactsEnrichment, type EnrichDeps } from './enrich.ts';
import { withConnectorSync, pendingConnectorResult, type ManagedConnectorSync } from '../persistence/connector-sync.ts';
import { connectorIdentity } from '../persistence/connector-identity.ts';
import { abortsManagedRun, ConnectorHoldSession, connectorHoldsResult } from '../connectors/connector-hold-session.ts';
import { classifyConnectorError } from '../connectors/item-holds.ts';
import { connectorDbCursorKey, readConnectorDbCursor, writeConnectorDbCursor } from '../connectors/db-cursor.ts';
import { connectorRender } from '../connectors/connector-text.ts';
import { afterConnectorPublish, connectorDryRunResult, deleteConnectorPage, publishConnectorPage, runScoped, type ConnectorPublishCtx, type PublishSummary } from '../connectors/api-source.ts';
import { slugifyPath } from '../sync.ts';
import { decidedSets } from '../entities/identity-decisions.ts';
import type { IdentityMemberRef } from '../engine-sql/identity-decisions.ts';
import { applyContactPage } from '../contact-page-apply.ts';
import { listEntityIdentities } from '../entity-identity.ts';
import { parsePhoneCountryCode, PHONE_COUNTRY_CODE_CONFIG_KEY } from '../phone-key.ts';
import { appleContactsError, appleContactsHelper, AppleContactsCursorExpiredError, AppleContactsShapeDriftError, readAppleContactsToken, type AppleContactsHelper } from '../apple/contacts-client.ts';
import { appleBaseSlug, appleContactFingerprint, appleContactRender, appleTombstoneSlugs, renderAppleContactPage } from './render.ts';
import { APPLE_CONTACTS_LINK_ORIGIN, decidedDifferent, linkContactPage, readIdentityReviews, unlinkContact, writeIdentityReviews, type IdentityReview } from './identity-match.ts';
import { dropPersonFactHolders, reconcilePersonFacts, type AppliedFactsByPage } from './person-facts.ts';
import { nextReadAt, type FullRead } from './full-read.ts';
import { readPendingDeletes, writePendingDeletes, type HeldDeletes } from './review-status.ts';
import { APPLE_CONTACT_ID_KEY, APPLE_CONTACTS_DELETE_FLOOR, APPLE_CONTACTS_KIND, appleContactHoldKey, type AppleContact, type AppleContactChange, type AppleContactsSourceConfig } from './types.ts';

export interface AppleContactsState extends Record<string, unknown> {
  /** The helper's change-history cursor; null before the first complete snapshot. */
  cursor: string | null;
  /** Each contact's fingerprint as last written (contact id → fingerprint). */
  fps: Record<string, string>;
  /** What each person page was last brought to (person-facts.ts), so the next run writes only what a contact says anew. */
  facts?: AppliedFactsByPage;
  /** When facts was worked out, on the database's clock. */
  facts_at?: string;
  /** Contacts whose person page is owed until facts is first set: those an earlier gbrain left, and those that changed since; kept through runs that stop. */
  deferred?: string[];
  /** Contacts an earlier gbrain had listed for the owner, kept until facts is first set: one settled since may have facts on no page yet. */
  waited?: string[];
  /** The last complete read of every contact: when it ended and how long it took. */
  full_read?: FullRead;
  item_holds?: unknown;
}

const emptyState = (): AppleContactsState => ({ cursor: null, fps: {} });
/** Snapshot pages one run reads before it stops (at 200 a page, 200,000 contacts). */
const MAX_SNAPSHOT_PAGES = 1_000;

export interface AppleContactsSyncDeps {
  /** Test seam: a helper with its own transport or retry waits. */
  helper?: AppleContactsHelper;
  now?: () => number;
  log?: (line: string) => void;
  /** Test seam: the write route enrichment sends its batch to. */
  enrichSend?: EnrichDeps['send'];
}

interface Summary extends PublishSummary { status: 'synced' | 'partial'; failedFiles: number }

function deleteFloor(sourceId: string, why: string, held = false): OperationError {
  return appleContactsError('apple_contacts_delete_floor',
    `Apple Contacts source ${sourceId}: ${why} ${held ? 'No contact was deleted: the deletions are kept pending (gbrain sync status lists them) and apply on a later run once they are under the floor, or cancel when the contacts come back.'
      : 'Nothing was written and the saved cursor is unchanged.'} A revoked grant or a half-empty Contacts store cannot wipe the source.`,
    `Check Contacts on the Mac (and that GBrain Helper can read it), then run gbrain sync --source ${sourceId} again. If the deletions are real, run it once with GBRAIN_ALLOW_MASS_RECONCILE=1 (it never lets an empty snapshot through).`);
}

/** A failure that stops the whole run (the helper, the token, the floor, a shape drift, a cancel), never one contact. */
const stopsRun = (error: unknown) => runScoped(error) || error instanceof AppleContactsShapeDriftError
  || (error instanceof OperationError && error.code.startsWith('apple_contacts_'));

/** The snapshot's delete floor, checked before anything is written. */
async function checkSnapshotFloor(sourceId: string, owned: number, live: number, deletes: number): Promise<void> {
  if (owned === 0) return;
  if (live === 0) throw deleteFloor(sourceId, `the snapshot holds no contact with an email or a phone while the source owns ${owned} contact(s).`);
  if (deletes >= owned) throw deleteFloor(sourceId, `the snapshot would delete every one of the ${owned} contacts the source owns.`);
  const { massReconcileAllowed } = await import('../../commands/sync.ts');
  if (deletes > owned * APPLE_CONTACTS_DELETE_FLOOR && !massReconcileAllowed()) {
    throw deleteFloor(sourceId, `the snapshot would delete ${deletes} of the ${owned} contacts the source owns (more than ${APPLE_CONTACTS_DELETE_FLOOR * 100}%).`);
  }
}

export async function runAppleContactsSync(engine: BrainEngine, sourceId: string, cfg: AppleContactsSourceConfig, opts: SyncOpts, deps: AppleContactsSyncDeps = {}): Promise<SyncResult> {
  if ((opts as SyncOpts & { resetCheckpoint?: boolean }).resetCheckpoint) {
    throw new OperationError('invalid_params', '--reset-checkpoint does not apply to an Apple Contacts source.',
      `Run gbrain sync --source ${sourceId} --full instead: it reads every contact from GBrain Helper again, under the delete floor.`);
  }
  const result = await withConnectorSync(engine, sourceId, APPLE_CONTACTS_KIND, cfg, opts,
    async (managed, options) => options.dryRun ? connectorDryRunResult('Apple Contacts', sourceId) : runInner(engine, sourceId, cfg, options, managed, deps), pendingConnectorResult);
  // Enrichment reads what the pull just wrote, so it runs only after a clean one; its failure never fails the pull.
  if (opts.dryRun || (result.status !== 'synced' && result.status !== 'up_to_date')) return result;
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const countryCode = parsePhoneCountryCode(await engine.getConfig(PHONE_COUNTRY_CODE_CONFIG_KEY));
    const record = await runAppleContactsEnrichment(engine, sourceId, cfg, countryCode, { send: deps.enrichSend, now: deps.now });
    if (record?.note) log('[apple-contacts] ' + sourceId + ': enrichment: ' + record.note + ': gbrain apple-contacts enrich status --source ' + sourceId);
  } catch (error) {
    if (runScoped(error)) throw error;
    log('[apple-contacts] ' + sourceId + ': enrichment did not run: ' + (error instanceof Error ? error.message : String(error)));
  }
  return result;
}

/** The slug and exact keys of a contact's own live page. */
async function storedContact(engine: BrainEngine, sourceId: string, id: string): Promise<{ slug: string; emails: string[]; phones: string[] } | null> {
  const [page] = await engine.executeRaw<{ slug: string; frontmatter: Record<string, unknown> }>(
    `SELECT slug, frontmatter FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'${APPLE_CONTACT_ID_KEY}'=$2 LIMIT 1`, [sourceId, id]);
  if (!page) return null;
  const fm = typeof page.frontmatter === 'string' ? JSON.parse(page.frontmatter) as Record<string, unknown> : page.frontmatter;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  return { slug: page.slug, emails: list(fm.emails), phones: list(fm.phones) };
}

/** Where a contact's own live page is, or null when it has none. */
const contactPath = async (engine: BrainEngine, sourceId: string, id: string) => (await engine.executeRaw<{ source_path: string | null }>(
  `SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'${APPLE_CONTACT_ID_KEY}'=$2 LIMIT 1`, [sourceId, id]))[0]?.source_path ?? null;
/** The contacts that have a live page in this source. */
const contactsWithPage = async (engine: BrainEngine, sourceId: string) => new Set((await engine.executeRaw<{ id: string }>(
  `SELECT frontmatter->>'${APPLE_CONTACT_ID_KEY}' AS id FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter ? '${APPLE_CONTACT_ID_KEY}'`, [sourceId])).map(r => r.id));
const contactsOf = (items: Map<string, AppleContactChange>) => new Map([...items.values()].flatMap(i => (i.op === 'upsert' ? [[i.id, i.contact] as const] : [])));

/** The refusal of a page the owner purged: typed by the write path, or raised by the pages guard in the database. */
const purgedContent = (error: unknown) => classifyConnectorError(error).code === 'purged_content' || (error instanceof Error && error.message.startsWith('purged_content: '));

/** Every contact, page by page while `meta.more`; nothing is written. A read that ended complete is timed in state.full_read. */
async function readAllContacts(helper: AppleContactsHelper, sourceId: string, state: AppleContactsState, run: { signal?: AbortSignal; now: () => number; log: (line: string) => void }) {
  const started = run.now();
  const items = new Map<string, AppleContactChange>();
  let cursor: string | null = null;
  let meta = { nextCursor: null as string | null, more: true, full: false };
  for (let pages = 0; meta.more; pages++) {
    if (pages >= MAX_SNAPSHOT_PAGES) throw appleContactsError('apple_contacts_helper_error', `The Apple Contacts snapshot for ${sourceId} ran past ${MAX_SNAPSHOT_PAGES} pages. Nothing was written.`,
      'Report this with gbrain doctor --json; the helper may be returning the same page again.');
    const page = await helper.changes(cursor, run.signal);
    for (const item of page.items) items.set(item.id, item);
    meta = page.meta;
    cursor = page.meta.nextCursor;
  }
  if (meta.full) state.full_read = { at: new Date(run.now()).toISOString(), ms: run.now() - started };
  else run.log(`[apple-contacts] ${sourceId}: the snapshot did not end with full:true; nothing is deleted for being absent and no person page is changed`);
  return { items, meta };
}

async function runInner(engine: BrainEngine, sourceId: string, cfg: AppleContactsSourceConfig, opts: SyncOpts,
  managed: ManagedConnectorSync | null, deps: AppleContactsSyncDeps): Promise<SyncResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const runId = randomUUID();
  const signal = opts.signal;
  const helper = deps.helper ?? appleContactsHelper({ sourceId, cfg, token: readAppleContactsToken(sourceId, cfg.tokenFile) });

  const [source] = await engine.executeRaw<{ incarnation: string; local_path: string | null; config: Record<string, unknown> }>(
    'SELECT incarnation::text AS incarnation,local_path,config FROM sources WHERE id=$1', [sourceId]);
  const identity = connectorIdentity(APPLE_CONTACTS_KIND, source!.config, source!.local_path);
  const cursorKey = connectorDbCursorKey(sourceId, source!.incarnation, identity);
  const state: AppleContactsState = managed ? { ...emptyState(), ...managed.state<AppleContactsState>(emptyState()) }
    : { ...emptyState(), ...(await readConnectorDbCursor(engine, cursorKey)).state as AppleContactsState | null };
  // Not caught: with the wrong country code a phone number matches the wrong people, so the run stops before it writes.
  const countryCode = parsePhoneCountryCode(await engine.getConfig(PHONE_COUNTRY_CODE_CONFIG_KEY));

  const summary: Summary = { status: 'synced', added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0, failedFiles: 0 };
  const holds = await ConnectorHoldSession.open(engine, sourceId, managed, emptyState(), state.item_holds, { full: opts.full });
  const ctx: ConnectorPublishCtx = { engine, sourceId, managed, summary, label: 'Apple Contacts', tag: APPLE_CONTACTS_KIND, record: cfg.record, dir: cfg.dir, gated: true };
  const reviews = new Map((await readIdentityReviews(engine, sourceId)).map(r => [r.contact_id, r]));
  let apart: IdentityMemberRef[][] | undefined;
  const reviewsKey = () => JSON.stringify([...reviews.values()].map(r => [r.contact_id, r.slug, r.candidates.map(c => [c.source_id, c.slug]), r.decided ?? null]).sort());
  let savedReviews = reviewsKey();
  const recheck = !!opts.full || !state.cursor;
  if (!state.facts && reviews.size) state.waited = [...new Set([...state.waited ?? [], ...reviews.keys()])].sort();
  const owed = new Set(state.deferred ?? []);
  const touched = new Set<string>();
  /** Contacts the helper reported deleted whose deletion waits for the end of the run (the delete floor), kept in the database. */
  const pendingRow = await readPendingDeletes(engine, sourceId);
  const pending = new Set(pendingRow.ids);
  const persistPending = (held: HeldDeletes | null) => writePendingDeletes(engine, sourceId, [...pending].sort(), held);
  const floor: { refusal: OperationError | null } = { refusal: null };
  let blocked = false;

  const changedSinceUpgrade = () => new Set(opts.full ? owed : [...owed, ...touched]);
  const save = async (final: boolean) => {
    if (!state.facts) state.deferred = [...changedSinceUpgrade()].sort();
    // A waiting contact is listed before the cursor moves past it.
    if (reviewsKey() !== savedReviews) { await writeIdentityReviews(engine, sourceId, [...reviews.values()]); savedReviews = reviewsKey(); }
    if (managed) { await managed.saveState(state, final && summary.status === 'synced'); return; }
    await writeConnectorDbCursor(engine, cursorKey, state, final ? { run_id: runId, finished_at: new Date(now()).toISOString(),
      counts: { added: summary.added, modified: summary.modified, deleted: summary.deleted, failed: summary.failedFiles, identity_reviews: [...reviews.values()].filter(r => !r.decided).length } } : undefined);
  };

  const ownerOf = async (relPath: string): Promise<string | null> => {
    const slug = slugifyPath(relPath);
    const page = managed ? await managed.page(slug) : await engine.getPage(slug, { sourceId });
    if (page) return typeof page.frontmatter?.[APPLE_CONTACT_ID_KEY] === 'string' ? page.frontmatter[APPLE_CONTACT_ID_KEY] as string : 'hand-authored';
    if (cfg.record === 'git' && cfg.dir && existsSync(join(cfg.dir, relPath))) {
      return readFileSync(join(cfg.dir, relPath), 'utf8').match(/^apple_contact_id:\s*"([^"]+)"/m)?.[1] ?? 'hand-authored';
    }
    return null;
  };
  const existingPath = (id: string) => contactPath(engine, sourceId, id);
  const ownedContacts = () => contactsWithPage(engine, sourceId);

  const unlinkOurs = async (slug: string) => {
    const current = (await listEntityIdentities(engine, { slug, slugSourceId: sourceId })).find(m => m.slug === slug && m.source_id === sourceId);
    if (current?.established_by === APPLE_CONTACTS_LINK_ORIGIN) await unlinkContact(engine, current.entity_id, slug, sourceId);
  };
  const removePage = async (relPath: string) => {
    await unlinkOurs(slugifyPath(relPath));
    await deleteConnectorPage(ctx, relPath, `apple-contacts(${sourceId}): remove ${relPath}`, 'the contact was deleted in Apple Contacts', { soft: true });
  };
  const io = (id: string, render: ReturnType<typeof appleContactRender> | null, onWrite: (relPath: string) => void) => ({
    existingPath: () => existingPath(id),
    owner: ownerOf,
    baseSlug: () => (render ? appleBaseSlug(render, cfg.contactsDir) : null),
    tombstoneSlugs: () => appleTombstoneSlugs(id, cfg.contactsDir),
    render: (disambiguate: boolean) => (render ? renderAppleContactPage(render, disambiguate, cfg.contactsDir) : null),
    write: async (relPath: string, markdown: string) => {
      await publishConnectorPage(ctx, { relPath, markdown: connectorRender(markdown, { path: relPath, [APPLE_CONTACT_ID_KEY]: id }),
        commitMessage: `apple-contacts(${sourceId}): ${relPath}`, privateMessage: `apple-contacts(${sourceId}): ${relPath} is private; database only`,
        retireReason: 'the contact changed in Apple Contacts' });
      const slug = slugifyPath(relPath);
      const landed = managed ? await managed.page(slug) : await engine.getPage(slug, { sourceId });
      if (landed?.frontmatter?.[APPLE_CONTACT_ID_KEY] !== id) return null;
      onWrite(relPath);
      return slug;
    },
    remove: removePage,
    skippedHandAuthored: (relPath: string) => log(`[apple-contacts] skipping hand-authored ${relPath}`),
    applied: () => {},
  });

  /** Link (or unlink) one contact page, or list it for the owner. */
  const decideIdentity = async (id: string, slug: string, emails: string[], phones: string[]) => {
    apart ??= decidedSets(await engine.listIdentityDecisions()).apart;
    const link = await linkContactPage(engine, sourceId, slug, emails, phones, countryCode, { apart });
    if (link.outcome === 'many' && !link.otherWriter) reviews.set(id, { contact_id: id, slug, candidates: link.candidates! });
    else reviews.delete(id);
  };

  const applyUpsert = async (contact: AppleContact) => {
    const render = appleContactRender(contact);
    if (!renderAppleContactPage(render, false, cfg.contactsDir)) {
      // A contact left with no email and no phone has no page: the one it owned waits for the delete floor like a deletion.
      if (await existingPath(contact.id) !== null) pending.add(contact.id);
      else { pending.delete(contact.id); delete state.fps[contact.id]; }
      return;
    }
    pending.delete(contact.id);
    let written: string | null = null;
    if (!await applyContactPage(contact.id, false, io(contact.id, render, relPath => { written = relPath; }))) return;
    touched.add(contact.id);
    const slug = written !== null ? slugifyPath(written) : null;
    if (slug) await decideIdentity(contact.id, slug, render.data.emails, render.data.phones);
    else reviews.delete(contact.id);
    state.fps[contact.id] = appleContactFingerprint(contact);
  };
  const applyDelete = async (id: string) => {
    await applyContactPage(id, true, io(id, null, () => {}));
    touched.add(id);
    reviews.delete(id);
    delete state.fps[id];
  };

  const handle = async (change: AppleContactChange) => {
    const key = appleContactHoldKey(change.id);
    const version = change.op === 'upsert' ? appleContactFingerprint(change.contact) : 'delete';
    if (!holds.shouldAttempt(key, version)) return;
    try {
      if (change.op === 'upsert') await applyUpsert(change.contact); else await applyDelete(change.id);
      holds.succeed(key);
    } catch (error) {
      if (stopsRun(error) || (managed && abortsManagedRun(error))) throw error;
      const wasHeld = holds.isHeld(key);
      summary.failedFiles++;
      await holds.fail(key, error, { version, slug: null });
      log(`[apple-contacts] contact ${JSON.stringify(change.id)} failed: ${error instanceof Error ? error.message : String(error)}`);
      // A purged page is the owner's decision: it stays away and holds back nothing but its own contact.
      if (!wasHeld && !purgedContent(error)) blocked = true;
    }
  };

  const hasPage = (contact: AppleContact) => renderAppleContactPage(appleContactRender(contact), false, cfg.contactsDir) !== null;

  /** No cursor: read the whole snapshot, check the floor, then apply it. Returns every contact when it ended with full:true. */
  const snapshot = async (): Promise<Map<string, AppleContact> | null> => {
    const { items, meta } = await readAllContacts(helper, sourceId, state, { signal, now, log });
    const owned = await ownedContacts();
    const upserts = [...items.values()].filter((i): i is Extract<AppleContactChange, { op: 'upsert' }> => i.op === 'upsert');
    // A contact with no email and no phone renders no page: the page it owned is a deletion, counted against the floor.
    const blank = new Set(upserts.filter(i => !hasPage(i.contact)).map(i => i.id));
    const deletes = new Set([...items.values()].filter(i => (i.op === 'delete' || blank.has(i.id)) && owned.has(i.id)).map(i => i.id));
    if (meta.full) for (const id of owned) if (!items.has(id) || items.get(id)!.op === 'delete') deletes.add(id);
    await checkSnapshotFloor(sourceId, owned.size, upserts.length - blank.size, deletes.size);
    for (const change of upserts) pending.delete(change.id);
    for (const change of upserts) {
      if (signal?.aborted) return null;
      if (blank.has(change.id)) continue;
      if (!opts.full && owned.has(change.id) && state.fps[change.id] === appleContactFingerprint(change.contact)) continue;
      await handle(change);
    }
    for (const id of deletes) await handle({ op: 'delete', id });
    if (meta.full) for (const id of Object.keys(state.fps)) if (items.get(id)?.op !== 'upsert' && !owned.has(id)) delete state.fps[id];
    // A complete snapshot settles every pending deletion: what it does not hold was deleted above, under its own floor.
    if (meta.full && !blocked) pending.clear();
    await persistPending(pending.size ? pendingRow.held : null);
    if (!blocked) state.cursor = meta.nextCursor;
    return meta.full ? contactsOf(items) : null;
  };

  /**
   * After the changes: every contact again, for the person pages. A contact the change history did not bring as it is
   * now (it changed since, or the helper passed over it) is applied here. Null when the read is not due or not complete.
   */
  const readEveryone = async (): Promise<Map<string, AppleContact> | null> => {
    const due = nextReadAt(state.full_read);
    if (now() < due) {
      log(`[apple-contacts] ${sourceId}: the last read of every contact took ${(state.full_read!.ms / 1000).toFixed(1)} s, so person pages are next updated after ${new Date(due).toISOString()} (gbrain sync --source ${sourceId} --full does it now)`);
      return null;
    }
    const { items, meta } = await readAllContacts(helper, sourceId, state, { signal, now, log });
    if (!meta.full) return null;
    const contacts = contactsOf(items), owned = await ownedContacts(), waiting = pending.size;
    let absent = false;
    for (const [id, contact] of contacts) {
      if (signal?.aborted) return null;
      if (!hasPage(contact)) { if (owned.has(id) && !pending.has(id)) { pending.add(id); absent = true; } continue; }
      pending.delete(id);
      if (state.fps[id] !== appleContactFingerprint(contact)) await handle({ op: 'upsert', id, contact });
    }
    for (const id of owned) if (!contacts.has(id) && !pending.has(id)) { pending.add(id); absent = true; }
    if (blocked) return null;
    if (absent || pending.size !== waiting) { await persistPending(pendingRow.held); await settlePending(); }
    // A read the delete floor refused moves nothing: the changes are asked for again from the same place.
    if (!floor.refusal) state.cursor = meta.nextCursor ?? state.cursor;
    return contacts;
  };

  /** A saved cursor: apply each page of changes, saving its next_cursor once it is applied. */
  const incremental = async (): Promise<Map<string, AppleContact> | null> => {
    let cursor = state.cursor;
    for (;;) {
      let page;
      try { page = await helper.changes(cursor, signal); } catch (error) {
        if (!(error instanceof AppleContactsCursorExpiredError)) throw error;
        log(`[apple-contacts] ${sourceId}: the helper no longer knows the saved cursor (410 cursor_expired, or 400 bad_param); reading a full snapshot`);
        state.cursor = null;
        return snapshot();
      }
      for (const change of page.items) {
        if (change.op === 'upsert') { await handle(change); continue; }
        // A deletion is recorded, not applied: the run's deletions pass the delete floor together at the end.
        if (await existingPath(change.id) !== null) pending.add(change.id);
        else delete state.fps[change.id];
      }
      if (blocked || signal?.aborted) return null;
      // The page is applied (upserts written, deletions pending in the database) before its cursor goes back.
      await persistPending(pendingRow.held);
      state.cursor = page.meta.nextCursor ?? cursor;
      cursor = state.cursor;
      await save(false);
      if (!page.meta.more) break;
    }
    await settlePending();
    return blocked || signal?.aborted ? null : readEveryone();
  };

  /** The end of an incremental run: apply the pending deletions when they pass the delete floor, else keep them. */
  const settlePending = async () => {
    floor.refusal = null;
    const owned = await ownedContacts();
    // A page already gone is a deletion a stopped run applied: the contact is no longer one of the source's.
    for (const id of [...pending]) if (!owned.has(id)) { pending.delete(id); delete state.fps[id]; }
    if (!pending.size) { if (pendingRow.ids.length || pendingRow.held) await persistPending(null); return; }
    const { massReconcileAllowed } = await import('../../commands/sync.ts');
    const all = pending.size >= owned.size;
    if (all || (pending.size > owned.size * APPLE_CONTACTS_DELETE_FLOOR && !massReconcileAllowed())) {
      await persistPending({ code: 'apple_contacts_delete_floor', contacts: pending.size, owned: owned.size, since: pendingRow.held?.since ?? new Date(now()).toISOString() });
      floor.refusal = deleteFloor(sourceId, all ? `the helper reported every one of the ${owned.size} contacts the source owns as deleted.`
        : `the helper reported ${pending.size} of the ${owned.size} contacts the source owns as deleted (more than ${APPLE_CONTACTS_DELETE_FLOOR * 100}%).`, true);
      log(`[apple-contacts] ${floor.refusal.message}`);
      return;
    }
    for (const id of [...pending]) await handle({ op: 'delete', id });
    for (const id of [...pending]) if (await existingPath(id) === null) pending.delete(id);
    await persistPending(null);
  };

  try {
    const contacts = opts.full || !state.cursor ? await snapshot() : await incremental();

    // Contacts waiting for the owner that this run did not reach are decided again from their own pages.
    for (const id of new Set([...reviews.keys(), ...owed])) {
      if (touched.has(id)) continue;
      const page = await storedContact(engine, sourceId, id);
      if (page) await decideIdentity(id, page.slug, page.emails, page.phones); else reviews.delete(id);
    }
    for (const review of reviews.values()) {
      if (await decidedDifferent(engine, review.candidates)) review.decided = 'different'; else delete review.decided;
    }
    const waiting = [...reviews.values()].filter(r => !r.decided).length;
    if (waiting) log(`[apple-contacts] ${sourceId}: ${waiting} contact(s) match two or more people and wait for the owner: gbrain sync status --source ${sourceId}`);

    if (contacts && !blocked && !signal?.aborted) {
      const { applied, appliedAt, ambiguous } = await reconcilePersonFacts(engine, sourceId, {
        contacts, countryCode, contactsDir: cfg.contactsDir, applied: state.facts, appliedAt: state.facts_at, owed: changedSinceUpgrade(), waited: new Set(state.waited), recheck, log, held: new Set(holds.holds.heldKeys().map(k => k.slice(appleContactHoldKey('').length))),
        failed: (slug, error) => {
          if (stopsRun(error)) throw error;
          summary.failedFiles++;
          log('[apple-contacts] ' + sourceId + ': the facts on ' + slug + ' were not updated: ' + (error instanceof Error ? error.message : String(error)));
        },
      });
      Object.assign(state, { facts: applied, facts_at: appliedAt, deferred: undefined, waited: undefined });
      // A second person page with the contact's email or phone came later: the owner decides, and its facts stay until then.
      for (const id of ambiguous) {
        const page = reviews.has(id) ? null : await storedContact(engine, sourceId, id);
        if (page) await decideIdentity(id, page.slug, page.emails, page.phones);
      }
    } else if (blocked) log(`[apple-contacts] ${sourceId}: a contact could not be applied, so no person page was changed; the next run works them out again`);

    if (summary.failedFiles > 0 || blocked || floor.refusal) summary.status = 'partial';
    state.item_holds = holds.finish();
    await save(true);
    if (state.facts) await dropPersonFactHolders(engine, sourceId);
    await holds.complete();
    if (!managed) await engine.executeRaw('UPDATE sources SET last_sync_at=now() WHERE id=$1', [sourceId]).catch(() => undefined);
  } catch (error) {
    if (stopsRun(error) && !(error as { name?: string }).name?.startsWith('Lock')) {
      try { state.item_holds = holds.holds.finish().state; await save(false); } catch { /* the original error is what the caller sees */ }
    }
    throw error;
  }

  // Contact cards are structured fields, not prose: no fact extraction; embeddings as every connector page gets them.
  await afterConnectorPublish(ctx, { ...opts, noExtract: true });
  // Deletions the floor held: the run's other changes are applied and its cursor saved; the named error is the result.
  if (floor.refusal) throw floor.refusal;
  return {
    status: summary.status === 'partial' ? 'partial' : summary.added + summary.modified + summary.deleted > 0 ? 'synced' : 'up_to_date',
    fromCommit: null, toCommit: '', added: summary.added, modified: summary.modified, deleted: summary.deleted, renamed: 0,
    chunksCreated: summary.chunksCreated, embedded: summary.embedded, pagesAffected: summary.pagesAffected,
    ...(summary.failedFiles > 0 ? { failedFiles: summary.failedFiles } : {}),
    ...(summary.status === 'partial' ? { filesImported: summary.added + summary.modified, reason: summary.failedFiles > 0 ? 'connector_item_failures' as const : 'connector_partial' as const } : {}),
    ...connectorHoldsResult(sourceId, holds.summary()),
  };
}
