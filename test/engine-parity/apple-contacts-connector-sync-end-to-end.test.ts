/**
 * Engine parity: a managed Apple Contacts connector sync end to end (row 70a, the apple-contacts kind), on every engine
 * arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1, multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: syncs of one Apple Contacts source on a managed brain answer the same on every arm, and between them
 *    they drive every phase of runAppleContactsSync (apple-contacts-source.ts) the managed path reaches: the source row
 *    read, the managed state load, the identity reviews, person-fact holders and pending deletions read back, the
 *    first snapshot (owned contacts, the snapshot floor, one page per contact), the identity link of a contact that
 *    matches one person page exactly and the review of a contact that matches two, the person-page Facts rows (company,
 *    job title, Contacts group) written and replaced, the incremental pass with a deletion recorded as pending and
 *    settled under the delete floor, a run with nothing new, a full run, the enrichment dry run after a clean pull,
 *    and the state save. The first case syncs four times: sync 1 imports six contacts, links one to its person page
 *    and writes its Facts rows, and leaves one in review; sync 2 changes that contact's company (its Company row is
 *    replaced) and deletes another (one of six, under the floor); sync 3 finds nothing new; sync 4 is a full run with
 *    the enrichment in dry_run, which proposes the job title the person page holds. The second case deletes three of
 *    five contacts (the floor holds them and the sync refuses apple_contacts_delete_floor), then the helper forgets the
 *    cursor (410) and the snapshot that follows, with the three back, clears what the floor held. After each sync, the
 *    receipt or refusal, the contact pages, the person-page facts, the identity link, the review, holder, pending and
 *    enrichment records, the connector state and the queued jobs are the same as on PGLite, and the summary matches
 *    EXPECTED_SYNCS / EXPECTED_FLOOR.
 *  - Regression: on a managed Rust brain the kind stop refused the sync `engine_capability_missing` (raw_sql) (row 70a
 *    in docs/designs/RUST_ENGINE.md, persistence/connector-kind-stop.ts); past it, the source row read and the
 *    op_checkpoints, identity and facts reads in the apple-contacts modules were raw SQL.
 *  - Why existing coverage misses it: apple-contacts-source.test.ts runs unmanaged syncs on PGLite and Postgres only;
 *    the per-kind refusal pin (retired with row 70a) pinned the refusal, not a sync.
 *  - Seam: the GBrain Helper Contacts route (an in-memory helper answering `changes(cursor)`). Real engines, real
 *    managed mode, the real write consumer.
 *  - Served Rust arm (GBRAIN_TEST_RUST_SERVED=1): the client has no store, so the arm check reads the owner behind it
 *    (expectArmMultiuser); the receipts, pages, facts and records compared are what the client reads back.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { expectArmMultiuser, withManagedConnectorBrain } from './managed-connector-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { options } from '../helpers/connector-fixture.ts';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import { runAppleContactsSync } from '../../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../../src/core/apple-contacts/source-config.ts';
import { readIdentityReviews } from '../../src/core/apple-contacts/identity-match.ts';
import { readPersonFactHolders } from '../../src/core/apple-contacts/person-facts.ts';
import { readPendingDeletes } from '../../src/core/apple-contacts/review-status.ts';
import { ENRICH_CONFIG_KEY, readEnrichRecord } from '../../src/core/apple-contacts/enrich.ts';
import type { AppleContact, AppleContactChange, AppleContactsPage } from '../../src/core/apple-contacts/types.ts';
import { AppleContactsCursorExpiredError, type AppleContactsHelper } from '../../src/core/apple/contacts-client.ts';
import { listEntityIdentities } from '../../src/core/entity-identity.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'contacts';
const CONFIG = (home: string) => ({ kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: 1, ac_token_file: join(home, 'helper-token'),
  owner_only: true, federated: false });
type Cfg = ReturnType<typeof parseAppleContactsSourceConfig>;

const card = (id: string, given: string, family: string, email: string, extra: Partial<AppleContact> = {}): AppleContact => ({
  id, givenName: given, familyName: family, nickname: null, organization: null, jobTitle: null,
  emails: [{ label: 'work', value: email }], phones: [], groups: [], ...extra });

/**
 * An in-memory GBrain Helper Contacts route: no cursor reads the whole address book (one page, full:true); a cursor
 * `seq:<n>` reads the contacts changed after change n. `expire()` makes every cursor issued so far answer 410.
 */
class Helper implements AppleContactsHelper {
  contacts = new Map<string, AppleContact>();
  history: string[] = [];
  expiredBefore = 0;
  calls: string[] = [];
  upsert(contact: AppleContact): void { this.contacts.set(contact.id, contact); this.history.push(contact.id); }
  remove(id: string): void { this.contacts.delete(id); this.history.push(id); }
  expire(): void { this.expiredBefore = this.history.length + 1; }
  async changes(cursor: string | null): Promise<AppleContactsPage> {
    this.calls.push(cursor ?? 'snapshot');
    const next = `seq:${this.history.length}`;
    if (cursor === null) {
      const items: AppleContactChange[] = [...this.contacts.values()].map(contact => ({ op: 'upsert', id: contact.id, contact }));
      return { items, meta: { nextCursor: next, more: false, full: true } };
    }
    const seq = Number(cursor.slice('seq:'.length));
    if (seq < this.expiredBefore) throw new AppleContactsCursorExpiredError();
    const items: AppleContactChange[] = [...new Set(this.history.slice(seq))].map(id => {
      const contact = this.contacts.get(id);
      return contact ? { op: 'upsert', id, contact } : { op: 'delete', id };
    });
    return { items, meta: { nextCursor: next, more: false, full: false } };
  }
}

function addressBook(): Helper {
  const helper = new Helper();
  helper.upsert(card('c-alice', 'Alice', 'Example', 'alice@example.invalid', { organization: 'Acme Example', groups: ['Harbor Club'] }));
  helper.upsert(card('c-bob', 'Bob', 'Example', 'bob@example.invalid'));
  for (let i = 1; i <= 4; i++) helper.upsert(card(`c${i}`, `Contact${i}`, 'Example', `contact${i}@example.invalid`));
  return helper;
}

/** Person pages in the default source, written before the claim: one matches Alice's card exactly, two share Bob's address (a review). */
async function seedPeople(engine: BrainEngine) {
  const person = (slug: string, title: string, frontmatter: Record<string, unknown>) => engine.putPage(slug,
    { type: 'person', title, compiled_truth: `${title} works on the harbor project.`, timeline: '', frontmatter } as never, { sourceId: 'default' } as never);
  await person('people/alice-example', 'Alice Example', { email: 'alice@example.invalid', role: 'Engineer' });
  await person('people/bob-example', 'Bob Example', { email: 'bob@example.invalid' });
  await person('people/robert-example', 'Robert Example', { email: 'bob@example.invalid' });
}

async function afterSync(engine: BrainEngine, cfg: Cfg, outcome: SyncResult | { error: string }) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
  const state = await readManagedConnectorState(engine, SOURCE, String(source!.incarnation));
  const pages = await Promise.all((await engine.listPages({ sourceId: SOURCE, limit: 100 })).map(p => p.slug).sort()
    .map(async (slug) => {
      const page = await engine.getPage(slug, { sourceId: SOURCE });
      return { slug, type: page?.type, title: page?.title, frontmatter: page?.frontmatter ?? null, body: page?.compiled_truth ?? null };
    }));
  const facts = (await engine.listFactsSince('default', new Date(0), { limit: 200 } as never))
    .filter(f => f.source.startsWith('apple-contacts:') && !f.expired_at).map(f => `${f.entity_slug ?? ''} ${f.fact}`).sort();
  const links = (await listEntityIdentities(engine, { slug: 'people/alice-example', slugSourceId: 'default' }))
    .map(m => `${m.source_id}:${m.slug} ${m.established_by ?? ''}`).sort();
  const enrich = await readEnrichRecord(engine, SOURCE);
  const jobs = (await engine.listJobs({ limit: 200 })).map(job => ({ name: job.name, data: job.data }));
  const receipt = 'error' in outcome ? { error: outcome.error } : { status: outcome.status, added: outcome.added, modified: outcome.modified,
    deleted: outcome.deleted, failedFiles: outcome.failedFiles ?? 0, reason: (outcome as { reason?: string }).reason ?? null };
  const session = (await beginConnectorSync(engine, SOURCE, 'apple-contacts', cfg, { ...options }))!;
  const [checkpoint] = await engine.runSyncStatement<{ completed_keys: unknown }>('checkpoint_keys', ['managed-connector', session.checkpointKey]);
  const st = (checkpoint?.completed_keys as Array<{ state?: { cursor?: string | null; fps?: Record<string, string>; deferred?: string[] } }> | null)?.[0]?.state;
  return {
    receipt, pages, facts, links,
    reviews: (await readIdentityReviews(engine, SOURCE)).map(r => `${r.contact_id} ${r.slug} ${r.candidates.map(c => `${c.source_id}:${c.slug}`).sort().join(',')}${r.decided ? ` ${r.decided}` : ''}`),
    holders: await readPersonFactHolders(engine, SOURCE),
    pendingDeletes: await readPendingDeletes(engine, SOURCE),
    enrich: enrich ? { mode: enrich.mode, sent: enrich.sent, note: enrich.note, changes: enrich.changes.map(c => `${c.op} ${c.card} ${c.field} ${c.value} ${c.from} ${c.status}`) } : null,
    cursor: st?.cursor ?? null, fps: Object.keys(st?.fps ?? {}).sort(), deferred: st?.deferred ?? [], pending: state.pending.length, jobs,
  };
}

async function syncOnce(engine: BrainEngine, cfg: Cfg, helper: Helper, extra: Record<string, unknown> = {}) {
  let outcome: SyncResult | { error: string };
  try {
    outcome = await runAppleContactsSync(engine, SOURCE, cfg, { ...options, ...extra } as never, { helper, log: () => {}, now: () => Date.parse('2026-11-01T12:00:00Z') });
  } catch (error) {
    outcome = { error: (error as { code?: string }).code ?? String(error) };
  }
  await disposePersistenceConsumer(engine);
  return afterSync(engine, cfg, outcome);
}

describe('engine parity: a managed Apple Contacts connector sync end to end', () => {
  parityTest('four syncs import, link, update, skip and fully reread contacts; facts, links, records and state match', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, CONFIG, async (home) => {
    const cfg = parseAppleContactsSourceConfig(CONFIG(home));
    const helper = addressBook();
    const first = await syncOnce(engine, cfg, helper);
    helper.upsert(card('c-alice', 'Alice', 'Example', 'alice@example.invalid', { organization: 'Widget Co', groups: ['Harbor Club'] }));
    helper.remove('c4');
    const second = await syncOnce(engine, cfg, helper);
    const third = await syncOnce(engine, cfg, helper);
    await engine.setConfig(ENRICH_CONFIG_KEY, 'dry_run');
    const fourth = await syncOnce(engine, cfg, helper, { full: true });
    expectArmMultiuser(engine, backend);
    const out = [first, second, third, fourth];
    expect(summarize(out) as unknown[]).toEqual(EXPECTED_SYNCS);
    return out.map(s => ({ ...s, enrich: s.enrich ? { ...s.enrich } : null, jobs: s.jobs.map(j => j.name),
      pendingDeletes: { ...s.pendingDeletes, held: s.pendingDeletes.held ? { ...s.pendingDeletes.held, since: null } : null } }));
  }, () => seedPeople(engine)));

  parityTest('the delete floor holds three of five deletions and refuses; after a 410 the snapshot clears what it held', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, CONFIG, async (home) => {
    const cfg = parseAppleContactsSourceConfig(CONFIG(home));
    const helper = new Helper();
    for (let i = 1; i <= 5; i++) helper.upsert(card(`c${i}`, `Contact${i}`, 'Example', `contact${i}@example.invalid`));
    const steps = [await syncOnce(engine, cfg, helper)];
    for (const id of ['c1', 'c2', 'c3']) helper.remove(id);
    steps.push(await syncOnce(engine, cfg, helper));
    for (const id of ['c1', 'c2', 'c3']) helper.upsert(card(id, `Contact${id.slice(1)}`, 'Example', `contact${id.slice(1)}@example.invalid`, { organization: 'Acme Example' }));
    helper.expire();
    steps.push(await syncOnce(engine, cfg, helper));
    expectArmMultiuser(engine, backend);
    // The third sync's saved cursor answered 410, so it read a snapshot.
    expect(helper.calls).toEqual(['snapshot', 'seq:5', 'seq:8', 'snapshot']);
    expect(summarize(steps) as unknown[]).toEqual(EXPECTED_FLOOR);
    return steps.map(s => ({ ...s, jobs: s.jobs.map(j => j.name),
      pendingDeletes: { ...s.pendingDeletes, held: s.pendingDeletes.held ? { ...s.pendingDeletes.held, since: null } : null } }));
  }));
});

/** The checked projection of each sync (the arms compare everything `afterSync` returns). */
function summarize(steps: Awaited<ReturnType<typeof afterSync>>[]) {
  return steps.map(step => ({
    receipt: step.receipt,
    pages: step.pages.map(p => {
      const fm = (p.frontmatter ?? {}) as Record<string, unknown>;
      const keys = ['apple_contact_id', 'company', 'role'].filter(k => fm[k] !== undefined).map(k => `${k}=${fm[k]}`);
      return `${p.slug} ${p.type} "${p.title}" ${keys.join(' ')}`;
    }),
    facts: step.facts, links: step.links, reviews: step.reviews, holders: step.holders,
    pendingDeletes: { ids: step.pendingDeletes.ids, held: step.pendingDeletes.held ? `${step.pendingDeletes.held.code} ${step.pendingDeletes.held.contacts}/${step.pendingDeletes.held.owned}` : null },
    enrich: step.enrich, cursor: step.cursor, fps: step.fps, deferred: step.deferred, pending: step.pending, jobs: step.jobs.map(j => j.name),
  }));
}

/** The four syncs of the first case, as PGLite answers them. */
const EXPECTED_SYNCS: unknown[] = [
  {
    receipt: {"status": "synced", "added": 6, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null},
    pages: [
      "contacts/apple/alice-example person \"Alice Example\" apple_contact_id=c-alice company=Acme Example",
      "contacts/apple/bob-example person \"Bob Example\" apple_contact_id=c-bob",
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3",
      "contacts/apple/contact4-example person \"Contact4 Example\" apple_contact_id=c4",
    ],
    facts: [
      "people/alice-example Company: Acme Example",
      "people/alice-example Contacts group: Harbor Club",
    ],
    links: [
      "contacts:contacts/apple/alice-example apple-contacts",
      "default:people/alice-example apple-contacts",
    ],
    reviews: [
      "c-bob contacts/apple/bob-example default:people/bob-example,default:people/robert-example",
    ],
    holders: {"default\tpeople/alice-example": "c-alice"},
    pendingDeletes: {"ids": [], "held": null},
    enrich: null,
    cursor: "seq:6",
    fps: ["c-alice", "c-bob", "c1", "c2", "c3", "c4"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
  {
    receipt: {"status": "synced", "added": 0, "modified": 1, "deleted": 1, "failedFiles": 0, "reason": null},
    pages: [
      "contacts/apple/alice-example person \"Alice Example\" apple_contact_id=c-alice company=Widget Co",
      "contacts/apple/bob-example person \"Bob Example\" apple_contact_id=c-bob",
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3",
    ],
    facts: [
      "people/alice-example Company: Widget Co",
      "people/alice-example Contacts group: Harbor Club",
    ],
    links: [
      "contacts:contacts/apple/alice-example apple-contacts",
      "default:people/alice-example apple-contacts",
    ],
    reviews: [
      "c-bob contacts/apple/bob-example default:people/bob-example,default:people/robert-example",
    ],
    holders: {"default\tpeople/alice-example": "c-alice"},
    pendingDeletes: {"ids": [], "held": null},
    enrich: null,
    cursor: "seq:8",
    fps: ["c-alice", "c-bob", "c1", "c2", "c3"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
  {
    receipt: {"status": "up_to_date", "added": 0, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null},
    pages: [
      "contacts/apple/alice-example person \"Alice Example\" apple_contact_id=c-alice company=Widget Co",
      "contacts/apple/bob-example person \"Bob Example\" apple_contact_id=c-bob",
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3",
    ],
    facts: [
      "people/alice-example Company: Widget Co",
      "people/alice-example Contacts group: Harbor Club",
    ],
    links: [
      "contacts:contacts/apple/alice-example apple-contacts",
      "default:people/alice-example apple-contacts",
    ],
    reviews: [
      "c-bob contacts/apple/bob-example default:people/bob-example,default:people/robert-example",
    ],
    holders: {"default\tpeople/alice-example": "c-alice"},
    pendingDeletes: {"ids": [], "held": null},
    enrich: null,
    cursor: "seq:8",
    fps: ["c-alice", "c-bob", "c1", "c2", "c3"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
  {
    receipt: {"status": "up_to_date", "added": 0, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null},
    pages: [
      "contacts/apple/alice-example person \"Alice Example\" apple_contact_id=c-alice company=Widget Co",
      "contacts/apple/bob-example person \"Bob Example\" apple_contact_id=c-bob",
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3",
    ],
    facts: [
      "people/alice-example Company: Widget Co",
      "people/alice-example Contacts group: Harbor Club",
    ],
    links: [
      "contacts:contacts/apple/alice-example apple-contacts",
      "default:people/alice-example apple-contacts",
    ],
    reviews: [
      "c-bob contacts/apple/bob-example default:people/bob-example,default:people/robert-example",
    ],
    holders: {"default\tpeople/alice-example": "c-alice"},
    pendingDeletes: {"ids": [], "held": null},
    enrich: {"mode": "dry_run", "sent": false, "note": null, "changes": ["fill c-alice job_title Engineer default:people/alice-example proposed"]},
    cursor: "seq:8",
    fps: ["c-alice", "c-bob", "c1", "c2", "c3"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
];

/** The three syncs of the floor case, as PGLite answers them. */
const EXPECTED_FLOOR: unknown[] = [
  {
    receipt: {"status": "synced", "added": 5, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null},
    pages: [
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3",
      "contacts/apple/contact4-example person \"Contact4 Example\" apple_contact_id=c4",
      "contacts/apple/contact5-example person \"Contact5 Example\" apple_contact_id=c5",
    ],
    facts: [],
    links: [],
    reviews: [],
    holders: {},
    pendingDeletes: {"ids": [], "held": null},
    enrich: null,
    cursor: "seq:5",
    fps: ["c1", "c2", "c3", "c4", "c5"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
  {
    receipt: {"error": "apple_contacts_delete_floor"},
    pages: [
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3",
      "contacts/apple/contact4-example person \"Contact4 Example\" apple_contact_id=c4",
      "contacts/apple/contact5-example person \"Contact5 Example\" apple_contact_id=c5",
    ],
    facts: [],
    links: [],
    reviews: [],
    holders: {},
    pendingDeletes: {"ids": ["c1", "c2", "c3"], "held": "apple_contacts_delete_floor 3/5"},
    enrich: null,
    cursor: "seq:8",
    fps: ["c1", "c2", "c3", "c4", "c5"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
  {
    receipt: {"status": "synced", "added": 0, "modified": 3, "deleted": 0, "failedFiles": 0, "reason": null},
    pages: [
      "contacts/apple/contact1-example person \"Contact1 Example\" apple_contact_id=c1 company=Acme Example",
      "contacts/apple/contact2-example person \"Contact2 Example\" apple_contact_id=c2 company=Acme Example",
      "contacts/apple/contact3-example person \"Contact3 Example\" apple_contact_id=c3 company=Acme Example",
      "contacts/apple/contact4-example person \"Contact4 Example\" apple_contact_id=c4",
      "contacts/apple/contact5-example person \"Contact5 Example\" apple_contact_id=c5",
    ],
    facts: [],
    links: [],
    reviews: [],
    holders: {},
    pendingDeletes: {"ids": [], "held": null},
    enrich: null,
    cursor: "seq:11",
    fps: ["c1", "c2", "c3", "c4", "c5"],
    deferred: [],
    pending: 0,
    jobs: [],
  },
];
