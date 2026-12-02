import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine, FactAttribution } from '../src/core/engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import { runConversationRelink } from '../src/core/facts/conversation-relink.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import * as maintenance from '../src/core/persistence/prepared-maintenance.ts';
import * as derived from '../src/core/persistence/derived-facts.ts';
import { publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { OWNER_ENTITY_RECORD_OP, readRecordedOwnerEntity, readRecordedOwnerEntities, listRecordedOwnerEntities, recordOwnerEntityChoice } from '../src/core/identity/owner-entity-record.ts';
import { outcomeSession, regularPageVersionToken } from '../src/core/facts/conversation-window-extract.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { inheritRelinkedEntities } from '../src/core/facts/conversation-relink-carry.ts';
import { ownerIdentity } from '../src/core/identity/owner.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const sourceId = 'default';
const old = 'memory/owner';
const member = 'alice-example';
const target = 'memory/members/alice-example';
const source = 'cli:extract-conversation-facts';
const unknown = 'speaker unknown';
const opts = { sourceId };

for (const backend of testBackends()) describe(`[${backend}] preview and apply owner fact repairs`, () => {
  let db: BrainEngine;
  let close: () => Promise<void>;
  let page: string;
  let n = 0;
  const config = { engine: backend, embedding_disabled: true };
  const home = () => db.executeRaw<{ entity_slug: string | null; context: string }>(
    'SELECT entity_slug, context FROM facts WHERE source_id=$1 AND source=$2 AND expired_at IS NULL ORDER BY id', [sourceId, source]);
  const record = async () => (await db.executeRaw<{ saved: unknown }>(
    "SELECT completed_keys AS saved FROM op_checkpoints WHERE op='owner-identity-entity' AND fingerprint=$1", [sourceId]))[0]?.saved;
  const fact = async (claim: string, attribution: FactAttribution | null, context = unknown, entity: string | null = null, via = source) =>
    Number((await db.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, entity_slug, fact, source, context, row_num, source_markdown_slug, attributed_to, visibility, valid_from)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'private','2026-01-02T10:00:00Z') RETURNING id`,
    [sourceId, entity, claim, via, context, ++n, page, attribution]))[0]!.id);
  const seedOutcome = async (slug = page) => {
    const p = (await db.getPage(slug, { sourceId }))!;
    await db.executeRaw(
      'INSERT INTO facts(source_id, source_markdown_slug, fact, source, source_session) VALUES($1,$2,$3,$4,$5)',
      [sourceId, slug, 'EXTRACTION_COMPLETE', TERMINAL_AUDIT_SOURCE, outcomeSession(TERMINAL_AUDIT_SOURCE, slug, regularPageVersionToken(p))],
    );
  };
  const session = async (ownerMember: string | null = null, multi = false, withOutcome = true, sessionId = 'example-1') => {
    const part = renderSessionParts({ session: {
      meta: { harness: 'claude-code', sessionId, ownerBasis: 'session_user' },
      messages: [{ role: 'user', text: 'I grow apples at home.', timestamp: '2026-01-02T10:00:00.000Z' },
        { role: 'assistant', text: 'Noted.', timestamp: '2026-01-02T10:01:00.000Z' },
        ...(multi ? [{ role: 'assistant' as const, text: 'Later in the day.', timestamp: '2026-01-02T15:00:00.000Z' },
          { role: 'assistant' as const, text: 'Another message.', timestamp: '2026-01-02T15:01:00.000Z' }] : [])] },
      redactionCount: 0, imperativesFlagged: 0 }, { sourcePath: '', owner: { member: ownerMember } }).parts[0]!;
    page = part.slug;
    await importFromContent(db, page, part.content, { noEmbed: true, sourceId, ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
    if (withOutcome) await seedOutcome(page);
    return part.content;
  };
  beforeAll(async () => { ({ engine: db, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined)); }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  beforeEach(async () => {
    for (const sql of ['DELETE FROM facts', 'DELETE FROM fact_withdrawals', 'DELETE FROM fact_purges', 'DELETE FROM op_checkpoints', 'DELETE FROM pages',
      "DELETE FROM config WHERE key='access.owner_member'", 'DELETE FROM access_members']) await db.executeRaw(sql);
    n = 0;
  });

  test('the ordinary mention relink never claims a speaker-unknown row', async () => {
    await session();
    await db.putPage('people/bob-example', { title: 'Bob Example', type: 'person', compiled_truth: 'notes', timeline: '', frontmatter: {} });
    await fact('Bob Example grows apples.', 'user');
    expect((await runConversationRelink(db, config, { ...opts, slugs: [page] })).pages).toEqual([]);
    expect(await home()).toEqual([{ entity_slug: null, context: unknown }]);
  });

  test('publication records the source-local owner only when an active fact lands there', async () => {
    await session();
    const publish = (entity_slug: string, fact: string, expired_at?: Date) => db.transaction(tx =>
      publishConversationFacts(tx, sourceId, page, [{ entity_slug, fact, source, expired_at }], { scope: 'full' }));
    await publish('people/bob-example', 'Bob grows pears.');
    await publish(old, 'I used to grow pears.', new Date('2025-01-01'));
    expect(await listRecordedOwnerEntities(db)).toEqual([]);
    await publish(old, 'I grow apples.');
    const choice = await readRecordedOwnerEntity(db, sourceId);
    expect(choice).toMatchObject({ source_id: sourceId, member: null, entity_slug: old, basis: 'reserved_page' });
    const [cpBefore] = await db.executeRaw<{ updated_at: unknown }>("SELECT updated_at FROM op_checkpoints WHERE op='owner-identity-entity' AND fingerprint=$1", [sourceId]);
    await publish(old, 'I grow plums.');
    const [cpAfter] = await db.executeRaw<{ updated_at: unknown }>("SELECT updated_at FROM op_checkpoints WHERE op='owner-identity-entity' AND fingerprint=$1", [sourceId]);
    expect(cpAfter).toEqual(cpBefore);
    expect(await listRecordedOwnerEntities(db)).toEqual([choice!]);
  });

  test('a newer extraction cannot lose the prior owner location while it still holds active claims', async () => {
    await addMember(db, member, { email: 'alice@example.com' }); await setOwner(db, member);
    await session(member);
    const previous = 'people/alice-example';
    const card = { title: 'Alice Example', type: 'person', compiled_truth: 'notes', timeline: '' };
    const publish = (entity_slug: string, fact: string) => db.transaction(tx =>
      publishConversationFacts(tx, sourceId, page, [{ entity_slug, fact, source }], { scope: 'window' }));
    await db.putPage(previous, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });
    await publish(previous, 'I grow apples.');
    expect((await readRecordedOwnerEntity(db, sourceId))?.entity_slug).toBe(previous);
    await db.putPage(previous, { ...card, frontmatter: {} }, { sourceId });
    await publish(target, 'I grow pears.');
    expect((await home()).map(f => f.entity_slug)).toEqual([previous, target]);
    expect((await readRecordedOwnerEntity(db, sourceId))?.entity_slug).toBe(previous);
  });

  test('preview writes nothing; only proven rows link to the absent reserved page', async () => {
    const { runOwnerFactRelink } = await import('../src/core/facts/owner-relink.ts');
    await session(null, true);
    const span = (a: string, b: string) => `from ${page} segment 2026-01-02T${a}:00.000Z..2026-01-02T${b}:00.000Z — ${unknown}`;
    await fact('I grow apples.', 'user', span('10:00', '10:01'));
    await fact('The owner grows apples.', 'assistant');
    await fact('The owner has a garden.', 'other');
    await fact('I live near a lake.', null, span('15:00', '15:01'));
    await fact('I walk every morning.', 'user');
    await fact('I buy seeds.', 'other', unknown + ' — owner mention unverified');
    await fact('I grow pears.', 'assistant');
    await db.executeRaw("INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ($1,'private',$2,gbrain_fact_fingerprint($3))", [sourceId, old, 'I grow pears.']);
    const rows = await home();
    const before = await db.executeRaw('SELECT * FROM op_checkpoints');
    const preview = await runOwnerFactRelink(db, config, opts);
    expect(preview).toMatchObject({ dry_run: true, linked: 3, skipped: { inferred_owner_mention: 1, window_unprovable: 2, withdrawn_or_purged: 1 } });
    expect(await home()).toEqual(rows);
    expect(await db.executeRaw('SELECT * FROM op_checkpoints')).toEqual(before);
    expect(await db.getPage(old, { sourceId })).toBeNull();
    expect((await runOwnerFactRelink(db, config, { ...opts, apply: true })).linked).toBe(3);
    expect((await home()).map(r => r.entity_slug)).toEqual([old, old, old, null, null, null, null]);
    expect((await home())[0]!.context).toBe(span('10:00', '10:01').replace(unknown, 'owner relinked from speaker_owner'));
    expect(await record()).toBeDefined();
  });

  test('missing or stale outcomes and untrusted pages do not link; forced extraction cannot carry a lost owner proof', async () => {
    const { runOwnerFactRelink } = await import('../src/core/facts/owner-relink.ts');
    const content = await session(null, false, false);
    await fact('I grow apples at home.', 'user');
    // Missing extraction audit row (e.g. pre-rewrite orphan fact) must never link.
    expect((await runOwnerFactRelink(db, config, { ...opts, apply: true })).skipped.stale_outcome).toBe(1);
    const staleOutcome = await fact('EXTRACTION_COMPLETE', null, 'outcome', null, AUDIT_ROW_SOURCES[0]);
    expect((await runOwnerFactRelink(db, config, { ...opts, apply: true })).skipped.stale_outcome).toBe(1);
    await db.executeRaw('DELETE FROM facts WHERE id=$1', [staleOutcome]);
    await seedOutcome(page);
    expect((await runOwnerFactRelink(db, config, { ...opts, apply: true })).linked).toBe(1);
    await db.putPage(old, { title: 'Owner', type: 'person', compiled_truth: 'notes', timeline: '', frontmatter: {} });
    await operations.find(o => o.name === 'put_page')!.handler({ engine: db, config, remote: true, dryRun: false, sourceId,
      logger: { info() {}, warn() {}, error() {} } } as OperationContext, { slug: page, expected_revision: (await db.readPageSnapshot(page, { sourceId }))!.revision,
      content: content.replace('Noted.', 'Noted your changes.') });
    await fact('Another unproven claim.', 'other');
    expect((await runOwnerFactRelink(db, config, opts)).skipped.untrusted_speaker_owner).toBe(1);
    const result = await runExtractConversationFactsCore(db, { sourceId, slugs: [page], force: true, sleepMs: 0, overrideDisabled: true,
      extractor: async () => [{ fact: 'I grow apples at home.', entity_slug: null, kind: 'fact', source: 'test', confidence: 1, notability: 'high' }] });
    expect(result.pages_processed).toBe(1);
    expect(await db.executeRaw("SELECT entity_slug FROM facts WHERE fact='I grow apples at home.' AND expired_at IS NULL")).toEqual([{ entity_slug: null }]);
  });

  test('a historical row with only a mention of the owner stays unlinked', async () => {
    const { runOwnerFactRelink } = await import('../src/core/facts/owner-relink.ts');
    await addMember(db, member, { email: 'alice@example.com' }); await setOwner(db, member);
    await db.putPage('people/alice-example', { title: 'Alice Example', type: 'person', compiled_truth: 'notes', timeline: '', frontmatter: { email: 'alice@example.com' } });
    await session(member);
    await fact('Alice Example grows apples.', 'assistant');
    expect(await runOwnerFactRelink(db, config, { ...opts, apply: true })).toMatchObject({ linked: 0, reextract_slugs: [page], skipped: { inferred_owner_mention: 1 } });
    expect(await home()).toEqual([{ entity_slug: null, context: unknown }]);
  });

  test('move binds approval, skips the whole crossing chain and gives the occupied slot to the ontology observation', async () => {
    const { runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    await session();
    const free = await fact('I grow apples.', 'user', 'from page', old);
    const left = await fact('I grow pears.', 'user', 'from page', old);
    const middle = await fact('I grow plums.', 'user', 'from page', old);
    const outside = await fact('They grow grapes.', 'user', 'manual', old, 'manual');
    await db.executeRaw('UPDATE facts SET superseded_by=$2 WHERE id=$1', [left, middle]);
    await db.executeRaw('UPDATE facts SET superseded_by=$2 WHERE id=$1', [middle, outside]);
    await addMember(db, member); await setOwner(db, member);
    const slot = await fact('The orchard is in town.', null, 'ontology', target, 'ontology');
    await db.executeRaw("UPDATE facts SET dimension='location', value='town', value_hash='hash-a' WHERE id=ANY($1::bigint[])", [[free, slot]]);
    const first = await runOwnerMoveEntity(db, config, opts);
    expect(first).toMatchObject({ moved: 1, dry_run: true, excluded_fenced: 1, slot_collisions: 1, skipped: { supersession_crosses: 2 } });
    expect(await db.executeRaw('SELECT 1 FROM op_checkpoints')).toEqual([]);
    await expect(runOwnerMoveEntity(db, config, { ...opts, apply: true })).rejects.toMatchObject({ code: 'invalid_params', fix: { argv: expect.arrayContaining(['--move-entity']) } });
    await db.executeRaw("UPDATE facts SET context='from page — entity relinked from mention' WHERE id=$1", [free]);
    await expect(runOwnerMoveEntity(db, config, { ...opts, apply: true, expect: first.preview_hash })).rejects.toMatchObject({ code: 'preview_changed', fix: { argv: expect.arrayContaining(['--move-entity']) } });
    const preview = await runOwnerMoveEntity(db, config, opts);
    expect((await runOwnerMoveEntity(db, config, { ...opts, apply: true, expect: preview.preview_hash })).moved).toBe(1);
    expect((await home()).map(r => r.entity_slug)).toEqual([target, old, old]);
    expect((await home())[0]!.context).toBe('from page — previous subject linked from mention — owner entity moved');
    expect(await db.executeRaw('SELECT dimension FROM facts WHERE id=$1', [free])).toEqual([{ dimension: null }]);
    expect(await db.executeRaw('SELECT dimension FROM facts WHERE id=$1', [slot])).toEqual([{ dimension: 'location' }]);
    expect(await record()).toBeUndefined();
  });

  test('a changed claim keeps its old slot and never advances the owner record', async () => {
    const { runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    await session(null, false, false);
    await addMember(db, member); await setOwner(db, member);
    const id = await fact('I grow apples.', 'user', 'from page', old);
    const other = await fact('A distinct observation.', null, 'ontology', target, 'ontology');
    await db.executeRaw("UPDATE facts SET dimension='location', value='town', value_hash='hash-a' WHERE id=ANY($1::bigint[])", [[id, other]]);
    const preview = await runOwnerMoveEntity(db, config, opts);
    const write = derived.writeDerivedFacts;
    const drift = spyOn(derived, 'writeDerivedFacts').mockImplementation(async (engine, source, slug, fn) => {
      await engine.executeRaw("UPDATE facts SET fact='A different claim.' WHERE id=$1", [id]);
      return write(engine, source, slug, fn);
    });
    try {
      expect(await runOwnerMoveEntity(db, config, { ...opts, apply: true, expect: preview.preview_hash })).toMatchObject({ moved: 0, changed: 1 });
    } finally { drift.mockRestore(); }
    expect(await db.executeRaw('SELECT entity_slug, dimension FROM facts ORDER BY id')).toEqual([
      { entity_slug: old, dimension: 'location' }, { entity_slug: target, dimension: 'location' }]);
    expect(await record()).toBeUndefined();
  });

  test('moving a single alternate home keeps the only pointer to facts on the former owner page', async () => {
    const { runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    await addMember(db, member, { email: 'alice@example.com' }); await setOwner(db, member);
    const former = 'directory/alice-example';
    const person = { title: 'Alice Example', type: 'person' as const, compiled_truth: 'notes', timeline: '', frontmatter: { email: 'alice@example.com' } };
    await db.putPage(former, person);
    await session(member);
    await db.transaction(tx => publishConversationFacts(tx, sourceId, page, [{ fact: 'I grow apples.', source, entity_slug: former }], { scope: 'full' }));
    const before = await readRecordedOwnerEntity(db, sourceId);
    expect(before?.entity_slug).toBe(former);
    await db.putPage(former, { ...person, frontmatter: {} });
    await fact('I grow pears.', 'user', 'from page', old);
    const narrow = { ...opts, from: old };
    const preview = await runOwnerMoveEntity(db, config, narrow);
    expect((await runOwnerMoveEntity(db, config, { ...narrow, apply: true, expect: preview.preview_hash })).moved).toBe(1);
    expect(await readRecordedOwnerEntity(db, sourceId)).toEqual(before);
    const finish = await runOwnerMoveEntity(db, config, opts);
    expect(finish.from_entities).toContain(former);
    expect((await runOwnerMoveEntity(db, config, { ...opts, apply: true, expect: finish.preview_hash })).moved).toBe(1);
    expect((await readRecordedOwnerEntity(db, sourceId))?.entity_slug).toBe(target);
  });

  test('purgeStaleCheckpoints keeps live owner-identity-entity records and purges archived or stale incarnations', async () => {
    const id = await ownerIdentity(db);
    await recordOwnerEntityChoice(db, sourceId, id, old);
    await db.executeRaw("INSERT INTO sources(id,name,archived) VALUES('old-src','old-src',true)");
    await db.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES
      ($1,'old-src',jsonb_build_array(jsonb_build_object('source_id','old-src','source_incarnation','00000000-0000-0000-0000-000000000001','member',null,'entity_slug',$2::text,'basis','reserved_page','recorded_at',now())),now()-interval '30 days'),
      ($1,'stale-inc',jsonb_build_array(jsonb_build_object('source_id','stale-inc','source_incarnation','00000000-0000-0000-0000-000000000002','member',null,'entity_slug',$2::text,'basis','reserved_page','recorded_at',now())),now()-interval '30 days')`,
      [OWNER_ENTITY_RECORD_OP, old]);
    await db.executeRaw("INSERT INTO sources(id,name) VALUES('stale-inc','stale-inc')");
    await db.executeRaw("UPDATE op_checkpoints SET updated_at = now() - interval '30 days' WHERE op=$1", [OWNER_ENTITY_RECORD_OP]);
    const purged = await purgeStaleCheckpoints(db, 7);
    expect(purged).toBe(2);
    expect((await readRecordedOwnerEntity(db, sourceId))?.entity_slug).toBe(old);
    expect(await db.executeRaw('SELECT fingerprint FROM op_checkpoints WHERE op=$1 ORDER BY fingerprint', [OWNER_ENTITY_RECORD_OP])).toEqual([{ fingerprint: sourceId }]);
  });

  test('inheritRelinkedEntities never carries owner relink or owner entity move notes across re-extraction', async () => {
    const slug = 'conversations/carry-check';
    await db.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.' }, opts);
    await db.executeRaw(`INSERT INTO facts(source_id,source_markdown_slug,entity_slug,fact,context,source,expired_at,row_num) VALUES
      ($1,$2,'people/alice-example','Claim relinked','entity relinked from mention; owner relinked from speaker_owner',$3,now(),1),
      ($1,$2,'people/alice-example','Claim moved','entity relinked from mention; owner entity moved',$3,now(),2),
      ($1,$2,'people/alice-example','Claim regular','entity relinked from mention',$3,now(),3)`,
      [sourceId, slug, source]);
    const rows: Array<{ fact: string; entity_slug: string | null; context: string | null }> = [
      { fact: 'Claim relinked', entity_slug: null, context: null },
      { fact: 'Claim moved', entity_slug: null, context: null },
      { fact: 'Claim regular', entity_slug: null, context: null },
    ];
    const carried = await inheritRelinkedEntities(db, sourceId, slug, rows);
    expect(carried[0]?.entity_slug).toBeNull();
    expect(carried[1]?.entity_slug).toBeNull();
    expect(carried[2]?.entity_slug).toBe('people/alice-example');
  });

  test('owner_degraded carries fix.argv and write_pending renders exit code 10 with write-request fix', async () => {
    const { runOwnerFactRelink, runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    await db.executeRaw("INSERT INTO sources(id,name,config) VALUES('mail-deg','mail-deg',jsonb_build_object('kind','google','g_account','alice@example.com'))");
    await db.setConfig('schema_pack', 'unavailable-fixture');
    try {
      await expect(runOwnerFactRelink(db, config, opts)).rejects.toMatchObject({
        code: 'owner_degraded',
        fix: { argv: ['gbrain', 'identity', '--json'] },
      });
      await expect(runOwnerMoveEntity(db, config, opts)).rejects.toMatchObject({
        code: 'owner_degraded',
        fix: { argv: ['gbrain', 'identity', '--json'] },
      });
    } finally {
      await db.executeRaw("DELETE FROM config WHERE key = 'schema_pack'");
      await db.executeRaw("DELETE FROM sources WHERE id = 'mail-deg'");
    }
    const reqId = '11111111-1111-4111-a111-111111111111';
    const pendingErr = Object.assign(new OperationError('write_pending', 'The write is still pending.', `Check status with gbrain write-request -- ${reqId}.`), {
      requestId: reqId,
      fix: { argv: ['gbrain', 'write-request', '--', reqId], consent: [] as const, actor: 'agent' as const, why: 'Read the pending receipt.', requires_exclusive: false },
    });
    const rendered = renderCliError(pendingErr, { json: true, command: 'facts', tty: false });
    expect(rendered.exitCode).toBe(10);
    const body = JSON.parse(rendered.stdout!);
    expect(body.code).toBe('write_pending');
    expect(body.fix.argv).toEqual(['gbrain', 'write-request', '--', reqId]);
  });

  test('managed repo-less relink and move use receipts and advance the owner record only after the last batch', async () => {
    const { runOwnerMoveEntity, runOwnerFactRelink, OWNER_MOVE_INTENT, OWNER_RELINK_INTENT } = await import('../src/core/facts/owner-relink.ts');
    await addMember(db, member); await setOwner(db, member);
    await db.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'notes', timeline: '', frontmatter: { email: 'alice@example.com' } });
    await session(member);
    // Stamp agent_written trust on the unlinked fact so managed relink + move prove trust_tier & write_origin are preserved.
    await db.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'derive:conversation_facts' } }, () =>
      tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, context, row_num, source_markdown_slug, attributed_to, visibility, valid_from)
        VALUES ($1,NULL,'I grow apples.',$2,$3,$4,$5,'user','private','2026-01-02T10:00:00Z')`,
      [sourceId, source, unknown, ++n, page])));
    const homeDir = await mkdtemp(join(tmpdir(), 'gbrain-owner-'));
    try {
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        await db.setConfig('persistence.unbound_write', 'database_only');
        await activatePersistence(db, { confirmQuiesced: true });
        try {
          const trustBefore = await db.executeRaw<{ trust_tier: string; write_origin: unknown }>('SELECT trust_tier, write_origin FROM facts WHERE source_id=$1 AND source=$2', [sourceId, source]);
          expect(trustBefore[0]?.trust_tier).toBe('agent_written');
          expect(trustBefore[0]?.write_origin).not.toBeNull();
          expect((await runOwnerFactRelink(db, config, { ...opts, apply: true })).linked).toBe(1);
          expect((await home())[0]?.entity_slug).toBe(target);
          expect(await db.executeRaw('SELECT trust_tier, write_origin FROM facts WHERE source_id=$1 AND source=$2', [sourceId, source])).toEqual(trustBefore);
          expect(JSON.stringify(await record())).toContain(target);
          await db.executeRaw("UPDATE access_members SET email='alice@example.com' WHERE id=$1", [member]);
          const preview = await runOwnerMoveEntity(db, config, opts);
          const submit = maintenance.submitDatabaseMaintenanceIntent;
          let pendingId: string | undefined;
          const pending = spyOn(maintenance, 'submitDatabaseMaintenanceIntent').mockImplementation(async (engine, auth, anchor, intent, id) => {
            await submit(engine, auth, anchor, intent, id);
            pendingId = id;
            throw new OperationError('write_pending', 'The receipt has not reached the waiter.');
          });
          try {
            await expect(runOwnerMoveEntity(db, config, { ...opts, expect: preview.preview_hash, apply: true })).rejects.toMatchObject({
              code: 'write_pending', fix: { argv: ['gbrain', 'write-request', '--', expect.any(String)] },
            });
          } finally { pending.mockRestore(); }
          expect(await db.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='repair-approval'")).toHaveLength(1);
          expect((await runOwnerMoveEntity(db, config, { ...opts, expect: preview.preview_hash, apply: true })).moved).toBe(1);
          expect((await home())[0]?.entity_slug).toBe('people/alice-example');
          expect(await db.executeRaw('SELECT trust_tier, write_origin FROM facts WHERE source_id=$1 AND source=$2', [sourceId, source])).toEqual(trustBefore);
          expect(JSON.stringify(await record())).toContain('people/alice-example');
          expect(await db.executeRaw("SELECT state FROM persistence_requests WHERE intent->>'kind'=ANY($1::text[])", [[OWNER_MOVE_INTENT, OWNER_RELINK_INTENT]])).toEqual([{ state: 'committed' }, { state: 'committed' }]);
          expect(await db.executeRaw("SELECT state FROM persistence_requests WHERE request_id=$1 AND intent->>'kind'=$2", [pendingId, OWNER_MOVE_INTENT])).toEqual([{ state: 'committed' }]);
          expect(await db.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='repair-approval'")).toEqual([]);
        } finally { await disposePersistenceConsumer(db); await db.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'); }
      });
    } finally { await rm(homeDir, { recursive: true, force: true }); }
  }, 90_000);

  test('adjacent windows sharing a boundary minute never prove a non-owner window, and --brain is pinned in apply_argv', async () => {
    const { runOwnerFactRelink, runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    const longMsg = 'x'.repeat(2_600);
    const part = renderSessionParts({ session: {
      meta: { harness: 'claude-code', sessionId: 'boundary-1', ownerBasis: 'session_user' },
      messages: [
        { role: 'user', text: 'I grow apples. ' + longMsg, timestamp: '2026-01-02T10:00:00.000Z' },
        { role: 'user', text: 'Still talking. ' + longMsg, timestamp: '2026-01-02T10:01:00.000Z' },
        { role: 'assistant', text: 'Non-owner turn sharing minute 10:01. ' + longMsg, timestamp: '2026-01-02T10:01:00.000Z' },
        { role: 'assistant', text: 'Follow-up turn.', timestamp: '2026-01-02T10:02:00.000Z' },
      ] },
      redactionCount: 0, imperativesFlagged: 0 }, { sourcePath: '', owner: { member: null } }).parts[0]!;
    page = part.slug;
    await importFromContent(db, page, part.content, { noEmbed: true, sourceId, ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
    await seedOutcome(page);
    await fact('I live by the sea.', 'user', `from ${page} segment 2026-01-02T10:01:00.000Z..2026-01-02T10:02:00.000Z — ${unknown}`);
    await fact('I grow apples.', 'user', `from ${page} segment 2026-01-02T10:00:00.000Z..2026-01-02T10:01:00.000Z — ${unknown}`);
    // Assistant/other fact naming a removed/nonexistent segment must also be skipped as window_unprovable.
    await fact('The owner used to sail.', 'assistant', `from ${page} segment 2026-01-02T08:00:00.000Z..2026-01-02T08:05:00.000Z — ${unknown}`);
    const preview = await runOwnerFactRelink(db, config, { ...opts, brainFlag: 'work' });
    expect(preview).toMatchObject({ eligible: 1, skipped: { window_unprovable: 2 } });
    expect(preview.apply_argv.slice(0, 3)).toEqual(['gbrain', '--brain', 'work']);
    const movePreview = await runOwnerMoveEntity(db, config, { ...opts, brainFlag: 'work' });
    expect(movePreview.apply_argv.slice(0, 3)).toEqual(['gbrain', '--brain', 'work']);
  });

  test('skipped candidates never starve eligible owner relinks or entity moves, and multi-flip A -> B -> C preserves B', async () => {
    const { runOwnerFactRelink, runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    // 2 untrusted pages before 1 trusted page with --limit 1 must still find the trusted page.
    await session(null, false, false, 'aaa-1');
    await fact('I grow figs.', 'user');
    await session(null, false, false, 'aaa-2');
    await fact('I grow dates.', 'user');
    await session(null, false, true, 'zzz-3');
    await fact('I grow cherries.', 'user');
    const relink = await runOwnerFactRelink(db, config, { ...opts, limit: 1, apply: true });
    expect(relink.linked).toBe(1);
    expect(relink.skipped.stale_outcome).toBe(2);

    // Multi-flip A -> B -> C: publish on A, flip to B and publish on B, then flip to C.
    await addMember(db, member, { email: 'alice@example.com' }); await setOwner(db, member);
    const pageA = 'people/alice-a';
    const pageB = 'people/alice-b';
    const pageC = 'people/alice-c';
    const card = { title: 'Alice Example', type: 'person' as const, compiled_truth: 'notes', timeline: '' };
    await db.putPage(pageA, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });
    await db.transaction(tx => publishConversationFacts(tx, sourceId, page, [{ fact: 'Fact on A.', source, entity_slug: pageA }], { scope: 'window' }));
    await db.putPage(pageA, { ...card, frontmatter: {} }, { sourceId });
    await db.putPage(pageB, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });
    await db.transaction(tx => publishConversationFacts(tx, sourceId, page, [{ fact: 'Fact on B.', source, entity_slug: pageB }], { scope: 'window' }));
    expect((await readRecordedOwnerEntities(db, sourceId)).filter(e => e.member === member).map(e => e.entity_slug)).toEqual([pageA, pageB]);
    await db.putPage(pageB, { ...card, frontmatter: {} }, { sourceId });
    await db.putPage(pageC, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });

    // Seed a purged row ahead of the movable rows to confirm limit=1 scans past skipped rows.
    n += 10;
    await fact('Purged claim.', 'user', 'from page', pageA);
    await db.executeRaw("INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ($1,'private',$2,gbrain_fact_fingerprint($3))", [sourceId, pageC, 'Purged claim.']);
    const step1 = await runOwnerMoveEntity(db, config, { ...opts, limit: 1 });
    expect(step1.from_entities).toEqual(expect.arrayContaining([pageA, pageB]));
    expect(step1.eligible).toBe(1);
    expect(step1.has_more).toBe(true);
    expect(step1.skipped.withdrawn_or_purged).toBe(1);
    // Move all movable facts from old, A and B onto C.
    const full = await runOwnerMoveEntity(db, config, opts);
    expect(full.from_entities).toEqual(expect.arrayContaining([old, pageA, pageB]));
    expect(full.eligible).toBe(3);
    expect((await runOwnerMoveEntity(db, config, { ...opts, apply: true, expect: full.preview_hash })).moved).toBe(3);
    expect((await readRecordedOwnerEntities(db, sourceId)).filter(e => e.member === member).map(e => e.entity_slug)).toEqual([pageA, pageB]); // Purged claim row stayed active on pageA so record does not advance yet
    await db.executeRaw("UPDATE facts SET expired_at=now() WHERE fact='Purged claim.'");
    const finish = await runOwnerMoveEntity(db, config, opts);
    expect(finish.advance_empty_record).toBe(true);
    await runOwnerMoveEntity(db, config, { ...opts, apply: true, expect: finish.preview_hash });
    expect((await readRecordedOwnerEntities(db, sourceId)).filter(e => e.member === member).map(e => e.entity_slug)).toEqual([pageC]);
  });

  test('limit 1 makes progress when two former owner entities hold the same slot on one page', async () => {
    const { runOwnerMoveEntity } = await import('../src/core/facts/owner-relink.ts');
    await session(null, false, false, 'slot-limit-1');
    await addMember(db, member, { email: 'alice@example.com' }); await setOwner(db, member);
    const pageA = 'people/alice-slot-a';
    const pageB = 'people/alice-slot-b';
    const pageC = 'people/alice-slot-c';
    const card = { title: 'Alice Example', type: 'person' as const, compiled_truth: 'notes', timeline: '' };
    await db.putPage(pageA, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });
    await db.transaction(tx => publishConversationFacts(tx, sourceId, page, [{ fact: 'I live in Austin.', source, entity_slug: pageA }], { scope: 'window' }));
    await db.putPage(pageA, { ...card, frontmatter: {} }, { sourceId });
    await db.putPage(pageB, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });
    await db.transaction(tx => publishConversationFacts(tx, sourceId, page, [{ fact: 'I reside in Austin.', source, entity_slug: pageB }], { scope: 'window' }));
    await db.putPage(pageB, { ...card, frontmatter: {} }, { sourceId });
    await db.putPage(pageC, { ...card, frontmatter: { email: 'alice@example.com' } }, { sourceId });
    await db.executeRaw("UPDATE facts SET dimension='location', value='Austin', value_hash='hash-austin', valid_from='2026-01-02T10:00:00Z' WHERE source_id=$1 AND entity_slug=ANY($2::text[])", [sourceId, [pageA, pageB]]);
    const p1 = await runOwnerMoveEntity(db, config, { ...opts, limit: 1 });
    expect(p1).toMatchObject({ eligible: 1, has_more: true });
    const a1 = await runOwnerMoveEntity(db, config, { ...opts, limit: 1, apply: true, expect: p1.preview_hash });
    expect(a1).toMatchObject({ moved: 1, changed: 0 });
    const p2 = await runOwnerMoveEntity(db, config, { ...opts, limit: 1 });
    expect(p2).toMatchObject({ eligible: 1, has_more: false });
    const a2 = await runOwnerMoveEntity(db, config, { ...opts, limit: 1, apply: true, expect: p2.preview_hash });
    expect(a2).toMatchObject({ moved: 1, changed: 0 });
    expect((await readRecordedOwnerEntities(db, sourceId)).map(e => e.entity_slug)).toEqual([pageC]);
  });

  if (backend === 'postgres') test('concurrent READ COMMITTED publications and move-entity prune never drop an active prior owner entity', async () => {
    await session(null, false, false, 'pg-race-1');
    const idA = { member: null, identifiers: [], pages: [], skipped_sources: [], conflicts: [], entity: { slug: 'people/race-a', basis: 'identifier_page' as const, source_id: sourceId } };
    const idB = { member: null, identifiers: [], pages: [], skipped_sources: [], conflicts: [], entity: { slug: 'people/race-b', basis: 'identifier_page' as const, source_id: sourceId } };
    const idC = { member: null, identifiers: [], pages: [], skipped_sources: [], conflicts: [], entity: { slug: 'people/race-c', basis: 'identifier_page' as const, source_id: sourceId } };
    // Seed an existing row so txB enters ON CONFLICT DO UPDATE while waiting on txA's row lock.
    await recordOwnerEntityChoice(db, sourceId, idC, 'people/race-c');

    let txAReady!: () => void;
    const txAReadyP = new Promise<void>(r => { txAReady = r; });
    let releaseTxA!: () => void;
    const releaseTxAP = new Promise<void>(r => { releaseTxA = r; });

    const txAP = db.transaction(async tx => {
      await tx.executeRaw(
        `INSERT INTO facts(source_id,entity_slug,fact,source,source_markdown_slug,source_session,row_num) VALUES ($1,$2,'I live in Race City A.',$3,$4,'race-a',1)`,
        [sourceId, 'people/race-a', source, page],
      );
      await recordOwnerEntityChoice(tx, sourceId, idA, 'people/race-a');
      txAReady();
      await releaseTxAP;
    });
    await txAReadyP;

    const txBP = db.transaction(async tx => {
      await tx.executeRaw(
        `INSERT INTO facts(source_id,entity_slug,fact,source,source_markdown_slug,source_session,row_num) VALUES ($1,$2,'I live in Race City B.',$3,$4,'race-b',2)`,
        [sourceId, 'people/race-b', source, page],
      );
      // Starts ON CONFLICT DO UPDATE before txA commits, blocks on op_checkpoints row lock.
      await recordOwnerEntityChoice(tx, sourceId, idB, 'people/race-b');
    });
    // Give txB time to enter ON CONFLICT and block on txA's row lock before txA commits.
    await new Promise(r => setTimeout(r, 150));
    releaseTxA();
    await Promise.all([txAP, txBP]);

    const slugs = (await readRecordedOwnerEntities(db, sourceId)).map(e => e.entity_slug);
    expect(slugs).toContain('people/race-a');
    expect(slugs).toContain('people/race-b');

    // Mode B (--move-entity prune) must also serialize on op_checkpoints before reading active facts,
    // so a concurrent publication for people/race-d is never pruned under READ COMMITTED.
    const idD = { member: null, identifiers: [], pages: [], skipped_sources: [], conflicts: [], entity: { slug: 'people/race-d', basis: 'identifier_page' as const, source_id: sourceId } };
    const idE = { member: null, identifiers: [], pages: [], skipped_sources: [], conflicts: [], entity: { slug: 'people/race-e', basis: 'identifier_page' as const, source_id: sourceId } };
    let txDReady!: () => void;
    const txDReadyP = new Promise<void>(r => { txDReady = r; });
    let releaseTxD!: () => void;
    const releaseTxDP = new Promise<void>(r => { releaseTxD = r; });
    const txDP = db.transaction(async tx => {
      await tx.executeRaw(
        `INSERT INTO facts(source_id,entity_slug,fact,source,source_markdown_slug,source_session,row_num) VALUES ($1,$2,'I live in Race City D.',$3,$4,'race-d',3)`,
        [sourceId, 'people/race-d', source, page],
      );
      await recordOwnerEntityChoice(tx, sourceId, idD, 'people/race-d');
      txDReady();
      await releaseTxDP;
    });
    await txDReadyP;
    const txPruneP = db.transaction(async tx => {
      await recordOwnerEntityChoice(tx, sourceId, idE, 'people/race-e', { prune: ['people/race-d'] });
    });
    await new Promise(r => setTimeout(r, 150));
    releaseTxD();
    await Promise.all([txDP, txPruneP]);
    const slugsAfterPrune = (await readRecordedOwnerEntities(db, sourceId)).map(e => e.entity_slug);
    expect(slugsAfterPrune).toContain('people/race-d');
  }, 30_000);
});
