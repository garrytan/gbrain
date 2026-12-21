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

  const factRows = await engine.executeRaw<{ fact: string; trust_tier: string; write_origin: unknown }>(
    'SELECT fact, trust_tier, write_origin FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL',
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

  return {
    remoteFact: opts.skipRemoteRemember ? '' : remoteFact,
    localFact,
    remoteTier: rf?.trust_tier ?? '',
    localTier: lf!.trust_tier,
    remoteOrigin: rf?.write_origin ?? null,
    localOrigin: lf!.write_origin,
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

  // 1. Facts exist under newSlug, active, with exact preserved trust_tier and write_origin
  const facts = await engine.executeRaw<{
    fact: string;
    entity_slug: string | null;
    source_markdown_slug: string | null;
    trust_tier: string;
    write_origin: unknown;
    expired_at: string | null;
  }>(
    'SELECT fact, entity_slug, source_markdown_slug, trust_tier, write_origin, expired_at FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL',
    [sourceId, newSlug],
  );
  const rf = mem.remoteFact ? facts.find((f) => f.fact === mem.remoteFact) : undefined;
  const lf = facts.find((f) => f.fact === mem.localFact);
  if (mem.remoteFact) {
    expect(rf).toBeDefined();
    expect(rf!.trust_tier).toBe(mem.remoteTier);
    expect(rf!.write_origin).toEqual(mem.remoteOrigin);
    expect(rf!.source_markdown_slug).toBe(newSlug);
  }
  expect(lf).toBeDefined();
  expect(lf!.trust_tier).toBe(mem.localTier);
  expect(lf!.write_origin).toEqual(mem.localOrigin);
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
      CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture',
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

function makeCalendarFetch(state: { summary: string; startIso: string; endIso: string; description: string }) {
  return withGoogleAccount(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.includes('/calendars/') && u.pathname.endsWith('/events')) {
      return json({
        items: [{
          id: 'ev13087',
          status: 'confirmed',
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
    account: 'owner@example.com',
    threadId,
    subject,
    messages: [{
      id: '18ff00000013087a',
      threadId,
      from: 'partner@acme-example.test',
      fromAddress: 'partner@acme-example.test',
      to: ['owner@example.com'],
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

for (const backend of testBackends()) {
  describe(`[${backend}] #13087 unmanaged sync moves preserve brain-added memory and privacy`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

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
      withEnv({ CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture' }, () =>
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
  });
}
