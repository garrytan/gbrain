import type { BrainEngine } from '../engine.ts';

/**
 * The managed connector sync's statements (row 74): the reads and writes a GitHub connector sync sends while it starts and
 * loads (connector-sync.ts `beginConnectorSync` / `load`, connector-state.ts, git-door.ts `sourceCanonicalGit`). They join
 * `SYNC_STATEMENTS` (managed-sync-store.ts), so callers send them with `syncRows` and the Rust member `runSyncStatement`
 * answers them by name (rust/crates/gbrain-store/src/persistence/managed_connector_store.rs).
 *
 * Each text is the text its caller sent before it moved here, byte for byte: PGLite and Postgres run it unchanged, and the
 * connector's per-call memo (connector-sync.ts `CALL_STABLE_READS`, #9990) is built from these texts.
 */

/** The connector's own lease check: the cycle lock is still this run's (token and acquire epoch) and has not expired. */
const CONNECTOR_LEASE_SQL = `SELECT id FROM gbrain_cycle_locks
      WHERE id=$1 AND acquisition_token=$2::uuid AND extract(epoch from acquired_at)::text=$3
        AND ttl_expires_at>now() FOR SHARE`;

export const CONNECTOR_SYNC_STATEMENTS = {
  // The connector state row (connector-state.ts readManagedConnectorState): the `checkpoint_keys` text under its own name, so
  // connector-state.ts (in the schema-migration import closure, v181) sends it without importing the whole statement table.
  connector_state_row: { kind: 'read', sql: 'SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2' },
  // The connector source row (connector-sync.ts beginConnectorSync and validate).
  connector_source_row: { kind: 'read', sql: 'SELECT incarnation,archived,local_path,config FROM sources WHERE id=$1' },
  // The connector lease (connector-sync.ts assertLease).
  connector_lease: { kind: 'read', sql: CONNECTOR_LEASE_SQL },
  // Whether the source has any page purge tombstone (connector-sync.ts load).
  source_has_page_purges: { kind: 'read', sql: 'SELECT 1 FROM page_purges WHERE source_id=$1 LIMIT 1' },
  // The managed-connector checkpoint rows of the run's keys, with their update time in epoch seconds (connector-sync.ts load).
  connector_checkpoints: { kind: 'read', sql: `SELECT fingerprint,completed_keys,extract(epoch from updated_at)::float8 AS at
      FROM op_checkpoints WHERE op='managed-connector' AND fingerprint=ANY($1::text[])` },
  // The retry approvals this writer recorded for the run's keys (connector-sync.ts load).
  connector_retry_pointers: { kind: 'read', sql: `SELECT completed_keys FROM op_checkpoints
      WHERE op='managed-connector-retry' AND completed_keys->0->>'checkpointKey'=ANY($1::text[])
      AND completed_keys->0->>'principalId'=$2 AND completed_keys->0->>'principalKind'=$3` },
  // A pending ledger entry's request, by request id within the source incarnation (connector-sync.ts resolvePendingSet).
  request_by_request_source: { kind: 'read', sql: 'SELECT * FROM persistence_requests WHERE request_id=$1::uuid AND source_id=$2 AND source_incarnation=$3::uuid' },
  // The connector state upsert, written only while the run's lease is held when one is given (connector-state.ts).
  connector_state_put: { kind: 'write', sql: `WITH lease AS (SELECT id FROM gbrain_cycle_locks
      WHERE id=$4 AND acquisition_token=$5::uuid AND extract(epoch from acquired_at)::text=$6 AND ttl_expires_at>now() FOR SHARE)
    INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
    SELECT $1,$2,$3::text::jsonb WHERE $4::text IS NULL OR EXISTS (SELECT 1 FROM lease)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now() RETURNING op` },
  // Slice 2: the sweep and its admissions (connector-sync.ts).
  // The oldest request that must drain before a retry approval: open or retained work of the source or its worktree, or a
  // request whose effect on them still holds a recovery record (retryBlocker).
  connector_retry_blocker: { kind: 'read', sql: `SELECT r.* FROM persistence_requests r
      WHERE ((r.source_id=$1 OR r.worktree_id=$2::uuid) AND (r.state IN ('queued','deferred','running','recovering') OR r.recovery IS NOT NULL))
        OR EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.recovery IS NOT NULL
          AND (e.source_id=$1 OR e.worktree_id=$2::uuid)) ORDER BY r.sequence LIMIT 1` },
  // The oldest publication on the worktree that still holds a recovery record, other than the run's own running rows
  // (retainedPublication).
  retained_publication: { kind: 'read', sql: `SELECT * FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL
      AND NOT (id=ANY($2::uuid[]) AND state='running') ORDER BY sequence LIMIT 1` },
  // The run's outstanding receipts, by row id (refreshPending).
  requests_by_ids: { kind: 'read', sql: 'SELECT * FROM persistence_requests WHERE id=ANY($1::uuid[])' },
  // Whether a withdrawal mirror on the worktree may still rewrite the page's file (awaitPageMirror, #5984).
  withdrawal_mirror_pending: { kind: 'read', sql: `SELECT 1 FROM persistence_effects WHERE worktree_id=$1::uuid AND kind='withdrawal-mirror'
      AND state IN ('queued','running') AND (NOT (data ? 'targets') OR data->'targets' @> jsonb_build_array(jsonb_build_object('slug',$2::text))) LIMIT 1` },
  // The held items whose receipts ended without committing and hold no recovery record (releasableHeldEntries).
  releasable_held_requests: { kind: 'read', sql: `SELECT request_id::text AS request_id FROM persistence_requests
      WHERE request_id=ANY($1::uuid[]) AND source_id=$2 AND state IN ('failed','conflict','cancelled') AND recovery IS NULL` },
  // Slice 3: the connector publication's checks and checkpoint save (connector-sync.ts prepareConnectorMutation).
  // The managed-connector cursor, held for the checkpoint save.
  connector_checkpoint_locked: { kind: 'read', sql: "SELECT completed_keys FROM op_checkpoints WHERE op='managed-connector' AND fingerprint=$1 FOR UPDATE" },
  // The page receipts a checkpoint save depends on that committed in the source incarnation.
  committed_receipts: { kind: 'read', sql: "SELECT id FROM persistence_requests WHERE id=ANY($1::uuid[]) AND source_id=$2 AND source_incarnation=$3::uuid AND state='committed'" },
  // Slice 4: the connector item holds (src/core/connectors/item-holds-store.ts).
  // The host that owns the source's worktree (evaluateHoldCarry).
  source_owner_host: { kind: 'read', sql: `SELECT w.owner_host_id::text AS owner FROM persistence_source_bindings b
    JOIN persistence_worktrees w ON w.id=b.worktree_id WHERE b.source_id=$1 LIMIT 1` },
  // Adds keys to the source's hold retry request (requestHoldRetry).
  hold_retry_request: { kind: 'write', sql: `INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
      VALUES($1,$2,jsonb_build_array(jsonb_build_object('version',1,'source_id',$3::text,'keys',$4::text::jsonb,'requested_at',now())))
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=jsonb_build_array(jsonb_build_object('version',1,'source_id',$3::text,
      'keys',(SELECT COALESCE(jsonb_agg(DISTINCT k),'[]'::jsonb) FROM (
        SELECT jsonb_array_elements_text(COALESCE(op_checkpoints.completed_keys->0->'keys','[]'::jsonb)) AS k
        UNION SELECT jsonb_array_elements_text($4::text::jsonb)) keys),
      'requested_at',now())),updated_at=now()` },
  // Removes the keys a run attempted from the retry request, then drops a request with no keys left (clearHoldRetryKeys).
  hold_retry_clear: { kind: 'write', sql: `UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys,'{0,keys}',
      (SELECT COALESCE(jsonb_agg(k),'[]'::jsonb) FROM jsonb_array_elements_text(completed_keys->0->'keys') k WHERE NOT (k = ANY($3::text[])))),
      updated_at=now() WHERE op=$1 AND fingerprint=$2` },
  hold_retry_drop_empty: { kind: 'write', sql: `DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 AND jsonb_array_length(completed_keys->0->'keys')=0` },
  // A held item's failed receipt with no recovery record (writeHeldRetryPointer).
  held_failed_receipt: { kind: 'read', sql: `SELECT request_id::text AS request_id,source_id,principal_id,principal_kind,intent
      FROM persistence_requests WHERE request_id=$1::uuid AND source_id=$2 AND state IN ('failed','conflict') AND recovery IS NULL` },
  // Slice 5: the connector retry approval (connector-sync.ts). The bound worktree row is held shared while the failed
  // write is re-approved; worktree_lock is the exclusive form.
  worktree_shared: { kind: 'read', sql: 'SELECT id FROM persistence_worktrees WHERE id=$1::uuid FOR SHARE' },
  // Whether the source is strict (canonical: git); the shared form holds the row inside a publication (git-door.ts).
  source_canonical_git: { kind: 'read', sql: `SELECT COALESCE(config->>'canonical','')='git' AS strict FROM sources WHERE id=$1` },
  source_canonical_git_shared: { kind: 'read', sql: `SELECT COALESCE(config->>'canonical','')='git' AS strict FROM sources WHERE id=$1 FOR SHARE` },
  // Row 74a, the API connector kinds (slack, imessage, apple-contacts): the source row with its incarnation as text, read
  // before the managed or unmanaged branch (slack-source.ts, imessage-source.ts, apple-contacts-source.ts).
  connector_source_text_row: { kind: 'read', sql: 'SELECT incarnation::text AS incarnation,local_path,config FROM sources WHERE id=$1' },
  // Whether a live page holds the slug in the source (slack-source.ts and imessage-source.ts rebuildDay, before deleting a held day found empty).
  live_page_count: { kind: 'read', sql: 'SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL' },
  // The days of a Slack channel with a live page that is not private yet (slack-source.ts makeChannelPrivate, T23).
  slack_public_channel_days: { kind: 'read', sql: `SELECT DISTINCT frontmatter->>'date' AS day FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'slack_channel_id'=$2
        AND COALESCE(frontmatter->>'visibility','') <> 'private' AND frontmatter->>'date' IS NOT NULL ORDER BY 1` },
  // The members a source is bound to (identity/speaker-owner.ts connectorSpeakerOwnerStamp, every connector page stamp).
  source_bound_members: { kind: 'read', sql: 'SELECT member_id FROM access_member_sources WHERE source_id = $1 ORDER BY member_id' },
  // Row 74a, the Google kind.
  // The source's live email pages with their frontmatter (google-source.ts reconcileGmailDeletes, a full run).
  google_email_pages: { kind: 'read', sql: `SELECT slug, source_path, frontmatter FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'emails/%'` },
  // The email pages active since a date whose thread has no open reply-owed loop (loop-catchup.ts seedGraceBackfill, once per source).
  google_grace_backfill_pages: { kind: 'read', sql: `SELECT p.slug, p.frontmatter->>'thread_id' AS thread_id FROM pages p
      WHERE p.source_id=$1 AND p.type='email' AND p.deleted_at IS NULL
        AND p.frontmatter->>'thread_id' IS NOT NULL AND p.frontmatter->>'date' >= $2
        AND NOT EXISTS (SELECT 1 FROM open_loops l WHERE l.source_id=p.source_id AND l.thread_id=p.frontmatter->>'thread_id'
          AND l.status='open' AND l.loop_type IN ('unanswered_inbound','unanswered_outbound'))` },
  // The newest open unanswered_inbound loop of each counterparty with that counterparty's open loop count (loop-catchup.ts seedLoopRechecks, once per source).
  google_sender_backfill_threads: { kind: 'read', sql: `SELECT DISTINCT ON (counterparty_email COLLATE "C") thread_id, page_slug, n, last_activity_at FROM (
         SELECT counterparty_email, thread_id, page_slug, last_activity_at,
                count(*) OVER (PARTITION BY counterparty_email) AS n
           FROM open_loops
          WHERE source_id = $1 AND status = 'open' AND loop_type = 'unanswered_inbound'
            AND counterparty_email IS NOT NULL AND thread_id IS NOT NULL) l
        ORDER BY counterparty_email COLLATE "C", last_activity_at DESC` },
  // A live page's path for a Google contact id (people-calendar-sweep.ts contactPageRelPathByContactId).
  google_contact_page_path: { kind: 'read', sql: `SELECT source_path FROM pages
       WHERE source_id = $1 AND deleted_at IS NULL
         AND frontmatter->>'google_contact_id' = $2
       LIMIT 1` },
  // A live calendar page's path for an event id (people-calendar-sweep.ts calendarPageRelPathByEventId).
  google_event_page_path: { kind: 'read', sql: `SELECT source_path FROM pages
       WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'calendar/%'
         AND frontmatter->>'event_id' = $2
       LIMIT 1` },
  // The source's live calendar pages with their event id and start (people-calendar-sweep.ts reconcileCalendarWindow, a full run).
  google_calendar_pages: { kind: 'read', sql: `SELECT source_path, frontmatter->>'event_id' AS event_id, frontmatter->>'start' AS start_iso FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'calendar/%' AND frontmatter->>'event_id' IS NOT NULL` },
  // Row 74a, the Apple Contacts kind (src/core/apple-contacts/). Its review, person-fact holder, pending-delete and enrich
  // records are op checkpoints read and written by `checkpoint_keys`, `slice_put` and `checkpoint_delete`; the connector
  // kinds the two source filters exclude are bound as `$2` (CONNECTOR_SOURCE_KINDS), never spliced into the text.
  // The live contact page of a contact id: its path (apple-contacts-source.ts existingPath) and its slug and frontmatter
  // (the reviews and deferred facts a run did not reach).
  apple_contacts_contact_path: { kind: 'read', sql: `SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'apple_contact_id'=$2 LIMIT 1` },
  apple_contacts_contact_page: { kind: 'read', sql: `SELECT slug, frontmatter FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'apple_contact_id'=$2 LIMIT 1` },
  // The contact ids of the source's live contact pages (apple-contacts-source.ts ownedContacts, the snapshot's delete pass).
  apple_contacts_owned_ids: { kind: 'read', sql: `SELECT frontmatter->>'apple_contact_id' AS id FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter ? 'apple_contact_id'` },
  // The sources a contact may match a person page in: active, not this one, not a connector (identity-match.ts exactPersonMatches).
  apple_contacts_identity_sources: { kind: 'read', sql: `SELECT id FROM sources WHERE archived IS NOT TRUE AND id <> $1 AND COALESCE(config->>'kind','') <> ALL($2::text[]) ORDER BY id COLLATE "C"` },
  // The fingerprints of the claims, in claim order (person-facts.ts syncPersonFacts).
  apple_contacts_claim_fingerprints: { kind: 'read', sql: 'SELECT gbrain_fact_fingerprint(c) AS fp FROM unnest($1::text[]) WITH ORDINALITY AS t(c, n) ORDER BY n' },
  // The active facts on a person page, or unattached with a claim's fingerprint (person-facts.ts syncPersonFacts).
  apple_contacts_person_facts: { kind: 'read', sql: 'SELECT id,fact,source,gbrain_fact_fingerprint(fact) AS fp FROM facts WHERE source_id=$1 AND (source_markdown_slug=$2 OR entity_slug=$2 OR (entity_slug IS NULL AND gbrain_fact_fingerprint(fact) = ANY($3::text[]))) AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()) ORDER BY id' },
  // The enrich pass (enrich.ts proposeEnrichment): the source's contact cards, the person pages linked to them outside
  // the connectors, a person page's active facts from other writers, and the Google contact pages.
  apple_contacts_cards: { kind: 'read', sql: `SELECT id, slug, frontmatter FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter ? 'apple_contact_id' ORDER BY slug COLLATE "C"` },
  apple_contacts_card_people: { kind: 'read', sql: `SELECT * FROM (SELECT DISTINCT ec.page_id AS card_page, p.source_id, p.slug, p.frontmatter
       FROM entity_identities ec
       JOIN entity_identities ep ON ep.entity_id = ec.entity_id AND ep.page_id <> ec.page_id
       JOIN pages p ON p.id = ep.page_id AND p.deleted_at IS NULL AND p.type = 'person'
       JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE AND COALESCE(s.config->>'kind','') <> ALL($2::text[])
      WHERE ec.source_id = $1) q
      ORDER BY q.card_page, q.source_id COLLATE "C", q.slug COLLATE "C"` },
  apple_contacts_person_page_facts: { kind: 'read', sql: `SELECT fact, trust_tier, write_origin FROM facts WHERE source_id=$1 AND entity_slug=$2 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()) AND source NOT LIKE 'apple-contacts:%' AND source <> $3 ORDER BY id` },
  apple_contacts_google_contacts: { kind: 'read', sql: `SELECT p.source_id, p.slug, p.title, p.frontmatter FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE s.config->>'kind' = 'google' AND s.archived IS NOT TRUE AND p.deleted_at IS NULL AND p.frontmatter ? 'google_contact_id' ORDER BY p.source_id COLLATE "C", p.slug COLLATE "C"` },
  // A live page's type and frontmatter (sweep-shared.ts importRendered, before a Google page is rendered over it).
  live_page_labels: { kind: 'read', sql: 'SELECT type, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL' },
  // The live pages at a source path (sweep-shared.ts deletePageByRelPath).
  live_page_slugs_by_path: { kind: 'read', sql: `SELECT slug FROM pages WHERE source_id = $1 AND source_path = $2 AND deleted_at IS NULL` },
  // The staleness pass over extracted commitment loops (loops-store.ts markStaleLoops, after the Google sweep's holds complete).
  stale_extracted_loops: { kind: 'write', sql: `UPDATE open_loops
       SET status = 'stale', closed_at = now(), closed_by = 'staleness', updated_at = now()
     WHERE source_id = $1 AND status = 'open' AND detector = 'llm_extract'
       AND (
         -- Overdue alone isn't stale: an actively-discussed commitment
         -- (fresh last_activity_at) must not ping-pong stale->open->stale
         -- against the upsert's reopen on every sweep.
         (due_at IS NOT NULL AND due_at < now() - interval '14 days'
            AND last_activity_at < now() - interval '14 days')
         OR last_activity_at < now() - interval '90 days'
       )
     RETURNING id` },
} as const;

export type ConnectorStatementName = keyof typeof CONNECTOR_SYNC_STATEMENTS;
export type ConnectorExec = Pick<BrainEngine, 'executeRaw'> & Partial<Pick<BrainEngine, 'kind' | 'runSyncStatement'>>;

/**
 * `syncRows` (managed-sync-store.ts) for a connector statement, kept here so a module in the schema-migration import closure
 * (connector-state.ts) reaches it without the whole statement table: a Rust brain answers it by name, every other engine and
 * every `executeRaw`-only view runs its text.
 */
export function connectorRows<R = Record<string, unknown>>(exec: ConnectorExec, name: ConnectorStatementName, params: readonly unknown[]): Promise<R[]> {
  return exec.kind === 'rust' && typeof exec.runSyncStatement === 'function'
    ? exec.runSyncStatement<R>(name, params) : exec.executeRaw<R>(CONNECTOR_SYNC_STATEMENTS[name].sql, [...params]);
}
