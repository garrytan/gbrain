/**
 * #13087: when Google Calendar events, Google Contacts, Apple Contacts, or Gmail
 * threads move to a new slug during sync (title change, reschedule, contact
 * rename, or thread slug change), brain-added memory and privacy must survive:
 *   - `remember` facts (preserving exact trust_tier and write_origin; never
 *     downgraded to external_untrusted or expired/retired)
 *   - `add_tag` tags (preserving tag_source = 'added' across move and follow-up sync)
 *   - `add_timeline_entry` rows
 *   - `add_link` edges (outgoing, dated link_transitions/link_relationships, and incoming)
 *   - `slug_aliases` rename redirect so lookups by the old slug resolve to the new slug
 *   - `visibility: private` (kept hidden from remote callers; zero disk/Git plaintext
 *     on strict canonical:git managed sources)
 *   - `A -> B -> A` re-rename round-trips (soft-deleted tombstone at A must not block carry)
 *   - purge-tombstone screen intact (moving a page carrying facts + privacy onto a
 *     purged target slug refuses and leaves the old page and all memory untouched)
 *
 * Runs on PGLite always and real PostgreSQL 16 when DATABASE_URL is set
 * (test/postgres-unit-arms.txt), across both unmanaged and managed brains,
 * using synthetic fixtures and zero network.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { calendarRelPath, threadRelPath } from '../src/core/google/google-render.ts';
import type { CalendarEventData, GmailThreadData } from '../src/core/google/types.ts';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { ManagedConnectorSync } from '../src/core/persistence/connector-sync.ts';
import { assertMovedSnapshotUnchanged } from '../src/core/persistence/connector-sync-move.ts';
import { applyCarriedPrivacyFrontmatter, carryPrivacyIntoMarkdown, migrateMovedConnectorPage } from '../src/core/connectors/page-move.ts';
import { clearPolicyInvalid, markPolicyInvalid, proposeRevision } from '../src/core/access/policy.ts';
import { deleteConnectorPage, publishConnectorPage } from '../src/core/connectors/api-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { intentCarriesContent, intentCarriesPurgedContent } from '../src/core/persistence/purged-intent.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { isPrivacyPrivatePage } from '../src/core/search/private-visibility.ts';
import { labelGuardTier, raisePageLabelGuard } from '../src/core/trust/page-write.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { initStrictCheckout, strictSource } from './helpers/strict-door-census.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { ContactsStub, STUB_TOKEN, type StubContact } from './helpers/apple-contacts-stub.ts';
import {
  contact,
  createConnectorFixture,
  json,
  options,
  settleConnectorWrites,
  withGoogleAccount,
} from './helpers/connector-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ACCOUNT = 'owner@example.invalid';
const CONTACTS_CFG = { kind: 'google', g_account: ACCOUNT, g_services: 'contacts', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' };
const CALENDAR_CFG = { ...CONTACTS_CFG, g_services: 'calendar' };
const GMAIL_CFG = { ...CONTACTS_CFG, g_services: 'gmail', g_history_days: 30 };

async function callOp(
  engine: BrainEngine,
  sourceId: string,
  name: string,
  params: Record<string, unknown>,
  remote = false,
): Promise<{ isError: boolean; body: Record<string, any> }> {
  const res = await dispatchToolCall(engine, name, params, { remote, sourceId });
  const text = res.content[0]?.text ?? '{}';
  let body: Record<string, any>;
  try { body = JSON.parse(text) as Record<string, any>; } catch { body = { raw: text }; }
  return { isError: res.isError === true, body };
}

async function seedCompanionPage(engine: BrainEngine, sourceId: string, slug: string, title: string, managed: boolean) {
  if (managed) {
    const put = await callOp(engine, sourceId, 'put_page', {
      slug,
      content: `---\ntitle: ${title}\ntype: company\n---\n# ${title}\n\nSynthetic partner organization.\n`,
    }, false);
    expect(put.isError).toBe(false);
    await settleConnectorWrites(engine, sourceId);
    return;
  }
  await engine.putPage(slug, {
    type: 'company',
    title,
    compiled_truth: `# ${title}\n\nSynthetic partner organization.`,
    timeline: '',
    frontmatter: { title, type: 'company' },
  } as never, { sourceId } as never);
}

interface AttachedMemory {
  remoteFact: string;
  localFact: string;
  remoteTier: string;
  localTier: string;
  remoteOrigin: unknown;
  localOrigin: unknown;
  remoteValidFrom: string | null;
  localValidFrom: string | null;
  tag: string;
  timelineSummary: string;
  outgoingTarget: string;
  incomingSource: string;
}

async function attachBrainMemory(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  managed: boolean,
  prefix: string,
  opts: { markPrivate?: boolean; addDatedLink?: boolean; skipRemoteRemember?: boolean } = {},
): Promise<AttachedMemory> {
  const outgoingTarget = `companies/${prefix}-partner`;
  const incomingSource = `companies/${prefix}-referring`;
  await seedCompanionPage(engine, sourceId, outgoingTarget, `${prefix} Partner Co`, managed);
  await seedCompanionPage(engine, sourceId, incomingSource, `${prefix} Referring Co`, managed);

  const remoteFact = `${prefix} remote agent decision: budget cap is 420 units`;
  const localFact = `${prefix} operator note: follow up before quarter close`;
  const tag = `${prefix}-vip-followup`;
  const timelineSummary = `${prefix} milestone reviewed with founder`;

  // 1. Remote MCP remember -> agent_written trust tier (must NOT downgrade to external_untrusted)
  if (!opts.skipRemoteRemember) {
    const rRemote = await callOp(engine, sourceId, 'remember', {
      fact: remoteFact,
      entity: slug,
      provenance: 'chat-session-remote',
      visibility: 'world',
    }, true);
    expect(rRemote.isError).toBe(false);
  }

  // 2. Local remember -> operator_curated trust tier (must NOT downgrade to external_untrusted)
  const rLocal = await callOp(engine, sourceId, 'remember', {
    fact: localFact,
    entity: slug,
    provenance: 'operator-cli-note',
    visibility: 'world',
  }, false);
  expect(rLocal.isError).toBe(false);

  // 3. Brain-added tag (tag_source = 'added')
  const rTag = await callOp(engine, sourceId, 'add_tag', { slug, tag }, false);
  expect(rTag.isError).toBe(false);

  // 4. Brain-added timeline entry
  const rTl = await callOp(engine, sourceId, 'add_timeline_entry', {
    slug,
    date: '2026-12-20',
    summary: timelineSummary,
    source: 'notes/meeting-log',
  }, false);
  expect(rTl.isError).toBe(false);

  // 5. Outgoing add_link (optionally dated -> link_transitions + link_relationships)
  const rOut = await callOp(engine, sourceId, 'add_link', {
    from: slug,
    to: outgoingTarget,
    link_type: 'works_at',
    context: `${prefix} primary relationship`,
    ...(opts.addDatedLink ? { valid_from: '2026-01-15' } : {}),
  }, false);
  expect(rOut.isError).toBe(false);

  // 6. Incoming add_link from companion page -> slug
  const rIn = await callOp(engine, sourceId, 'add_link', {
    from: incomingSource,
    to: slug,
    link_type: 'works_at',
    context: `${prefix} incoming referral`,
  }, false);
  expect(rIn.isError).toBe(false);

  // 7. Mark visibility: private when requested
  if (opts.markPrivate) {
    const got = await callOp(engine, sourceId, 'get_page', { slug, include_content: true }, false);
    expect(got.isError).toBe(false);
    const raw = String(got.body.content ?? '');
    const withPriv = /^---\n/.test(raw)
      ? raw.replace(/^---\n/, '---\nvisibility: private\n')
      : `---\nvisibility: private\n---\n${raw}`;
    const put = await callOp(engine, sourceId, 'put_page', {
      slug,
      content: withPriv,
      ...(got.body.revision ? { expected_revision: got.body.revision } : {}),
    }, false);
    expect(put.isError).toBe(false);
  }

  if (managed) {
    await settleConnectorWrites(engine, sourceId);
    await disposePersistenceConsumer(engine);
  }

  const factRows = await engine.executeRaw<{ fact: string; trust_tier: string; write_origin: unknown; valid_from: string | null }>(
    'SELECT fact, trust_tier, write_origin, valid_from FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL',
    [sourceId, slug],
  );
  const rf = opts.skipRemoteRemember ? undefined : factRows.find((r) => r.fact === remoteFact);
  const lf = factRows.find((r) => r.fact === localFact);
  if (!opts.skipRemoteRemember) {
    expect(rf).toBeDefined();
    expect(rf!.trust_tier).not.toBe('external_untrusted');
  }
  expect(lf).toBeDefined();
  expect(lf!.trust_tier).not.toBe('external_untrusted');

  const isoOrNull = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
  return {
    remoteFact: opts.skipRemoteRemember ? '' : remoteFact,
    localFact,
    remoteTier: rf?.trust_tier ?? '',
    localTier: lf!.trust_tier,
    remoteOrigin: rf?.write_origin ?? null,
    localOrigin: lf!.write_origin,
    remoteValidFrom: isoOrNull(rf?.valid_from),
    localValidFrom: isoOrNull(lf!.valid_from),
    tag,
    timelineSummary,
    outgoingTarget,
    incomingSource,
  };
}

async function assertMemoryPreserved(
  engine: BrainEngine,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
  mem: AttachedMemory,
  opts: { expectPrivate?: boolean; expectDatedLink?: boolean; checkAlias?: boolean } = {},
) {
  const newPage = await engine.getPage(newSlug, { sourceId });
  expect(newPage).not.toBeNull();
  const newPageId = Number(newPage!.id);

  // 1. Facts exist under newSlug, active, with exact preserved trust_tier, write_origin, and valid_from
  const facts = await engine.executeRaw<{
    fact: string;
    entity_slug: string | null;
    source_markdown_slug: string | null;
    trust_tier: string;
    write_origin: unknown;
    valid_from: string | null;
    expired_at: string | null;
  }>(
    'SELECT fact, entity_slug, source_markdown_slug, trust_tier, write_origin, valid_from, expired_at FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL',
    [sourceId, newSlug],
  );
  const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
  const rf = mem.remoteFact ? facts.find((f) => f.fact === mem.remoteFact) : undefined;
  const lf = facts.find((f) => f.fact === mem.localFact);
  if (mem.remoteFact) {
    expect(rf).toBeDefined();
    expect(rf!.trust_tier).toBe(mem.remoteTier);
    expect(rf!.write_origin).toEqual(mem.remoteOrigin);
    expect(iso(rf!.valid_from)).toBe(mem.remoteValidFrom);
    expect(rf!.source_markdown_slug).toBe(newSlug);
  }
  expect(lf).toBeDefined();
  expect(lf!.trust_tier).toBe(mem.localTier);
  expect(lf!.write_origin).toEqual(mem.localOrigin);
  expect(iso(lf!.valid_from)).toBe(mem.localValidFrom);
  expect(lf!.source_markdown_slug).toBe(newSlug);

  // Zero active facts left stranded on oldSlug
  const strandedFacts = await engine.executeRaw<{ id: number }>(
    'SELECT id FROM facts WHERE source_id = $1 AND (entity_slug = $2 OR source_markdown_slug = $2) AND expired_at IS NULL',
    [sourceId, oldSlug],
  );
  expect(strandedFacts).toEqual([]);

  // 2. Tag preserved with tag_source = 'added'
  const tags = await engine.executeRaw<{ tag: string; tag_source: string | null }>(
    'SELECT tag, tag_source FROM tags WHERE page_id = $1 AND tag = $2',
    [newPageId, mem.tag],
  );
  expect(tags).toEqual([{ tag: mem.tag, tag_source: 'added' }]);

  // 3. Timeline entry preserved on newPageId
  const timeline = await engine.executeRaw<{ summary: string }>(
    'SELECT summary FROM timeline_entries WHERE page_id = $1 AND summary = $2',
    [newPageId, mem.timelineSummary],
  );
  expect(timeline.length).toBeGreaterThanOrEqual(1);

  // 4. Outgoing and incoming links preserved
  const outLinks = await engine.executeRaw<{ to_slug: string; link_type: string }>(
    `SELECT p.slug AS to_slug, l.link_type
       FROM links l JOIN pages p ON p.id = l.to_page_id
      WHERE l.from_page_id = $1 AND p.slug = $2 AND l.link_type = 'works_at'`,
    [newPageId, mem.outgoingTarget],
  );
  expect(outLinks.length).toBeGreaterThanOrEqual(1);

  const inLinks = await engine.executeRaw<{ from_slug: string; link_type: string }>(
    `SELECT p.slug AS from_slug, l.link_type
       FROM links l JOIN pages p ON p.id = l.from_page_id
      WHERE l.to_page_id = $1 AND p.slug = $2 AND l.link_type = 'works_at'`,
    [newPageId, mem.incomingSource],
  );
  expect(inLinks.length).toBeGreaterThanOrEqual(1);

  if (opts.expectDatedLink) {
    const targetPage = await engine.getPage(mem.outgoingTarget, { sourceId });
    expect(targetPage).not.toBeNull();
    const transitions = await engine.executeRaw<{ occurred_on: string }>(
      `SELECT occurred_on::text AS occurred_on FROM link_transitions
        WHERE from_page_id = $1 AND to_page_id = $2 AND link_type = 'works_at'`,
      [newPageId, Number(targetPage!.id)],
    );
    expect(transitions.map((t) => t.occurred_on.slice(0, 10))).toContain('2026-01-15');
    const relationships = await engine.executeRaw<{ status_now: string; first_start: string | null }>(
      `SELECT status_now, first_start::text AS first_start FROM link_relationships
        WHERE from_page_id = $1 AND to_page_id = $2 AND link_type = 'works_at' AND scope = 'all'`,
      [newPageId, Number(targetPage!.id)],
    );
    expect(relationships.length).toBe(1);
    expect(relationships[0]!.first_start?.slice(0, 10)).toBe('2026-01-15');
  }

  // 5. Rename alias oldSlug -> newSlug exists and local get_page resolves it
  if (opts.checkAlias !== false) {
    const aliases = await engine.executeRaw<{ canonical_slug: string }>(
      'SELECT canonical_slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2',
      [sourceId, oldSlug],
    );
    expect(aliases).toEqual([{ canonical_slug: newSlug }]);
    const resolved = await callOp(engine, sourceId, 'get_page', { slug: oldSlug }, false);
    expect(resolved.isError).toBe(false);
    expect(resolved.body.slug).toBe(newSlug);
  }

  // 6. visibility: private preserved and enforced for remote callers
  if (opts.expectPrivate) {
    expect(newPage!.frontmatter?.visibility).toBe('private');
    const remoteRead = await callOp(engine, sourceId, 'get_page', { slug: newSlug }, true);
    expect(remoteRead.isError).toBe(true);
    const remoteAliasRead = await callOp(engine, sourceId, 'get_page', { slug: oldSlug }, true);
    expect(remoteAliasRead.isError).toBe(true);
  }
}

async function withUnmanagedBrain(databaseUrl: string | undefined, run: (engine: BrainEngine, root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-move-unmanaged-'));
  try {
    await withEnv({
      GBRAIN_HOME: root,
      DATABASE_URL: undefined,
      GBRAIN_DATABASE_URL: undefined,
      CONNECTOR_TEST_TOKEN: 'local',
    }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await run(engine, root);
      } finally {
        await close();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function purgePage(engine: BrainEngine, sourceId: string, slug: string) {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  expect(snapshot).not.toBeNull();
  const ctx = {
    engine,
    sourceId,
    config: { engine: engine.kind },
    remote: false,
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
  };
  await submitPageMutation(ctx as never, {
    operation: 'delete_page',
    params: { slug, purge: true, expected_revision: snapshot!.revision },
  });
  expect(await engine.getPage(slug, { sourceId })).toBeNull();
}

const liveSlugs = async (engine: BrainEngine, sourceId: string) =>
  (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [sourceId]))
    .map((r) => r.slug);

function makeCalendarFetch(state: { summary: string; startIso: string; endIso: string; description: string; status?: string; visibility?: string }) {
  return withGoogleAccount(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.includes('/calendars/') && u.pathname.endsWith('/events')) {
      return json({
        items: [{
          id: 'ev13087',
          status: state.status ?? 'confirmed',
          ...(state.visibility ? { visibility: state.visibility } : {}),
          summary: state.summary,
          description: state.description,
          start: { dateTime: state.startIso },
          end: { dateTime: state.endIso },
          organizer: { email: ACCOUNT },
          attendees: [{ email: ACCOUNT, self: true, responseStatus: 'accepted' }],
        }],
        nextSyncToken: 'cal-token-1',
      });
    }
    throw new Error(`Unexpected Calendar fixture route: ${url}`);
  }, ACCOUNT);
}

function makeContactsFetch(state: { name: string }) {
  return withGoogleAccount(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/people/me/connections')) {
      return json({ connections: [contact('c13087', state.name)], nextSyncToken: 'contacts-token-1' });
    }
    if (u.pathname.endsWith('/contactGroups')) return json({ contactGroups: [] });
    throw new Error(`Unexpected Contacts fixture route: ${url}`);
  }, ACCOUNT);
}

function gmailSlug(threadId: string, subject: string, sentAt: number): string {
  const thread: GmailThreadData = {
    account: 'owner@example.invalid',
    threadId,
    messages: [{
      id: '18ff00000013087a',
      threadId,
      from: 'partner@example.invalid',
      fromAddress: 'partner@example.invalid',
      to: ['owner@example.invalid'],
      cc: [],
      subject,
      dateIso: new Date(sentAt).toISOString(),
      internalDateMs: sentAt,
      labelIds: ['INBOX'],
      listUnsubscribe: false,
      bodyText: '',
    }],
  };
  return slugifyPath(threadRelPath(thread));
}

function makeGmailFetch(state: { subject: string; sentAt: number; body: string }) {
  const tid = '17ff00000013087a';
  const mid = '18ff00000013087a';
  return withGoogleAccount(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: ACCOUNT, historyId: '9000' });
    if (u.pathname.endsWith('/users/me/messages')) {
      return json({ messages: [{ id: mid, threadId: tid }] });
    }
    if (u.pathname.endsWith('/users/me/history')) {
      return json({ historyId: '9001', history: [{ messagesAdded: [{ message: { id: mid, threadId: tid } }] }] });
    }
    if (u.pathname.endsWith(`/users/me/threads/${tid}`)) {
      return json({
        id: tid,
        messages: [{
          id: mid,
          threadId: tid,
          labelIds: ['INBOX'],
          internalDate: String(state.sentAt),
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'Alice Example <alice-example@example.invalid>' },
              { name: 'To', value: ACCOUNT },
              { name: 'Subject', value: state.subject },
            ],
            body: { data: Buffer.from(state.body).toString('base64url') },
          },
        }],
      });
    }
    throw new Error(`Unexpected Gmail fixture route: ${url}`);
  }, ACCOUNT);
}

/** Makes the database refuse one statement until the returned function is called, as an outage in the middle of a move would. */
async function refuseWhile(engine: BrainEngine, table: string, event: string, when: string): Promise<() => Promise<void>> {
  await engine.executeRaw(`CREATE OR REPLACE FUNCTION move_outage_13087() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outage'; END $$`);
  await engine.executeRaw(`CREATE TRIGGER move_outage_13087 BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION move_outage_13087()`);
  return async () => { await engine.executeRaw(`DROP TRIGGER move_outage_13087 ON ${table}`); };
}

/** Restricts one exact page to alice-example with an access rule only: nothing in the page's own frontmatter says so. */
async function restrictByRule(engine: BrainEngine, sourceId: string, slug: string) {
  const applied = await proposeRevision(engine, sourceId, [{ id: 'one-page', prefix: slug, readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
  expect(applied.state).toBe('applied');
  const page = await engine.getPage(slug, { sourceId });
  expect(page?.frontmatter?.readable_by).toBeUndefined();
  expect(page?.frontmatter?.visibility).not.toBe('private');
  expect((await callOp(engine, sourceId, 'get_page', { slug }, true)).isError).toBe(true);
}

/** The replacement keeps exactly the rule's readers, and neither its slug nor the old one reads to an unlisted remote caller. */
async function assertRuleReadersKept(engine: BrainEngine, sourceId: string, fromSlug: string, toSlug: string, fact: string) {
  const [row] = await engine.executeRaw<{ page_readers: string[] | null }>(
    'SELECT page_readers FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, toSlug]);
  expect(row).toBeDefined();
  for (const slug of [fromSlug, toSlug]) {
    expect((await callOp(engine, sourceId, 'get_page', { slug }, true)).isError).toBe(true);
  }
  const recall = await callOp(engine, sourceId, 'recall', { entity: toSlug }, true);
  expect(JSON.stringify(recall.body)).not.toContain(fact);
  expect(row!.page_readers).toEqual(['member:alice-example']);
}

type ContactPageRow = { slug: string; gid: string | null; body: string };
const contactPages = (engine: BrainEngine, sourceId: string) => engine.executeRaw<ContactPageRow>(
  `SELECT slug, frontmatter->>'google_contact_id' AS gid, compiled_truth AS body FROM pages
    WHERE source_id = $1 AND deleted_at IS NULL AND type = 'person' ORDER BY slug`, [sourceId]);

/** A Google contacts source over a mutable list of [contact id, display name]. */
async function contactsBrain(engine: BrainEngine, sourceId: string, dir: string, managed: boolean) {
  const cfg = parseGoogleSourceConfig(CONTACTS_CFG, dir);
  const listed: Array<[string, string]> = [];
  const fetch = withGoogleAccount(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/people/me/connections')) return json({ connections: listed.map(([id, name]) => contact(id, name)), nextSyncToken: 'contacts-token-1' });
    if (u.pathname.endsWith('/contactGroups')) return json({ contactGroups: [] });
    throw new Error(`Unexpected Contacts fixture route: ${url}`);
  }, ACCOUNT);
  const sync = async (contacts: Array<[string, string]>) => {
    listed.splice(0, listed.length, ...contacts);
    const result = await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch);
    if (managed) {
      await settleConnectorWrites(engine, sourceId);
      await disposePersistenceConsumer(engine);
    }
    return result.failedFiles ?? 0;
  };
  /** The one live page a contact owns: it carries that contact's address and no other listed contact's. */
  const pageOf = async (id: string) => {
    const pages = (await contactPages(engine, sourceId)).filter((p) => p.gid === `people/${id}`);
    expect(pages.map((p) => p.gid)).toEqual([`people/${id}`]);
    expect(pages[0]!.body).toContain(`${id}@example.invalid`);
    for (const [other] of listed) if (other !== id) expect(pages[0]!.body).not.toContain(`${other}@example.invalid`);
    return pages[0]!.slug;
  };
  const remember = async (id: string, fact: string) => {
    expect((await callOp(engine, sourceId, 'remember', { fact, entity: await pageOf(id), provenance: 'operator-cli-note', visibility: 'world' })).isError).toBe(false);
    if (managed) {
      await settleConnectorWrites(engine, sourceId);
      await disposePersistenceConsumer(engine);
    }
  };
  const factsOf = async (id: string) => (await engine.executeRaw<{ fact: string }>(
    'SELECT fact FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL ORDER BY fact', [sourceId, await pageOf(id)])).map((r) => r.fact);
  return { sync, pageOf, remember, factsOf };
}

async function assertSameNameContactsStayApart(engine: BrainEngine, sourceId: string, dir: string, opts: { managed: boolean; files: boolean }) {
  const brain = await contactsBrain(engine, sourceId, dir, opts.managed);
  const onDisk = async (id: string) => expect(existsSync(join(dir, `${await brain.pageOf(id)}.md`))).toBe(opts.files);
  expect(await brain.sync([['c1', 'Alice Example']])).toBe(0);
  await brain.remember('c1', 'First contact keeps bees.');
  expect(await brain.pageOf('c1')).toBe('people/alice-example');

  // A second contact with the same name gets its own page, in either listing order.
  for (const contacts of [[['c1', 'Alice Example'], ['c2', 'Alice Example']], [['c2', 'Alice Example'], ['c1', 'Alice Example']]] as Array<Array<[string, string]>>) {
    expect(await brain.sync(contacts)).toBe(0);
    expect(await brain.pageOf('c1')).toBe('people/alice-example');
    expect(await brain.pageOf('c2')).not.toBe('people/alice-example');
    expect(await brain.factsOf('c1')).toEqual(['First contact keeps bees.']);
    expect(await brain.factsOf('c2')).toEqual([]);
  }
  await brain.remember('c2', 'Second contact plays chess.');
  await onDisk('c1');
  await onDisk('c2');

  // Renaming one of them moves only its own page and memory.
  expect(await brain.sync([['c1', 'Alice Example-Chen'], ['c2', 'Alice Example']])).toBe(0);
  expect(await brain.pageOf('c1')).toBe('people/alice-example-chen');
  expect(await brain.factsOf('c1')).toEqual(['First contact keeps bees.']);
  expect(await brain.factsOf('c2')).toEqual(['Second contact plays chess.']);
  expect((await contactPages(engine, sourceId)).length).toBe(2);
  await onDisk('c1');
  await onDisk('c2');
}

for (const backend of testBackends()) {
  describe(`[${backend}] #13087 unmanaged sync moves preserve brain-added memory and privacy`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test('a page restricted only by an access rule keeps its readers when a contact rename leaves the rule behind', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-rule';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, dir);
        const state = { name: 'Alice Example' };
        const fetch = makeContactsFetch(state);
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch)).failedFiles ?? 0).toBe(0);
        await sync();
        const mem = await attachBrainMemory(engine, sourceId, 'people/alice-example', false, 'gru', { addDatedLink: true });
        await restrictByRule(engine, sourceId, 'people/alice-example');

        state.name = 'Alice Example-Chen';
        await sync();
        await assertRuleReadersKept(engine, sourceId, 'people/alice-example', 'people/alice-example-chen', mem.localFact);
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example', 'people/alice-example-chen', mem, { expectDatedLink: true });

        // A later re-render in place keeps the carried readers.
        await sync();
        await assertRuleReadersKept(engine, sourceId, 'people/alice-example', 'people/alice-example-chen', mem.localFact);
      }), 180_000);

    test('a rule that also covers the new slug adds no label, and a move waits while the rules over the old slug are unsettled', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-pending';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, dir);
        const state = { name: 'Alice Example' };
        const fetch = makeContactsFetch(state);
        const sync = () => runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch);
        await sync();
        const mem = await attachBrainMemory(engine, sourceId, 'people/alice-example', false, 'gpu', {});
        await proposeRevision(engine, sourceId, [{ id: 'people', prefix: 'people/', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });

        state.name = 'Alice Example-Chen';
        await sync();
        const moved = await engine.getPage('people/alice-example-chen', { sourceId });
        expect(moved).not.toBeNull();
        expect(moved!.frontmatter?.readable_by).toBeUndefined();
        expect((await callOp(engine, sourceId, 'get_page', { slug: 'people/alice-example-chen' }, true)).isError).toBe(true);

        // Invalid coverage: the readers of the old slug are unknown, so nothing moves and nothing is written at the new slug.
        await markPolicyInvalid(engine, sourceId, ['people/alice-example-chen'], { problem: 'synthetic' });
        state.name = 'Alice Example-Park';
        await sync().catch(() => {});
        expect(await engine.getPage('people/alice-example-park', { sourceId })).toBeNull();
        expect(await engine.getPage('people/alice-example-chen', { sourceId })).not.toBeNull();

        // Settled: the next sync finishes the move with every fact.
        await clearPolicyInvalid(engine, sourceId);
        await sync();
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example-chen', 'people/alice-example-park', mem, { checkAlias: false });

      }), 180_000);

    test('an apple contact restricted only by an access rule keeps its readers when a rename leaves the rule behind', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const stub = new ContactsStub().start();
        try {
          const tokenFile = join(root, 'ac-token.json');
          writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
          chmodSync(tokenFile, 0o600);
          const sourceId = 'apple-rule';
          const dir = join(root, sourceId);
          mkdirSync(dir, { recursive: true });
          const rawCfg = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile };
          await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
            [sourceId, dir, JSON.stringify(rawCfg)]);
          const cfg = parseAppleContactsSourceConfig(rawCfg);
          const run = () => runAppleContactsSync(engine, sourceId, cfg, options as SyncOpts, { log() {} });
          const person = (family: string): StubContact => ({
            given_name: 'Dana', family_name: family, emails: [{ label: null, value: 'dana-example@example.invalid' }],
          });
          stub.upsert('ac1', person('Example'));
          await run();
          const slugA = (await liveSlugs(engine, sourceId)).find((s) => s.includes('dana'))!;
          const mem = await attachBrainMemory(engine, sourceId, slugA, false, 'acr', { skipRemoteRemember: true });
          // Drop the connector's own private label so the rule alone restricts the page.
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'visibility' WHERE source_id = $1 AND slug = $2`, [sourceId, slugA]);
          await restrictByRule(engine, sourceId, slugA);

          stub.upsert('ac1', person('Example-Park'));
          await run();
          const slugB = (await liveSlugs(engine, sourceId)).find((s) => s.includes('park'))!;
          expect(slugB).toBeDefined();
          await assertRuleReadersKept(engine, sourceId, slugA, slugB, mem.localFact);
        } finally {
          stub.stop();
        }
      }), 180_000);

    test('a move out of an unmanaged git checkout removes the old file, and keeps one that has uncommitted local edits', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'git-moved';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        initStrictCheckout(dir);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify({ kind: 'apple-contacts' })]);
        const summary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, factsRetired: 0, pagesAffected: [] as string[] };
        const ctx = { engine, sourceId, managed: null, summary, label: 'Apple Contacts', tag: 'apple-contacts', record: 'git' as const, dir };
        const publish = (name: string, movedFrom?: string) => publishConnectorPage(ctx, {
          relPath: `contacts/apple/${name}.md`, markdown: `---\ntitle: ${name}\ntype: person\n---\n\n# ${name}\n\nSynthetic contact.\n`,
          commitMessage: `apple-contacts(${sourceId}): ${name}`, privateMessage: 'private', retireReason: 'changed', movedFrom,
        });
        const retire = (from: string, to: string) => deleteConnectorPage(ctx, `contacts/apple/${from}.md`, `apple-contacts(${sourceId}): ${from} moved`, 'moved', { soft: true, movedTo: `contacts/apple/${to}` });
        const fact = 'gmv operator note: follow up before quarter close';

        await publish('dana-a');
        expect((await callOp(engine, sourceId, 'remember', { fact, entity: 'contacts/apple/dana-a', provenance: 'operator-cli-note', visibility: 'world' })).isError).toBe(false);
        await publish('dana-b', 'contacts/apple/dana-a');
        await retire('dana-a', 'dana-b');
        expect(existsSync(join(dir, 'contacts/apple/dana-a.md'))).toBe(false);

        const edited = join(dir, 'contacts/apple/dana-b.md');
        writeFileSync(edited, `${readFileSync(edited, 'utf8')}\nUncommitted local note.\n`);
        await publish('dana-c', 'contacts/apple/dana-b');
        const quiet = spyOn(process.stderr, 'write').mockImplementation(() => true);
        try { await retire('dana-b', 'dana-c'); } finally { quiet.mockRestore(); }
        expect(readFileSync(edited, 'utf8')).toContain('Uncommitted local note.');
        expect(await engine.getPage('contacts/apple/dana-b', { sourceId })).toBeNull();
        expect(await engine.executeRaw('SELECT 1 FROM facts WHERE source_id = $1 AND entity_slug = $2 AND fact = $3 AND expired_at IS NULL', [sourceId, 'contacts/apple/dana-c', fact])).toHaveLength(1);
        expect(summary.factsRetired).toBe(0);
      }), 180_000);

    test('timeline rows survive a contact rename and later re-render with extraction on, when an earlier version held them', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-extract';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, dir);
        const state = { name: 'Alice Example' };
        const fetch = makeContactsFetch(state);
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, noExtract: false, sourceId }, fetch)).failedFiles ?? 0).toBe(0);
        const rows = async (slug: string) => (await engine.executeRaw<{ summary: string }>(
          'SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL ORDER BY t.date, t.summary',
          [sourceId, slug])).map((r) => r.summary);
        await sync();

        const summary = 'gxu signed the renewal with the founder';
        const imported = 'gxu first intro call';
        const got = await callOp(engine, sourceId, 'get_page', { slug: 'people/alice-example', include_content: true }, false);
        const put = await callOp(engine, sourceId, 'put_page', {
          slug: 'people/alice-example',
          content: `${String(got.body.content).trimEnd()}\n\n<!-- timeline -->\n\n- **2026-12-20** | notes/meeting-log — ${summary}\n- **2026-11-02** | notes/intro — ${imported}\n`,
          ...(got.body.revision ? { expected_revision: got.body.revision } : {}),
        }, false);
        expect(put.isError).toBe(false);
        await engine.createVersion('people/alice-example', { sourceId });
        // One row at the page's own tier (as an import files it, so the reconcile may delete it) and one the operator holds.
        await engine.executeRaw(`UPDATE timeline_entries SET trust_tier = 'external_untrusted' WHERE summary = $1`, [imported]);
        const before = await rows('people/alice-example');
        expect(before).toEqual([imported, summary]);
        const forgetProposals = async () => (await engine.executeRaw(`SELECT id FROM trust_proposals WHERE source_id = $1 AND action = 'forget'`, [sourceId])).length;

        state.name = 'Alice Example-Chen';
        await sync();
        expect(await engine.getPage('people/alice-example', { sourceId })).toBeNull();
        expect(await rows('people/alice-example-chen')).toEqual(before);
        expect(await forgetProposals()).toBe(0);
        expect((await engine.getPage('people/alice-example-chen', { sourceId }))?.timeline).toContain(summary);

        // The next provider edit re-renders the page in place and must keep the entry too.
        state.name = 'Alice Example-chen';
        await sync();
        expect((await engine.getPage('people/alice-example-chen', { sourceId }))?.title).toBe('Alice Example-chen');
        expect(await rows('people/alice-example-chen')).toEqual(before);
        expect(await forgetProposals()).toBe(0);
      }), 180_000);

    test('calendar rename + reschedule, follow-up in-place sync, and A -> B -> A round-trip', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'cal-unmanaged';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CALENDAR_CFG)]);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, dir);
        const day1 = new Date(Date.now() + 86_400_000).toISOString();
        const day1End = new Date(Date.parse(day1) + 3_600_000).toISOString();
        const day2 = new Date(Date.now() + 2 * 86_400_000).toISOString();
        const day2End = new Date(Date.parse(day2) + 3_600_000).toISOString();
        const evState = { summary: 'Quarterly Sync', startIso: day1, endIso: day1End, description: 'Initial agenda' };
        const fetch = makeCalendarFetch(evState);
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch)).failedFiles ?? 0).toBe(0);

        await sync();
        const slugA = slugifyPath(calendarRelPath({ id: 'ev13087', startIso: day1, summary: 'Quarterly Sync' } as CalendarEventData));
        const mem = await attachBrainMemory(engine, sourceId, slugA, false, 'calu', { markPrivate: true, addDatedLink: true });

        // Reschedule + rename: A -> B
        evState.summary = 'Quarterly Sync Rescheduled';
        evState.startIso = day2;
        evState.endIso = day2End;
        await sync();
        const slugB = slugifyPath(calendarRelPath({ id: 'ev13087', startIso: day2, summary: 'Quarterly Sync Rescheduled' } as CalendarEventData));
        expect(slugB).not.toBe(slugA);
        await assertMemoryPreserved(engine, sourceId, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

        // Follow-up in-place sync on B must keep everything intact
        evState.description = 'Updated agenda notes';
        await sync();
        await assertMemoryPreserved(engine, sourceId, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

        // Re-rename back: B -> A
        evState.summary = 'Quarterly Sync';
        evState.startIso = day1;
        evState.endIso = day1End;
        await sync();
        await assertMemoryPreserved(engine, sourceId, slugB, slugA, mem, { expectPrivate: true, expectDatedLink: true });
      }), 180_000);

    test('google contacts rename, purge tombstone refusal with carried fences/privacy, and A -> B -> A', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-unmanaged';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, dir);
        const state = { name: 'Purged Target' };
        const fetch = makeContactsFetch(state);
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch)).failedFiles ?? 0).toBe(0);

        // Seed and purge target slug first
        await sync();
        await purgePage(engine, sourceId, 'people/purged-target');
        rmSync(join(dir, 'people/purged-target.md'), { force: true });

        // Sync initial contact A and attach brain memory + privacy
        state.name = 'Alice Example';
        await sync();
        const mem = await attachBrainMemory(engine, sourceId, 'people/alice-example', false, 'gcu', { markPrivate: true, addDatedLink: true });

        // Rename A -> B
        state.name = 'Alice Example-Chen';
        await sync();
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example', 'people/alice-example-chen', mem, { expectPrivate: true, expectDatedLink: true });

        // Attempt to rename B onto purged target -> must be refused and keep B + all memory untouched
        state.name = 'Purged Target';
        await sync();
        expect(await engine.getPage('people/purged-target', { sourceId })).toBeNull();
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example', 'people/alice-example-chen', mem, { expectPrivate: true, expectDatedLink: true });

        // Re-rename B -> A
        state.name = 'Alice Example';
        await sync();
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example-chen', 'people/alice-example', mem, { expectPrivate: true, expectDatedLink: true });
      }), 180_000);

    for (const files of [true, false]) {
      test(`two google contacts with the same name keep their own pages and memory, and a rename moves only its own (${files ? 'files written' : 'database only'})`, async () =>
        withUnmanagedBrain(databaseUrl, async (engine, root) => {
          const sourceId = 'contacts-same-name';
          const dir = join(root, sourceId);
          mkdirSync(dir, { recursive: true });
          await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
            [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
          if (!files) await engine.setConfig('sync.write_through', 'false');
          _resetWriteThroughCacheForTest();
          await assertSameNameContactsStayApart(engine, sourceId, dir, { managed: false, files });
        }), 180_000);
    }

    test('a database-only google contact rename carries all memory to the new page and leaves no duplicate', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-db-only';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        await engine.setConfig('sync.write_through', 'false');
        _resetWriteThroughCacheForTest();
        const brain = await contactsBrain(engine, sourceId, dir, false);
        expect(await brain.sync([['c1', 'Alice Example']])).toBe(0);
        const mem = await attachBrainMemory(engine, sourceId, 'people/alice-example', false, 'gdb', { markPrivate: true, addDatedLink: true });
        expect(await brain.sync([['c1', 'Alice Example-Chen']])).toBe(0);
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example', 'people/alice-example-chen', mem, { expectPrivate: true, expectDatedLink: true });
        expect(await brain.pageOf('c1')).toBe('people/alice-example-chen');
        expect(existsSync(join(dir, 'people'))).toBe(false);
      }), 180_000);

    test('two pages an earlier version left for the same google contact are both kept, each with its own memory', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-leftover';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        await engine.setConfig('sync.write_through', 'false');
        _resetWriteThroughCacheForTest();
        const brain = await contactsBrain(engine, sourceId, dir, false);
        expect(await brain.sync([['c1', 'Alice Example']])).toBe(0);
        const old = await engine.getPage('people/alice-example', { sourceId });
        await engine.putPage('people/alice-example-chen', {
          type: 'person', title: 'Alice Example-Chen', compiled_truth: old!.compiled_truth, timeline: '', frontmatter: { ...old!.frontmatter, title: 'Alice Example-Chen' },
        } as never, { sourceId } as never);
        const mem = await attachBrainMemory(engine, sourceId, 'people/alice-example', false, 'gld');
        expect((await callOp(engine, sourceId, 'remember', { fact: 'Saved on the newer page.', entity: 'people/alice-example-chen', provenance: 'operator-cli-note' })).isError).toBe(false);

        for (let round = 0; round < 2; round++) {
          expect(await brain.sync([['c1', 'Alice Example-Chen']])).toBe(0);
          const facts = await engine.executeRaw<{ fact: string }>(
            `SELECT f.fact FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL
              WHERE f.source_id = $1 AND f.expired_at IS NULL AND p.frontmatter->>'google_contact_id' = 'people/c1'`, [sourceId]);
          expect(facts.map((f) => f.fact).sort()).toEqual(['Saved on the newer page.', mem.localFact, mem.remoteFact].sort());
          expect((await contactPages(engine, sourceId)).map((p) => [p.slug, p.gid])).toEqual([['people/alice-example', 'people/c1'], ['people/alice-example-chen', 'people/c1']]);
          const kept = await engine.executeRaw<{ tags: number; entries: number; links: number }>(
            `SELECT (SELECT count(*)::int FROM tags t WHERE t.page_id IN (SELECT id FROM pages WHERE source_id = $1 AND deleted_at IS NULL) AND t.tag = $2) AS tags,
                    (SELECT count(*)::int FROM timeline_entries e WHERE e.page_id IN (SELECT id FROM pages WHERE source_id = $1 AND deleted_at IS NULL) AND e.summary = $3) AS entries,
                    (SELECT count(*)::int FROM links l JOIN pages a ON a.id = l.from_page_id AND a.deleted_at IS NULL JOIN pages b ON b.id = l.to_page_id AND b.deleted_at IS NULL
                      WHERE a.source_id = $1 AND l.link_type = 'works_at') AS links`, [sourceId, mem.tag, mem.timelineSummary]);
          expect(kept).toEqual([{ tags: 1, entries: 1, links: 2 }]);
        }
      }), 180_000);

    test('an event left with two live pages keeps both; a carried fact still moves', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'calendar-interrupted';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CALENDAR_CFG)]);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, dir);
        const startIso = new Date(Date.now() + 86_400_000).toISOString();
        const state = { summary: 'Budget Review', startIso, endIso: new Date(Date.parse(startIso) + 3_600_000).toISOString(), description: 'Agenda' };
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, makeCalendarFetch(state))).failedFiles ?? 0).toBe(0);
        const slugOf = (summary: string) => slugifyPath(calendarRelPath({ id: 'ev13087', startIso, summary } as CalendarEventData));
        const remember = async (summary: string, fact: string) =>
          expect((await callOp(engine, sourceId, 'remember', { fact, entity: slugOf(summary), provenance: 'operator-cli-note' })).isError).toBe(false);
        const facts = async () => (await engine.executeRaw<{ entity_slug: string; fact: string }>(
          'SELECT entity_slug, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId])).map((r) => `${r.entity_slug}: ${r.fact}`).sort();
        await sync();
        await remember('Budget Review', 'Cap is 420 | not 500, *per* `team`.');

        // The carried copy of a fact with fence punctuation is the same fact, so the rename completes.
        state.summary = 'Budget Review Final';
        await sync();
        expect(await liveSlugs(engine, sourceId)).toEqual([slugOf('Budget Review Final')]);
        expect(await facts()).toEqual([`${slugOf('Budget Review Final')}: Cap is 420 | not 500, *per* \`team\`.`]);

        // Two live pages for one event, each with its own first fact: neither page nor fact is dropped.
        const current = await engine.getPage(slugOf('Budget Review Final'), { sourceId });
        await engine.putPage(slugOf('Budget Review Moved'), {
          type: current!.type, title: 'Budget Review Moved', compiled_truth: 'Agenda', timeline: '', frontmatter: { ...current!.frontmatter, title: 'Budget Review Moved' },
        } as never, { sourceId } as never);
        await remember('Budget Review Moved', 'Room changed to B.');
        const both = await facts();
        expect(both.length).toBe(2);
        state.summary = 'Budget Review Moved';
        await sync();
        await sync();
        expect(await facts()).toEqual(both);
        expect(await liveSlugs(engine, sourceId)).toEqual([slugOf('Budget Review Final'), slugOf('Budget Review Moved')].sort());
      }), 180_000);

    test('a contact rename interrupted at any point is finished by the next sync, and never shows a page the old slug kept restricted', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const from = 'people/alice-example', to = 'people/alice-example-chen';
        const outages = [
          ['before', 'slug_aliases', 'INSERT', `NEW.alias_slug = '${from}'`],
          ['after', 'pages', 'UPDATE', `NEW.slug = '${to}' AND OLD.slug = '${to}' AND NEW.compiled_truth IS DISTINCT FROM OLD.compiled_truth`],
        ] as const;
        for (const [when, table, event, condition] of outages) {
          for (const rule of ['none', 'earlier', 'during'] as const) {
            const sourceId = `contacts-cut-${when}-${rule}`;
            const dir = join(root, sourceId);
            mkdirSync(dir, { recursive: true });
            await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
              [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
            const brain = await contactsBrain(engine, sourceId, dir, false);
            const hidden = async () => {
              for (const slug of [from, to]) expect((await callOp(engine, sourceId, 'get_page', { slug }, true)).isError).toBe(true);
            };
            expect(await brain.sync([['c1', 'Alice Example']])).toBe(0);
            const mem = await attachBrainMemory(engine, sourceId, from, false, 'cut', { addDatedLink: true });
            if (rule === 'earlier') await restrictByRule(engine, sourceId, from);

            const restore = await refuseWhile(engine, table, event, condition);
            await brain.sync([['c1', 'Alice Example-Chen']]).catch(() => {});
            await restore();
            if (rule === 'earlier') await hidden();
            if (rule === 'during' && await engine.getPage(from, { sourceId })) await restrictByRule(engine, sourceId, from);

            expect(await brain.sync([['c1', 'Alice Example-Chen']])).toBe(0);
            expect(await brain.pageOf('c1')).toBe(to);
            await assertMemoryPreserved(engine, sourceId, from, to, mem, { expectDatedLink: true });
            if (rule === 'earlier' || (rule === 'during' && when === 'before')) await assertRuleReadersKept(engine, sourceId, from, to, mem.localFact);
          }
        }
      }), 180_000);

    test('two live pages for one calendar event: a private one is not published through the public one', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'calendar-two-pages';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CALENDAR_CFG)]);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, dir);
        const startIso = new Date(Date.now() + 86_400_000).toISOString();
        const state = { summary: 'Pay Review', startIso, endIso: new Date(Date.parse(startIso) + 3_600_000).toISOString(), description: 'Agenda' };
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, makeCalendarFetch(state))).failedFiles ?? 0).toBe(0);
        const [slugA, slugB] = ['Pay Review', 'Pay Review Moved'].map((summary) => slugifyPath(calendarRelPath({ id: 'ev13087', startIso, summary } as CalendarEventData)));
        await sync();
        const mem = await attachBrainMemory(engine, sourceId, slugA!, false, 'two', { markPrivate: true });
        await engine.putPage(slugB!, { type: 'meeting', title: 'Pay Review Moved', compiled_truth: 'Public agenda', timeline: '', frontmatter: { title: 'Pay Review Moved' } } as never, { sourceId } as never);
        const hiddenRemotely = async () => {
          for (const entity of [slugA!, slugB!]) expect(JSON.stringify((await callOp(engine, sourceId, 'recall', { entity }, true)).body)).not.toContain(mem.localFact);
        };
        await hiddenRemotely();

        state.summary = 'Pay Review Moved';
        await sync();
        await hiddenRemotely();
        expect((await engine.getPage(slugA!, { sourceId }))?.frontmatter?.visibility).toBe('private');
        expect(await engine.executeRaw('SELECT entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL', [sourceId, mem.localFact])).toEqual([{ entity_slug: slugA! }]);
      }), 180_000);

    test('a page kept beside its event turns private with the event, and keeps its memory', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'calendar-turns-private';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CALENDAR_CFG)]);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, dir);
        const startIso = new Date(Date.now() + 86_400_000).toISOString();
        const state = { summary: 'Offer Talk', startIso, endIso: new Date(Date.parse(startIso) + 3_600_000).toISOString(), description: 'Agenda', visibility: 'default' };
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, makeCalendarFetch(state))).failedFiles ?? 0).toBe(0);
        const [slugA, slugB] = ['Offer Talk', 'Offer Talk Moved'].map((summary) => slugifyPath(calendarRelPath({ id: 'ev13087', startIso, summary } as CalendarEventData)));
        await sync();
        const mem = await attachBrainMemory(engine, sourceId, slugA!, false, 'tpr');
        await engine.putPage(slugB!, { type: 'meeting', title: 'Offer Talk Moved', compiled_truth: 'Agenda', timeline: '', frontmatter: { title: 'Offer Talk Moved' } } as never, { sourceId } as never);

        Object.assign(state, { summary: 'Offer Talk Moved', visibility: 'private' });
        await sync();
        for (const slug of [slugA!, slugB!]) {
          expect((await engine.getPage(slug, { sourceId }))?.frontmatter?.visibility).toBe('private');
          expect((await callOp(engine, sourceId, 'get_page', { slug }, true)).isError).toBe(true);
        }
        expect(await engine.executeRaw('SELECT entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL', [sourceId, mem.localFact])).toEqual([{ entity_slug: slugA! }]);
      }), 180_000);

    test('two live pages for one mail thread keep every fact, take, timeline entry and open loop of both', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'gmail-two-pages';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(GMAIL_CFG)]);
        const cfg = parseGoogleSourceConfig(GMAIL_CFG, dir);
        const sentAt = Date.now() - 3_600_000;
        const state = { subject: 'Balance', sentAt, body: 'Balance update.' };
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, makeGmailFetch(state))).failedFiles ?? 0).toBe(0);
        await sync();
        const slugA = gmailSlug('17ff00000013087a', 'Balance', sentAt), slugB = gmailSlug('17ff00000013087a', 'Balance final', sentAt);
        const pageA = (await engine.getPage(slugA, { sourceId }))!;
        await engine.putPage(slugB, { type: pageA.type, title: 'Balance final', compiled_truth: 'Balance final.', timeline: '', frontmatter: { ...pageA.frontmatter, title: 'Balance final' } } as never, { sourceId } as never);
        const pageB = (await engine.getPage(slugB, { sourceId }))!;
        for (const [slug, page, sign] of [[slugA, pageA, '-'], [slugB, pageB, '']] as const) {
          expect((await callOp(engine, sourceId, 'remember', { fact: `Balance is ${sign}10 units.`, entity: slug, provenance: 'operator-cli-note' })).isError).toBe(false);
          await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, row_num, source_markdown_slug, expired_at) VALUES ($1, $2, $3, 'fact', 'operator', 2, $2, now())`, [sourceId, slug, `Older note on ${slug}`]);
          await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, $2, 'bet', 'owner', 0.9)`, [Number(page.id), `Take on ${slug}`]);
          await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, thread_id, page_slug, detector) VALUES ($1, $2, 'unanswered_inbound', 'Reply', '17ff00000013087a', $2, 'manual')`, [sourceId, slug]);
          expect((await callOp(engine, sourceId, 'add_timeline_entry', { slug, date: '2026-12-20', summary: `Entry on ${slug}`, source: 'notes/log' })).isError).toBe(false);
        }
        const memory = async () => ({
          facts: await engine.executeRaw('SELECT entity_slug, fact, expired_at IS NOT NULL AS expired FROM facts WHERE source_id = $1 ORDER BY entity_slug, row_num', [sourceId]),
          takes: await engine.executeRaw('SELECT p.slug, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 ORDER BY p.slug', [sourceId]),
          entries: await engine.executeRaw('SELECT p.slug, t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 ORDER BY p.slug', [sourceId]),
          loops: await engine.executeRaw(`SELECT dedup_key, page_slug FROM open_loops WHERE source_id = $1 AND detector = 'manual' ORDER BY dedup_key`, [sourceId]),
        });
        const before = await memory();
        expect(before.facts).toHaveLength(4);
        state.subject = 'Balance final';
        state.body = 'Balance update, final.';
        for (let round = 0; round < 2; round++) {
          await sync();
          expect(await memory()).toEqual(before);
          expect(await liveSlugs(engine, sourceId)).toEqual([slugA, slugB].sort());
        }

        // The sender turns private: both pages do, and neither loses memory.
        const senders = join(root, 'private-senders.txt');
        writeFileSync(senders, 'alice-example@example.invalid\n');
        const tiered = parseGoogleSourceConfig({ ...GMAIL_CFG, g_private_senders_file: senders }, dir);
        expect((await runGoogleSync(engine, sourceId, tiered, { ...options, sourceId }, makeGmailFetch(state))).failedFiles ?? 0).toBe(0);
        for (const slug of [slugA, slugB]) {
          expect((await engine.getPage(slug, { sourceId }))?.frontmatter?.visibility).toBe('private');
          expect((await callOp(engine, sourceId, 'get_page', { slug }, true)).isError).toBe(true);
        }
        expect(await memory()).toEqual(before);
      }), 180_000);

    test('a rename onto a slug whose page was deleted keeps the deleted page and its memory apart', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-deleted-target';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        const brain = await contactsBrain(engine, sourceId, dir, false);
        const target = 'people/alice-example-chen';
        await engine.putPage(target, { type: 'person', title: 'Other Person', compiled_truth: 'Someone else.', timeline: '', frontmatter: { title: 'Other Person' } } as never, { sourceId } as never);
        expect((await callOp(engine, sourceId, 'remember', { fact: 'Other person collects stamps.', entity: target, provenance: 'operator-cli-note' })).isError).toBe(false);
        await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) SELECT id, 1, 'Take on the other person', 'bet', 'owner', 0.5 FROM pages WHERE source_id = $1 AND slug = $2`, [sourceId, target]);
        await engine.softDeletePages([target], { sourceId });

        expect(await brain.sync([['c1', 'Alice Example']])).toBe(0);
        const mem = await attachBrainMemory(engine, sourceId, 'people/alice-example', false, 'del');
        expect(await brain.sync([['c1', 'Alice Example-Chen']])).toBe(0);
        await assertMemoryPreserved(engine, sourceId, 'people/alice-example', target, mem);
        expect(await brain.factsOf('c1')).toEqual([mem.localFact, mem.remoteFact].sort());
        expect(await engine.executeRaw(`SELECT p.deleted_at IS NOT NULL AS deleted, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1`, [sourceId])).toEqual([{ deleted: true, claim: 'Take on the other person' }]);
        expect(await engine.executeRaw(`SELECT 1 FROM facts WHERE source_id = $1 AND fact = 'Other person collects stamps.'`, [sourceId])).toHaveLength(1);
      }), 180_000);

    test('facts extracted from an apple contact before a rename are retired when it is deleted, and never describe the next person with that name', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const stub = new ContactsStub().start();
        try {
          const tokenFile = join(root, 'ac-token.json');
          writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
          chmodSync(tokenFile, 0o600);
          const sourceId = 'apple-extracted';
          const dir = join(root, sourceId);
          mkdirSync(dir, { recursive: true });
          const rawCfg = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
          await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
            [sourceId, dir, JSON.stringify(rawCfg)]);
          const cfg = parseAppleContactsSourceConfig(rawCfg);
          const run = () => runAppleContactsSync(engine, sourceId, cfg, options as SyncOpts, { log() {} });
          const person = (given: string, family: string, email: string): StubContact => ({ given_name: given, family_name: family, emails: [{ label: null, value: `${email}@example.invalid` }] });
          for (let i = 1; i <= 10; i++) stub.upsert(`ac-keep-${i}`, person(`Keep${i}`, 'Example', `keep${i}`));
          stub.upsert('ac1', person('Dana', 'Example', 'dana-one'));
          await run();
          const slugA = (await liveSlugs(engine, sourceId)).find((s) => s.includes('dana'))!;
          await engine.insertFact({ fact: 'First Dana sails.', entity_slug: slugA, source_session: connectorFactsSession(sourceId, slugA), source: 'sync:import', visibility: 'private' }, { source_id: sourceId });
          await engine.insertFact({ fact: 'First Dana fences.', entity_slug: slugA, context: `${slugA} (from the note)`, source: 'sync:import', visibility: 'private' }, { source_id: sourceId });
          expect((await callOp(engine, sourceId, 'remember', { fact: 'First Dana prefers email.', entity: slugA, provenance: 'operator-cli-note' })).isError).toBe(false);

          stub.upsert('ac1', person('Dana', 'Example-Park', 'dana-one'));
          await run();
          const slugB = (await liveSlugs(engine, sourceId)).find((s) => s.includes('park'))!;
          expect(await engine.executeRaw(`SELECT entity_slug FROM facts WHERE source_id = $1 AND fact = 'First Dana prefers email.' AND expired_at IS NULL`, [sourceId])).toEqual([{ entity_slug: slugB }]);
          stub.remove('ac1');
          await run();
          stub.upsert('ac2', person('Dana', 'Example-Park', 'dana-two'));
          await run();
          expect((await engine.getPage(slugB, { sourceId }))?.compiled_truth).toContain('dana-two@example.invalid');
          expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id = $1 AND source = 'sync:import' AND expired_at IS NULL`, [sourceId])).toEqual([]);
          const recall = JSON.stringify((await callOp(engine, sourceId, 'recall', { entity: slugB }, false)).body);
          expect(recall).not.toContain('First Dana sails.');
          expect(recall).not.toContain('First Dana fences.');
        } finally {
          stub.stop();
        }
      }), 180_000);

    test('a google contact never takes over a page it cannot be shown to own', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'contacts-unclear';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(CONTACTS_CFG)]);
        await engine.setConfig('sync.write_through', 'false');
        _resetWriteThroughCacheForTest();
        const brain = await contactsBrain(engine, sourceId, dir, false);

        // A page someone wrote by hand, stored only in the database, is left alone.
        await engine.putPage('people/bob-example', {
          type: 'person', title: 'Bob Example', compiled_truth: 'Written by hand.', timeline: '', frontmatter: { title: 'Bob Example', type: 'person' },
        } as never, { sourceId } as never);
        expect(await brain.sync([['c3', 'Bob Example']])).toBe(0);
        expect((await contactPages(engine, sourceId)).map((p) => [p.slug, p.gid, p.body])).toEqual([['people/bob-example', null, 'Written by hand.']]);

        // The stored page and the file at one path name different contacts: neither is rewritten, moved or removed.
        expect(await brain.sync([['c1', 'Alice Example']])).toBe(0);
        await brain.remember('c1', 'First contact keeps bees.');
        const file = join(dir, 'people/alice-example.md');
        mkdirSync(join(dir, 'people'), { recursive: true });
        const other = '---\ntype: person\ntitle: Alice Example\ngoogle_contact_id: "people/c2"\n---\n# Alice Example\n\nThe other contact.\n';
        writeFileSync(file, other);
        const before = await contactPages(engine, sourceId);
        for (const contacts of [[['c1', 'Alice Example'], ['c2', 'Alice Example']], [['c1', 'Alice Example-Chen'], ['c2', 'Alice Example']]] as Array<Array<[string, string]>>) {
          expect(await brain.sync(contacts)).toBeGreaterThan(0);
          const after = await contactPages(engine, sourceId);
          expect(after.filter((p) => p.slug === 'people/alice-example')).toEqual(before.filter((p) => p.slug === 'people/alice-example'));
          expect(readFileSync(file, 'utf8')).toBe(other);
        }
        expect(await engine.executeRaw('SELECT entity_slug FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId])).toEqual([{ entity_slug: 'people/alice-example' }]);
      }), 180_000);

    test('apple contacts rename preserves facts (no false retirement), memory, privacy, and A -> B -> A; true delete still retires', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const stub = new ContactsStub().start();
        try {
          const tokenFile = join(root, 'ac-token.json');
          writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
          chmodSync(tokenFile, 0o600);
          const sourceId = 'apple-unmanaged';
          const dir = join(root, sourceId);
          mkdirSync(dir, { recursive: true });
          const rawCfg = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
          await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
            [sourceId, dir, JSON.stringify(rawCfg)]);
          const cfg = parseAppleContactsSourceConfig(rawCfg);
          const run = () => runAppleContactsSync(engine, sourceId, cfg, options as SyncOpts, { log() {} });
          const person = (given: string, family: string): StubContact => ({
            given_name: given,
            family_name: family,
            emails: [{ label: null, value: 'dana-example@example.invalid' }],
          });

          stub.upsert('ac1', person('Dana', 'Example'));
          await run();
          const slugA = (await liveSlugs(engine, sourceId)).find((s) => s.includes('dana'))!;
          expect(slugA).toBeDefined();
          const mem = await attachBrainMemory(engine, sourceId, slugA, false, 'acu', { addDatedLink: true, skipRemoteRemember: true });

          // Rename A -> B
          stub.upsert('ac1', person('Dana', 'Example-Park'));
          await run();
          const slugB = (await liveSlugs(engine, sourceId)).find((s) => s.includes('park'))!;
          expect(slugB).toBeDefined();
          expect(slugB).not.toBe(slugA);
          await assertMemoryPreserved(engine, sourceId, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

          // Re-rename B -> A
          stub.upsert('ac1', person('Dana', 'Example'));
          await run();
          await assertMemoryPreserved(engine, sourceId, slugB, slugA, mem, { expectPrivate: true, expectDatedLink: true });

          // Seed a connector-extracted fact on slugA plus additional contacts (below delete floor), then verify true deletion still retires extracted facts
          await engine.insertFact({
            fact: 'acu extracted contact note from apple contacts',
            entity_slug: slugA,
            source_session: connectorFactsSession(sourceId, slugA),
            source: 'cli:extract-facts',
            visibility: 'private',
          }, { source_id: sourceId });
          for (let i = 1; i <= 10; i++) {
            stub.upsert(`ac-keep-${i}`, { given_name: `Keep${i}`, family_name: 'Example', emails: [{ label: null, value: `keep${i}@example.invalid` }] });
          }
          await run();
          stub.remove('ac1');
          await run();
          expect(await engine.getPage(slugA, { sourceId })).toBeNull();
          const afterDeleteExtracted = await engine.executeRaw<{ id: number }>(
            'SELECT id FROM facts WHERE source_id = $1 AND source_session = $2 AND expired_at IS NULL',
            [sourceId, connectorFactsSession(sourceId, slugA)],
          );
          expect(afterDeleteExtracted).toEqual([]);
        } finally {
          stub.stop();
        }
      }), 180_000);

    test('gmail thread slug move preserves memory, open_loops.page_slug, rename alias, and privacy', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        const sourceId = 'gmail-unmanaged';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [sourceId, dir, JSON.stringify(GMAIL_CFG)]);
        const cfg = parseGoogleSourceConfig(GMAIL_CFG, dir);
        const sentAt = Date.now() - 3_600_000;
        const gState = { subject: 'Partnership terms', sentAt, body: 'Initial partnership discussion.' };
        const fetch = makeGmailFetch(gState);
        const sync = async () => expect((await runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch)).failedFiles ?? 0).toBe(0);

        await sync();
        const slugA = gmailSlug('17ff00000013087a', 'Partnership terms', sentAt);
        const mem = await attachBrainMemory(engine, sourceId, slugA, false, 'gmu', { markPrivate: true, addDatedLink: true });

        // Seed an open_loop pointing at slugA
        await engine.executeRaw(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, thread_id, page_slug, detector)
           VALUES ($1, 'loop-move-13087', 'unanswered_inbound', 'Reply to partnership terms', '17ff00000013087a', $2, 'manual')`,
          [sourceId, slugA],
        );

        // Subject changes -> thread renders at a new slug B
        gState.subject = 'Partnership terms revised';
        gState.body = 'Revised partnership discussion with updated schedule.';
        await sync();
        const slugB = gmailSlug('17ff00000013087a', 'Partnership terms revised', sentAt);
        expect(slugB).not.toBe(slugA);
        await assertMemoryPreserved(engine, sourceId, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

        const loops = await engine.executeRaw<{ page_slug: string | null }>(
          'SELECT page_slug FROM open_loops WHERE source_id = $1 AND dedup_key = $2',
          [sourceId, 'loop-move-13087'],
        );
        expect(loops).toEqual([{ page_slug: slugB }]);
      }), 180_000);
  });
}

describe('#13087 managed sync moves preserve brain-added memory, trust tiers, and privacy (PGLite + Postgres)', () => {
  const fixture = createConnectorFixture();
  beforeAll(fixture.setup, 120_000);
  afterAll(fixture.teardown);

  test('calendar rename + reschedule, follow-up sync, and A -> B -> A on managed brain', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, CALENDAR_CFG);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, f.dir);
        const day1 = new Date(Date.now() + 86_400_000).toISOString();
        const day1End = new Date(Date.parse(day1) + 3_600_000).toISOString();
        const day2 = new Date(Date.now() + 2 * 86_400_000).toISOString();
        const day2End = new Date(Date.parse(day2) + 3_600_000).toISOString();
        const evState = { summary: 'Managed Quarterly Sync', startIso: day1, endIso: day1End, description: 'Initial agenda' };
        const fetch = makeCalendarFetch(evState);
        const sync = async () => {
          await runGoogleSync(engine, f.id, cfg, options, fetch);
          await settleConnectorWrites(engine, f.id);
          await disposePersistenceConsumer(engine);
        };

        await sync();
        const slugA = slugifyPath(calendarRelPath({ id: 'ev13087', startIso: day1, summary: 'Managed Quarterly Sync' } as CalendarEventData));
        const mem = await attachBrainMemory(engine, f.id, slugA, true, 'calm', { markPrivate: true, addDatedLink: true });

        // Reschedule + rename: A -> B
        evState.summary = 'Managed Quarterly Sync Rescheduled';
        evState.startIso = day2;
        evState.endIso = day2End;
        await sync();
        const slugB = slugifyPath(calendarRelPath({ id: 'ev13087', startIso: day2, summary: 'Managed Quarterly Sync Rescheduled' } as CalendarEventData));
        expect(slugB).not.toBe(slugA);
        await assertMemoryPreserved(engine, f.id, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

        // Follow-up in-place sync on B
        evState.description = 'Follow-up agenda notes';
        await sync();
        await assertMemoryPreserved(engine, f.id, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

        // Re-rename B -> A (soft-deleted tombstone at A must not suppress carry from B)
        evState.summary = 'Managed Quarterly Sync';
        evState.startIso = day1;
        evState.endIso = day1End;
        await sync();
        await assertMemoryPreserved(engine, f.id, slugB, slugA, mem, { expectPrivate: true, expectDatedLink: true });
      }
    }), 180_000);

  test('an event cancelled and restored at the same slug keeps its private label, fences and tags on managed brain', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, CALENDAR_CFG);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, f.dir);
        const startIso = new Date(Date.now() + 86_400_000).toISOString();
        const state = { summary: 'Managed Restored Sync', startIso, endIso: new Date(Date.parse(startIso) + 3_600_000).toISOString(), description: 'Agenda', status: 'confirmed' };
        const sync = async () => {
          await runGoogleSync(engine, f.id, cfg, options, makeCalendarFetch(state));
          await settleConnectorWrites(engine, f.id);
          await disposePersistenceConsumer(engine);
        };
        await sync();
        const slug = slugifyPath(calendarRelPath({ id: 'ev13087', startIso, summary: state.summary } as CalendarEventData));
        const mem = await attachBrainMemory(engine, f.id, slug, true, 'calr', { markPrivate: true });
        state.status = 'cancelled';
        await sync();
        expect(await engine.getPage(slug, { sourceId: f.id })).toBeNull();
        state.status = 'confirmed';
        state.description = 'Agenda, restored';
        await sync();
        const page = await engine.getPage(slug, { sourceId: f.id });
        expect(page?.compiled_truth).toContain('Agenda, restored');
        expect(page?.compiled_truth).toContain(mem.localFact);
        expect(page?.frontmatter?.visibility).toBe('private');
        expect((await callOp(engine, f.id, 'get_page', { slug }, true)).isError).toBe(true);
        expect(JSON.stringify((await callOp(engine, f.id, 'recall', { entity: slug }, true)).body)).not.toContain(mem.localFact);
        expect(await engine.executeRaw('SELECT t.tag FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2 AND t.tag = $3', [f.id, slug, mem.tag])).toHaveLength(1);
      }
    }), 180_000);

  test('two live pages for one calendar event are both kept on managed brain', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, CALENDAR_CFG);
        const cfg = parseGoogleSourceConfig(CALENDAR_CFG, f.dir);
        const startIso = new Date(Date.now() + 86_400_000).toISOString();
        const state = { summary: 'Managed Pay Review', startIso, endIso: new Date(Date.parse(startIso) + 3_600_000).toISOString(), description: 'Agenda' };
        const sync = async () => {
          expect((await runGoogleSync(engine, f.id, cfg, options, makeCalendarFetch(state))).failedFiles ?? 0).toBe(0);
          await settleConnectorWrites(engine, f.id);
          await disposePersistenceConsumer(engine);
        };
        const [slugA, slugB] = ['Managed Pay Review', 'Managed Pay Review Moved'].map((summary) => slugifyPath(calendarRelPath({ id: 'ev13087', startIso, summary } as CalendarEventData)));
        await sync();
        const mem = await attachBrainMemory(engine, f.id, slugA!, true, 'calt', { markPrivate: true });
        expect((await callOp(engine, f.id, 'put_page', { slug: slugB!, content: '---\ntitle: Managed Pay Review Moved\ntype: meeting\n---\n# Managed Pay Review Moved\n\nPublic agenda.\n' }, false)).isError).toBe(false);
        await settleConnectorWrites(engine, f.id);
        await disposePersistenceConsumer(engine);

        state.summary = 'Managed Pay Review Moved';
        await sync();
        expect((await engine.getPage(slugA!, { sourceId: f.id }))?.frontmatter?.visibility).toBe('private');
        expect((await engine.getPage(slugB!, { sourceId: f.id }))?.compiled_truth).toContain('Agenda');
        expect(await engine.executeRaw('SELECT entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL', [f.id, mem.localFact])).toEqual([{ entity_slug: slugA! }]);
        for (const entity of [slugA!, slugB!]) expect(JSON.stringify((await callOp(engine, f.id, 'recall', { entity }, true)).body)).not.toContain(mem.localFact);
      }
    }), 180_000);

  test('google contacts rename, purge tombstone refusal with carried fences/privacy, and A -> B -> A on managed brain', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, CONTACTS_CFG);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, f.dir);
        const state = { name: 'Purged Target' };
        const fetch = makeContactsFetch(state);
        const sync = async () => {
          await runGoogleSync(engine, f.id, cfg, options, fetch);
          await settleConnectorWrites(engine, f.id).catch(() => {});
          await disposePersistenceConsumer(engine);
        };

        await sync();
        await purgePage(engine, f.id, 'people/purged-target');
        await settleConnectorWrites(engine, f.id).catch(() => {});
        await disposePersistenceConsumer(engine);

        state.name = 'Alice Example';
        await sync();
        const mem = await attachBrainMemory(engine, f.id, 'people/alice-example', true, 'gcm', { markPrivate: true, addDatedLink: true });

        // Rename A -> B
        state.name = 'Alice Example-Chen';
        await sync();
        await assertMemoryPreserved(engine, f.id, 'people/alice-example', 'people/alice-example-chen', mem, { expectPrivate: true, expectDatedLink: true });

        // Attempt to rename B onto purged target -> refused at admission, B keeps all memory
        state.name = 'Purged Target';
        await sync();
        expect(await engine.getPage('people/purged-target', { sourceId: f.id })).toBeNull();
        await assertMemoryPreserved(engine, f.id, 'people/alice-example', 'people/alice-example-chen', mem, { expectPrivate: true, expectDatedLink: true });

        // Also test publication-time purge refusal (admission screen bypassed) while B holds facts + visibility: private
        const bypass = spyOn(ManagedConnectorSync.prototype as unknown as { carriesPurgedPage: () => Promise<boolean> }, 'carriesPurgedPage').mockResolvedValue(false);
        const quiet = spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
          await runGoogleSync(engine, f.id, cfg, options, fetch).catch(() => {});
          await settleConnectorWrites(engine, f.id).catch(() => {});
          await disposePersistenceConsumer(engine);
        } finally {
          quiet.mockRestore();
          bypass.mockRestore();
        }
        expect(await engine.getPage('people/purged-target', { sourceId: f.id })).toBeNull();
        await assertMemoryPreserved(engine, f.id, 'people/alice-example', 'people/alice-example-chen', mem, { expectPrivate: true, expectDatedLink: true });

        // Re-rename B -> A
        state.name = 'Alice Example';
        await sync();
        await assertMemoryPreserved(engine, f.id, 'people/alice-example-chen', 'people/alice-example', mem, { expectPrivate: true, expectDatedLink: true });
      }
    }), 180_000);

  for (const files of [true, false]) {
    test(`two google contacts with the same name keep their own pages and memory on managed brain (${files ? 'files written' : 'database only'})`, async () =>
      withEnv(fixture.env, async () => {
        for (const engine of fixture.engines) {
          const f = files ? await fixture.boundSource(engine, CONTACTS_CFG) : await fixture.source(engine, CONTACTS_CFG);
          await assertSameNameContactsStayApart(engine, f.id, f.dir, { managed: true, files });
        }
      }), 180_000);
  }

  test('a page restricted only by an access rule keeps its readers when a contact rename leaves the rule behind on managed brain', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, CONTACTS_CFG);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, f.dir);
        const state = { name: 'Alice Example' };
        const fetch = makeContactsFetch(state);
        const sync = async () => {
          await runGoogleSync(engine, f.id, cfg, options, fetch);
          await settleConnectorWrites(engine, f.id).catch(() => {});
          await disposePersistenceConsumer(engine);
        };
        await sync();
        const mem = await attachBrainMemory(engine, f.id, 'people/alice-example', true, 'grm', { addDatedLink: true });
        await restrictByRule(engine, f.id, 'people/alice-example');

        state.name = 'Alice Example-Chen';
        await sync();
        await assertRuleReadersKept(engine, f.id, 'people/alice-example', 'people/alice-example-chen', mem.localFact);
        await assertMemoryPreserved(engine, f.id, 'people/alice-example', 'people/alice-example-chen', mem, { expectDatedLink: true });
      }
    }), 180_000);

  test('timeline entries written into the page body survive a contact rename on managed brain', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, CONTACTS_CFG);
        const cfg = parseGoogleSourceConfig(CONTACTS_CFG, f.dir);
        const state = { name: 'Alice Example' };
        const fetch = makeContactsFetch(state);
        const settle = async () => {
          await settleConnectorWrites(engine, f.id).catch(() => {});
          await disposePersistenceConsumer(engine);
        };
        const rows = async (slug: string) => (await engine.executeRaw<{ summary: string }>(
          'SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL ORDER BY t.date, t.summary',
          [f.id, slug])).map((r) => r.summary);
        await runGoogleSync(engine, f.id, cfg, options, fetch);
        await settle();

        const summary = 'gxm signed the renewal with the founder';
        const got = await callOp(engine, f.id, 'get_page', { slug: 'people/alice-example', include_content: true }, false);
        const put = await callOp(engine, f.id, 'put_page', {
          slug: 'people/alice-example',
          content: `${String(got.body.content).trimEnd()}\n\n<!-- timeline -->\n\n- **2026-12-20** | notes/meeting-log — ${summary}\n`,
          expected_revision: got.body.revision,
        }, false);
        expect(put.isError).toBe(false);
        await settle();
        expect(await rows('people/alice-example')).toEqual([summary]);

        for (const name of ['Alice Example-Chen', 'Alice Example-chen']) {
          state.name = name;
          await runGoogleSync(engine, f.id, cfg, options, fetch);
          await settle();
          expect(await engine.getPage('people/alice-example', { sourceId: f.id })).toBeNull();
          expect((await engine.getPage('people/alice-example-chen', { sourceId: f.id }))?.title).toBe(name);
          expect(await rows('people/alice-example-chen')).toEqual([summary]);
        }
      }
    }), 180_000);

  test('apple contacts rename and A -> B -> A on managed brain', async () =>
    withEnv(fixture.env, async () => {
      const stub = new ContactsStub().start();
      try {
        const tokenFile = join(fixture.home, 'ac-managed-token.json');
        writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
        chmodSync(tokenFile, 0o600);
        const rawCfg = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
        const person = (given: string, family: string): StubContact => ({
          given_name: given,
          family_name: family,
          emails: [{ label: null, value: 'dana-managed@example.invalid' }],
        });
        for (const engine of fixture.engines) {
          const f = await fixture.source(engine, rawCfg);
          const cfg = parseAppleContactsSourceConfig(rawCfg);
          const sync = async () => {
            await runAppleContactsSync(engine, f.id, cfg, options as SyncOpts, { log() {} });
            await settleConnectorWrites(engine, f.id).catch(() => {});
            await disposePersistenceConsumer(engine);
          };

          stub.upsert('acm1', person('Dana', 'Example'));
          await sync();
          const slugA = (await liveSlugs(engine, f.id)).find((s) => s.includes('dana'))!;
          expect(slugA).toBeDefined();
          const mem = await attachBrainMemory(engine, f.id, slugA, true, 'acm', { addDatedLink: true, skipRemoteRemember: true });

          // Rename A -> B
          stub.upsert('acm1', person('Dana', 'Example-Park'));
          await sync();
          const slugB = (await liveSlugs(engine, f.id)).find((s) => s.includes('park'))!;
          expect(slugB).toBeDefined();
          expect(slugB).not.toBe(slugA);
          await assertMemoryPreserved(engine, f.id, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

          // Re-rename B -> A
          stub.upsert('acm1', person('Dana', 'Example'));
          await sync();
          await assertMemoryPreserved(engine, f.id, slugB, slugA, mem, { expectPrivate: true, expectDatedLink: true });
        }
      } finally {
        stub.stop();
      }
    }), 180_000);

  test('gmail thread slug move on managed brain preserves memory, trust tiers, open_loops, alias, and privacy', async () =>
    withEnv(fixture.env, async () => {
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, GMAIL_CFG);
        const cfg = parseGoogleSourceConfig(GMAIL_CFG, f.dir);
        const sentAt = Date.now() - 3_600_000;
        const gState = { subject: 'Managed partnership terms', sentAt, body: 'Initial managed partnership discussion.' };
        const fetch = makeGmailFetch(gState);
        const sync = async () => {
          await runGoogleSync(engine, f.id, cfg, options, fetch);
          await settleConnectorWrites(engine, f.id);
          await disposePersistenceConsumer(engine);
        };

        await sync();
        const slugA = gmailSlug('17ff00000013087a', 'Managed partnership terms', sentAt);
        const mem = await attachBrainMemory(engine, f.id, slugA, true, 'gmm', { markPrivate: true, addDatedLink: true });

        await engine.executeRaw(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, thread_id, page_slug, detector)
           VALUES ($1, 'loop-move-managed-13087', 'unanswered_inbound', 'Reply to managed terms', '17ff00000013087a', $2, 'manual')`,
          [f.id, slugA],
        );

        gState.subject = 'Managed partnership terms revised';
        gState.body = 'Revised managed partnership discussion.';
        await sync();
        const slugB = gmailSlug('17ff00000013087a', 'Managed partnership terms revised', sentAt);
        expect(slugB).not.toBe(slugA);
        await assertMemoryPreserved(engine, f.id, slugA, slugB, mem, { expectPrivate: true, expectDatedLink: true });

        const loops = await engine.executeRaw<{ page_slug: string | null }>(
          'SELECT page_slug FROM open_loops WHERE source_id = $1 AND dedup_key = $2',
          [f.id, 'loop-move-managed-13087'],
        );
        expect(loops).toEqual([{ page_slug: slugB }]);
      }
    }), 180_000);
});

for (const backend of testBackends()) {
  describe(`[${backend}] #13087 strict canonical:git managed sync moves`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test('strict git: moved private contact writes zero plaintext file on disk; moved public contact writes carried fences and added tags to new file and removes old file', async () =>
      withEnv({ CONNECTOR_TEST_TOKEN: 'local' }, () =>
        managedBrain(async ({ engine, root }) => {
          await strictSource(engine);
          const cfg = parseGoogleSourceConfig(CONTACTS_CFG, root);
          let privName = 'Private Alice Example';
          let pubName = 'Public Bob Example';
          const fetch = withGoogleAccount(async (url: string) => {
            const u = new URL(url);
            if (u.pathname.endsWith('/people/me/connections')) {
              return json({ connections: [contact('priv1', privName), contact('pub1', pubName)], nextSyncToken: 'strict-tok-1' });
            }
            if (u.pathname.endsWith('/contactGroups')) return json({ contactGroups: [] });
            throw new Error(`Unexpected strict Google fixture route: ${url}`);
          }, ACCOUNT);
          const sync = async () => {
            await runGoogleSync(engine, 'default', cfg, options, fetch);
            await settleConnectorWrites(engine, 'default');
            await disposePersistenceConsumer(engine);
          };

          await sync();
          const privMem = await attachBrainMemory(engine, 'default', 'people/private-alice-example', true, 'sgitpriv', { markPrivate: true, addDatedLink: true });
          const pubMem = await attachBrainMemory(engine, 'default', 'people/public-bob-example', true, 'sgitpub', { markPrivate: false, addDatedLink: true });
          expect(existsSync(join(root, 'people/private-alice-example.md'))).toBe(false);
          expect(existsSync(join(root, 'people/public-bob-example.md'))).toBe(true);

          privName = 'Private Alice Example-Renamed';
          pubName = 'Public Bob Example-Renamed';
          await sync();

          // Private moved page: zero plaintext bytes on disk, all memory + privacy intact in DB
          expect(existsSync(join(root, 'people/private-alice-example.md'))).toBe(false);
          expect(existsSync(join(root, 'people/private-alice-example-renamed.md'))).toBe(false);
          await assertMemoryPreserved(engine, 'default', 'people/private-alice-example', 'people/private-alice-example-renamed', privMem, { expectPrivate: true, expectDatedLink: true });

          // Public moved page: old file removed, new file holds carried fences + added tag, all memory intact
          expect(existsSync(join(root, 'people/public-bob-example.md'))).toBe(false);
          expect(existsSync(join(root, 'people/public-bob-example-renamed.md'))).toBe(true);
          const newBytes = readFileSync(join(root, 'people/public-bob-example-renamed.md'), 'utf8');
          expect(newBytes).toContain('<!--- gbrain:facts:begin -->');
          expect(newBytes).toContain('<!--- gbrain:links:begin -->');
          expect(newBytes).toContain(pubMem.tag);
          await assertMemoryPreserved(engine, 'default', 'people/public-bob-example', 'people/public-bob-example-renamed', pubMem, { expectPrivate: false, expectDatedLink: true });
        }, {
          databaseUrl,
          setup: async ({ engine, root }) => {
            initStrictCheckout(root);
            await engine.executeRaw("UPDATE sources SET config=$1::text::jsonb WHERE id='default'", [JSON.stringify(CONTACTS_CFG)]);
          },
        }),
      ), 180_000);

    test('strict git: readable_by-only contact preserves readable_by and Git file without fabricating visibility: private, and A -> B -> A bounce-back keeps new provider tags without drift', async () =>
      withEnv({ CONNECTOR_TEST_TOKEN: 'local' }, () =>
        managedBrain(async ({ engine, root }) => {
          await strictSource(engine);
          const cfg = parseGoogleSourceConfig(CONTACTS_CFG, root);
          let memberName = 'Member Carol Example';
          let bounceName = 'Bounce Dan Example';
          let bounceGroups: Array<{ contactGroupMembership: { contactGroupResourceName: string } }> = [];
          const fetch = withGoogleAccount(async (url: string) => {
            const u = new URL(url);
            if (u.pathname.endsWith('/people/me/connections')) {
              return json({
                connections: [
                  contact('mem1', memberName),
                  { ...contact('bnc1', bounceName), ...(bounceGroups.length ? { memberships: bounceGroups } : {}) },
                ],
                nextSyncToken: 'strict-tok-rb',
              });
            }
            if (u.pathname.endsWith('/contactGroups')) {
              return json({ contactGroups: [{ resourceName: 'contactGroups/grp-clients', name: 'clients', formattedName: 'Clients' }] });
            }
            throw new Error(`Unexpected strict Google fixture route: ${url}`);
          }, ACCOUNT);
          const sync = async () => {
            await runGoogleSync(engine, 'default', cfg, options, fetch);
            await settleConnectorWrites(engine, 'default');
            await disposePersistenceConsumer(engine);
          };

          await sync();

          // 1. Add readable_by ONLY (no visibility: private) on mem1
          const gotMem = await callOp(engine, 'default', 'get_page', { slug: 'people/member-carol-example', include_content: true }, false);
          expect(gotMem.isError).toBe(false);
          const withReaders = String(gotMem.body.content ?? '').replace(/^---\n/, '---\nreadable_by:\n  - alice\n');
          const putMem = await callOp(engine, 'default', 'put_page', {
            slug: 'people/member-carol-example',
            content: withReaders,
            ...(gotMem.body.revision ? { expected_revision: gotMem.body.revision } : {}),
          }, false);
          expect(putMem.isError).toBe(false);
          await settleConnectorWrites(engine, 'default');
          await disposePersistenceConsumer(engine);
          expect(existsSync(join(root, 'people/member-carol-example.md'))).toBe(true);

          // In-place sync + rename must keep readable_by, NOT fabricate visibility: private, and keep the Git file
          await sync();
          expect(existsSync(join(root, 'people/member-carol-example.md'))).toBe(true);
          const afterInPlace = await engine.getPage('people/member-carol-example', { sourceId: 'default' });
          expect(afterInPlace?.frontmatter?.readable_by).toEqual(['alice']);
          expect(afterInPlace?.frontmatter?.visibility).not.toBe('private');

          memberName = 'Member Carol Example-Renamed';
          await sync();
          expect(existsSync(join(root, 'people/member-carol-example.md'))).toBe(false);
          expect(existsSync(join(root, 'people/member-carol-example-renamed.md'))).toBe(true);
          const afterMove = await engine.getPage('people/member-carol-example-renamed', { sourceId: 'default' });
          expect(afterMove?.frontmatter?.readable_by).toEqual(['alice']);
          expect(afterMove?.frontmatter?.visibility).not.toBe('private');
          const remoteHidden = await callOp(engine, 'default', 'get_page', { slug: 'people/member-carol-example-renamed' }, true);
          expect(remoteHidden.isError).toBe(true);

          // 2. Bounce-back A -> B -> A with a NEW provider group tag and a stale tag left on soft-deleted tombstone A
          const addTagRes = await callOp(engine, 'default', 'add_tag', { slug: 'people/bounce-dan-example', tag: 'bounce-manual-tag' }, false);
          expect(addTagRes.isError).toBe(false);
          const addStaleRes = await callOp(engine, 'default', 'add_tag', { slug: 'people/bounce-dan-example', tag: 'stale-tombstone-tag' }, false);
          expect(addStaleRes.isError).toBe(false);
          await settleConnectorWrites(engine, 'default');
          await disposePersistenceConsumer(engine);

          bounceName = 'Bounce Dan Example-Moved';
          await sync();
          expect(await engine.getPage('people/bounce-dan-example', { sourceId: 'default' })).toBeNull();
          expect(await engine.getPage('people/bounce-dan-example-moved', { sourceId: 'default' })).not.toBeNull();

          // Remove 'stale-tombstone-tag' on B so tombstone A still holds it while live B does not
          const remStaleRes = await callOp(engine, 'default', 'remove_tag', { slug: 'people/bounce-dan-example-moved', tag: 'stale-tombstone-tag' }, false);
          expect(remStaleRes.isError).toBe(false);
          await settleConnectorWrites(engine, 'default');
          await disposePersistenceConsumer(engine);

          // Rename back B -> A with a NEW provider group tag ('clients')
          bounceName = 'Bounce Dan Example';
          bounceGroups = [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/grp-clients' } }];
          await sync();

          // A is live, B is retired (no file_database_drift!), carried manual tag survives, stale tombstone tag is gone, and new Google group is preserved
          expect(await engine.getPage('people/bounce-dan-example-moved', { sourceId: 'default' })).toBeNull();
          expect(existsSync(join(root, 'people/bounce-dan-example-moved.md'))).toBe(false);
          expect(existsSync(join(root, 'people/bounce-dan-example.md'))).toBe(true);
          const revivedA = await engine.getPage('people/bounce-dan-example', { sourceId: 'default' });
          expect(revivedA).not.toBeNull();
          expect(revivedA!.frontmatter?.groups).toEqual(['Clients']);
          const aTags = await engine.executeRaw<{ tag: string; tag_source: string | null }>(
            'SELECT tag, tag_source FROM tags WHERE page_id = $1 ORDER BY tag',
            [Number(revivedA!.id)],
          );
          const tagNames = aTags.map((t) => t.tag);
          expect(tagNames).toContain('bounce-manual-tag');
          expect(tagNames).not.toContain('stale-tombstone-tag');
          expect(aTags.find((t) => t.tag === 'bounce-manual-tag')?.tag_source).toBe('added');

          // 3. Managed Apple Contacts bounce-back A -> B -> A with a NEW provider frontmatter tag ('clients')
          //    verifies clearStaleTargetTags preserves ready.parsedPage.tags while clearing stale tombstone tags.
          const stub = new ContactsStub().start();
          try {
            const tokenFile = join(root, '..', 'ac-bounce-token.json');
            writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
            chmodSync(tokenFile, 0o600);
            const rawAcCfg = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
            await engine.executeRaw("UPDATE sources SET config=$1::text::jsonb WHERE id='default'", [JSON.stringify(rawAcCfg)]);
            const acCfg = parseAppleContactsSourceConfig(rawAcCfg);
            const syncApple = async () => {
              await runAppleContactsSync(engine, 'default', acCfg, options as SyncOpts, { log() {} });
              await settleConnectorWrites(engine, 'default');
              await disposePersistenceConsumer(engine);
            };
            stub.upsert('AC-BOUNCE-1', { given_name: 'Apple', family_name: 'Bounce', emails: [{ label: 'work', value: 'abounce@example.invalid' }], groups: [] });
            await syncApple();
            expect((await callOp(engine, 'default', 'add_tag', { slug: 'contacts/apple/apple-bounce', tag: 'apple-manual-tag' }, false)).isError).toBe(false);
            expect((await callOp(engine, 'default', 'add_tag', { slug: 'contacts/apple/apple-bounce', tag: 'apple-stale-tag' }, false)).isError).toBe(false);
            await settleConnectorWrites(engine, 'default');
            await disposePersistenceConsumer(engine);

            stub.upsert('AC-BOUNCE-1', { given_name: 'Apple', family_name: 'Bounce-Moved', emails: [{ label: 'work', value: 'abounce@example.invalid' }], groups: [] });
            await syncApple();
            expect((await callOp(engine, 'default', 'remove_tag', { slug: 'contacts/apple/apple-bounce-moved', tag: 'apple-stale-tag' }, false)).isError).toBe(false);
            await settleConnectorWrites(engine, 'default');
            await disposePersistenceConsumer(engine);

            stub.upsert('AC-BOUNCE-1', { given_name: 'Apple', family_name: 'Bounce', emails: [{ label: 'work', value: 'abounce@example.invalid' }], groups: ['clients'] });
            await syncApple();
            expect(await engine.getPage('contacts/apple/apple-bounce-moved', { sourceId: 'default' })).toBeNull();
            const revivedApple = await engine.getPage('contacts/apple/apple-bounce', { sourceId: 'default' });
            expect(revivedApple).not.toBeNull();
            const appleTags = await engine.executeRaw<{ tag: string; tag_source: string | null }>(
              'SELECT tag, tag_source FROM tags WHERE page_id = $1 ORDER BY tag',
              [Number(revivedApple!.id)],
            );
            expect(appleTags.map((t) => t.tag)).toEqual(['apple-manual-tag', 'clients']);
            expect(appleTags.find((t) => t.tag === 'apple-manual-tag')?.tag_source).toBe('added');
          } finally {
            stub.stop();
          }
        }, {
          databaseUrl,
          setup: async ({ engine, root }) => {
            initStrictCheckout(root);
            await engine.executeRaw("UPDATE sources SET config=$1::text::jsonb WHERE id='default'", [JSON.stringify(CONTACTS_CFG)]);
          },
        }),
      ), 180_000);

    test('review regressions: privacy alias carry, takes/take_proposals collision preservation, unmanaged Apple purge refusal, and assertMovedSnapshotUnchanged conflict', async () =>
      withUnmanagedBrain(databaseUrl, async (engine, root) => {
        // 1. Unit check: readable_by-only and alias-private do not fabricate visibility: private
        const rbTarget: Record<string, unknown> = { title: 'Readable' };
        applyCarriedPrivacyFrontmatter({ type: 'person', frontmatter: { readable_by: ['alice'] } }, rbTarget);
        expect(rbTarget.readable_by).toEqual(['alice']);
        expect(rbTarget.visibility).toBeUndefined();

        const rbMd = carryPrivacyIntoMarkdown({ type: 'person', frontmatter: { readable_by: ['alice'] } }, '---\ntitle: Readable\n---\n\nBody\n');
        expect(rbMd).toContain('readable_by:');
        expect(rbMd).not.toContain('visibility: private');

        const aliasTarget: Record<string, unknown> = { title: 'Confidential' };
        applyCarriedPrivacyFrontmatter({ type: 'person', frontmatter: { access: 'private' } }, aliasTarget);
        expect(aliasTarget.access).toBe('private');
        expect(aliasTarget.visibility).toBeUndefined();

        // Pass 2 regression: alias-private source carried onto provider render with explicit visibility: world stays private
        const aliasOverWorld = carryPrivacyIntoMarkdown(
          { type: 'person', frontmatter: { access: 'private' } },
          '---\ntitle: Alias Private\nvisibility: world\n---\n\nBody\n',
        );
        expect(isPrivacyPrivatePage(parseMarkdown(aliasOverWorld, 'people/alias-private.md'))).toBe(true);
        const aliasOverPublic = carryPrivacyIntoMarkdown(
          { type: 'person', frontmatter: { access: 'private' } },
          '---\ntitle: Alias Private\naccess: public\n---\n\nBody\n',
        );
        expect(isPrivacyPrivatePage(parseMarkdown(aliasOverPublic, 'people/alias-private.md'))).toBe(true);

        // 2. Colliding takes + take_proposals migration preserves live source take over stale target take
        const sourceId = 'takes-move-13087';
        const dir = join(root, sourceId);
        mkdirSync(dir, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [sourceId, dir, JSON.stringify({ kind: 'google' })]);
        await seedCompanionPage(engine, sourceId, 'people/takes-src', 'Takes Src', false);
        await seedCompanionPage(engine, sourceId, 'people/takes-dst', 'Takes Dst', false);
        const srcPage = (await engine.getPage('people/takes-src', { sourceId }))!;
        const dstPage = (await engine.getPage('people/takes-dst', { sourceId }))!;

        await engine.executeRaw(
          `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, resolved_outcome, resolved_quality)
           VALUES ($1, 1, 'Live moved take claim', 'bet', 'owner', 0.9, true, 'correct'),
                  ($2, 1, 'Stale target colliding take', 'bet', 'owner', 0.2, false, 'incorrect'),
                  ($2, 2, 'Stale target extra take', 'bet', 'owner', 0.1, false, 'incorrect')`,
          [Number(srcPage.id), Number(dstPage.id)],
        );
        // Seed colliding take_proposals (same content_hash, prompt_version, claim_text) on both src and dst to prove zero 23505 crash
        await engine.executeRaw(
          `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id)
           VALUES ($1, 'people/takes-src', 'hash-1', 'v1', 'run-live', 'Proposed moved take', 'bet', 'owner', 0.8, 'test-model'),
                  ($1, 'people/takes-dst', 'hash-1', 'v1', 'run-stale', 'Proposed moved take', 'bet', 'owner', 0.2, 'test-model')`,
          [sourceId],
        );

        // Seed GST-2521 owner page_label_guards on srcPage (stored as external_untrusted with visibility: private)
        await engine.executeRaw(
          `UPDATE pages SET trust_tier = 'external_untrusted', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE id IN ($1, $2)`,
          [Number(srcPage.id), Number(dstPage.id)],
        );
        await raisePageLabelGuard(engine, sourceId, 'people/takes-src');

        // Seed open_loops counterparty rows: same-source (NULL counterparty_source_id), matching cross-source, and foreign counterparty_source_id
        const foreignSrc = 'foreign-cp-13087';
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [foreignSrc, join(root, foreignSrc), '{}']);
        await engine.executeRaw(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, page_slug, counterparty_slug, counterparty_source_id)
           VALUES ($1, 'dk-1', 'commitment_owed_to_me', 'Same source loop', 'manual', 'threads/t1', 'people/takes-src', NULL),
                  ($2, 'dk-2', 'commitment_owed_to_me', 'Cross source loop', 'manual', 'threads/t2', 'people/takes-src', $1),
                  ($1, 'dk-3', 'commitment_owed_to_me', 'Foreign cp loop', 'manual', 'threads/t3', 'people/takes-src', $2)`,
          [sourceId, foreignSrc],
        );

        await engine.transaction(async (tx) => {
          await migrateMovedConnectorPage(tx, sourceId, 'people/takes-src', 'people/takes-dst', {
            fromPageId: Number(srcPage.id),
            toPageId: Number(dstPage.id),
            clearStaleTargetTags: true,
          });
        });

        const movedTakes = await engine.executeRaw<{ row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT row_num, claim, resolved_quality FROM takes WHERE page_id = $1 ORDER BY row_num',
          [Number(dstPage.id)],
        );
        expect(movedTakes).toEqual([{ row_num: 1, claim: 'Live moved take claim', resolved_quality: 'correct' }]);
        const movedProposals = await engine.executeRaw<{ page_slug: string; proposal_run_id: string }>(
          'SELECT page_slug, proposal_run_id FROM take_proposals WHERE source_id = $1 ORDER BY proposal_run_id',
          [sourceId],
        );
        expect(movedProposals).toEqual([{ page_slug: 'people/takes-dst', proposal_run_id: 'run-live' }]);

        // GST-2521 owner label guard survived on dstPage and still holds agent_written below operator_curated
        const guardedDst = (await engine.getPage('people/takes-dst', { sourceId }))!;
        const guardTier = await labelGuardTier(
          engine,
          { tier: 'agent_written', origin: { kind: 'local' } } as never,
          { id: Number(guardedDst.id), frontmatter: guardedDst.frontmatter as Record<string, unknown> },
          'external_untrusted',
        );
        expect(guardTier).toBe('operator_curated');

        // Federated open_loops.counterparty_slug: same-source and matching cross-source moved; foreign counterparty_source_id untouched
        const cpRows = await engine.executeRaw<{ dedup_key: string; counterparty_slug: string | null; counterparty_source_id: string | null }>(
          'SELECT dedup_key, counterparty_slug, counterparty_source_id FROM open_loops WHERE dedup_key IN ($1, $2, $3) ORDER BY dedup_key',
          ['dk-1', 'dk-2', 'dk-3'],
        );
        expect(cpRows).toEqual([
          { dedup_key: 'dk-1', counterparty_slug: 'people/takes-dst', counterparty_source_id: null },
          { dedup_key: 'dk-2', counterparty_slug: 'people/takes-dst', counterparty_source_id: sourceId },
          { dedup_key: 'dk-3', counterparty_slug: 'people/takes-src', counterparty_source_id: foreignSrc },
        ]);

        // A target that was never soft-deleted resolves the same collision the same way: the moved page's copy stays, without 23505.
        await engine.executeRaw(
          `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id)
           VALUES ($1, 'people/takes-src', 'hash-1', 'v1', 'run-dup', 'Proposed moved take', 'bet', 'owner', 0.5, 'test-model')`,
          [sourceId],
        );
        await engine.transaction(async (tx) => {
          await migrateMovedConnectorPage(tx, sourceId, 'people/takes-src', 'people/takes-dst', {
            fromPageId: Number(srcPage.id),
            toPageId: Number(dstPage.id),
            clearStaleTargetTags: false,
          });
        });
        const afterDupProposals = await engine.executeRaw<{ page_slug: string; proposal_run_id: string }>(
          'SELECT page_slug, proposal_run_id FROM take_proposals WHERE source_id = $1 ORDER BY proposal_run_id',
          [sourceId],
        );
        expect(afterDupProposals).toEqual([{ page_slug: 'people/takes-dst', proposal_run_id: 'run-dup' }]);

        // Pass 2 regression: intentCarriesContent + intentCarriesPurgedContent inspect intent.rawPurgeContent so finishTerminal compacts it
        const rawRender = '---\ntitle: Purged Raw\ntype: person\n---\n# Purged Raw\n\nExact raw render.\n';
        const privaciedRender = '---\ntitle: Purged Raw\ntype: person\nvisibility: private\n---\n# Purged Raw\n\nExact raw render.\n';
        await importFromContent(engine, 'people/purged-raw-13087', rawRender, {
          sourceId,
          noEmbed: true,
          filename: 'purged-raw-13087.md',
        } as never);
        await purgePage(engine, sourceId, 'people/purged-raw-13087');
        expect(intentCarriesContent({ rawPurgeContent: rawRender })).toBe(true);
        expect(
          await intentCarriesPurgedContent(
            engine,
            { source_id: sourceId, slug: 'people/purged-raw-13087', intent: { content: privaciedRender } },
            { facts: false, pages: true },
          ),
        ).toBe(false);
        expect(
          await intentCarriesPurgedContent(
            engine,
            { source_id: sourceId, slug: 'people/purged-raw-13087', intent: { content: privaciedRender, rawPurgeContent: rawRender } },
            { facts: false, pages: true },
          ),
        ).toBe(true);

        // 3. assertMovedSnapshotUnchanged rejects stale moved revision with revision_conflict
        const staleSnap = await engine.readPageSnapshot('people/takes-dst', { sourceId });
        expect(staleSnap).not.toBeNull();
        await engine.putPage('people/takes-dst', {
          type: 'company',
          title: 'Takes Dst Updated',
          compiled_truth: 'Advanced revision.',
          timeline: '',
          frontmatter: { title: 'Takes Dst Updated', type: 'company' },
        } as never, { sourceId } as never);
        await expect(
          assertMovedSnapshotUnchanged(
            engine,
            { source_id: sourceId, slug: 'people/takes-new' } as never,
            staleSnap,
            (code, msg, _row, cause) => new OperationError(code, msg, cause),
          ),
        ).rejects.toMatchObject({ code: 'revision_conflict' });

        // 4. Unmanaged Apple Contacts move onto a purged target slug with carried fences + privacy refuses resurrection
        const stub = new ContactsStub().start();
        try {
          const tokenFile = join(root, 'ac-purge-token.json');
          writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
          chmodSync(tokenFile, 0o600);
          const appleId = 'apple-purge-unmanaged';
          const appleDir = join(root, appleId);
          mkdirSync(appleDir, { recursive: true });
          const rawAcCfg = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
          await engine.executeRaw(
            'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
            [appleId, appleDir, JSON.stringify(rawAcCfg)],
          );
          const acCfg = parseAppleContactsSourceConfig(rawAcCfg);
          const syncApple = () => runAppleContactsSync(engine, appleId, acCfg, options as SyncOpts, { log() {} });

          // Seed AC-PURGE-1 at contacts/apple/purged-target, then purge it so its tombstone records the exact raw render hash
          stub.upsert('AC-PURGE-1', { given_name: 'Purged', family_name: 'Target', emails: [{ label: 'work', value: 'origin@example.invalid' }] });
          await syncApple();
          expect(await engine.getPage('contacts/apple/purged-target', { sourceId: appleId })).not.toBeNull();
          await purgePage(engine, appleId, 'contacts/apple/purged-target');

          // Rename AC-PURGE-1 -> Origin Contact so it lands live at contacts/apple/origin-contact, then attach carried fences + privacy
          stub.upsert('AC-PURGE-1', { given_name: 'Origin', family_name: 'Contact', emails: [{ label: 'work', value: 'origin@example.invalid' }] });
          await syncApple();
          expect(await engine.getPage('contacts/apple/origin-contact', { sourceId: appleId })).not.toBeNull();
          await attachBrainMemory(engine, appleId, 'contacts/apple/origin-contact', false, 'acpu', { skipRemoteRemember: true });

          // Rename AC-PURGE-1 back to Purged Target (pre-carry raw markdown matches tombstone, post-carry markdown differs because of carried fences)
          stub.upsert('AC-PURGE-1', { given_name: 'Purged', family_name: 'Target', emails: [{ label: 'work', value: 'origin@example.invalid' }] });
          await syncApple();

          // Purged target must NOT be resurrected, and AC-PURGE-1 must stay live at contacts/apple/origin-contact
          expect(await engine.getPage('contacts/apple/purged-target', { sourceId: appleId })).toBeNull();
          expect(await engine.getPage('contacts/apple/origin-contact', { sourceId: appleId })).not.toBeNull();
        } finally {
          stub.stop();
        }
      }), 180_000);
  });
}
