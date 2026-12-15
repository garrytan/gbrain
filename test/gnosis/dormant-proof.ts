import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../../src/commands/sync.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { digest, sha256 } from '../../src/core/persistence/digest.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { activateGeneration, readLiveGeneration } from '../../src/core/generations/publish.ts';
import { maintenancePreflight, submitMaintenanceIntent } from '../../src/core/persistence/prepared-maintenance.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { privateTables } from '../../src/core/gnosis/schema.ts';
import { changeMode, fixtureIdea, fixtureOrigin, label, processing } from './fixtures.ts';
import { currentPrivateSet, prepareDecision, previewDecision, reviewGrant, withPrivateOrigin } from '../../src/core/gnosis/decision.ts';
import { boundedSet, maxBytes, verifyBundle } from '../../src/core/gnosis/records.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { generationsRepair, generationsSelectionRefusal } from '../../src/core/generations/repair.ts';
import { scrubGenerationLedger } from '../../src/core/generations/ledger-scrub.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import vectors from '../../docs/contracts/gnosis/v1/vectors.json';

const home = process.env.HOME!;
assert.equal(process.env.GNOSIS_TEMP_HOME, home);
const pg = process.argv[2] === 'postgres';
const dbUrl = process.env.DATABASE_URL;
if (pg) {
  assertSafeE2eDatabaseUrl(dbUrl!);
  assert(['127.0.0.1','localhost'].includes(new URL(dbUrl!).hostname));
  assert.match(new URL(dbUrl!).pathname, /^\/gbrain_test_(spike|persistence_[a-f0-9]{32})$/);
}
const slug = 'talks/trail';
const path = 'talks/trail.md';
const markdown = `---\ntitle: Corrected title\ntype: note\n---\n\n${vectors.sources.meeting.body}`;
const body = parseMarkdown(markdown, slug).compiled_truth;
const stats: Record<string, unknown> = {};
const config = pg ? { database_url: dbUrl, poolSize: 4 } : { database_path: join(home, 'proof.db') };

async function open() {
  const engine = pg ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(config);
  return { engine, close: () => engine.disconnect() };
}

async function setup({ engine, root }: { engine: BrainEngine; root: string }) {
  cpSync(join(home, 'checkout'), root, { recursive: true });
  await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, noExtract: true, full: true, concurrency: 1 });
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES('repo-free','repo-free')");
  await engine.putPage(slug, { type: 'note', title: 'Trail log', compiled_truth: body }, { sourceId: 'repo-free' });
  const rows = await engine.executeRaw("SELECT source_id, source_path, compiled_truth FROM pages WHERE slug=$1", [slug]);
  assert.equal(rows.length, 2);
  assert(rows.every(row => String(row.compiled_truth).includes('amber lanterns')));
  assert.equal(rows.find(x => x.source_id === 'default')?.source_path, path);
  assert.equal(rows.find(x => x.source_id === 'repo-free')?.source_path, null);
  await assert.rejects(engine.transaction(async tx => {
    const [origin] = await tx.executeRaw("SELECT id FROM pages WHERE source_id='repo-free' AND slug=$1", [slug]);
    const key = { sourceId: 'repo-free', ownerKey: digest(origin.id), kind: 'opaque_decision_control' };
    await activateGeneration(tx, key, null, { operationId: crypto.randomUUID(), input: null, setHash: digest(key), completeness: {} }, []);
    await tx.executeRaw("DELETE FROM pages WHERE id=$1", [origin.id]);
    stats.genericOrphan = Boolean(await readLiveGeneration(tx, key));
    throw Error('rollback cleanup control');
  }), /rollback cleanup control/);
  await verifyBundle();
  const tables = await engine.executeRaw<{ relname: string; relrowsecurity: boolean }>(`SELECT relname, relrowsecurity FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])`, [[...privateTables]]);
  assert.equal(tables.length, privateTables.length);
  assert(tables.every(t => t.relrowsecurity));
  await engine.executeRaw(`INSERT INTO gnosis_generation_heads(page_id, incarnation)
    SELECT p.id, s.incarnation FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.slug=$1`, [slug]);
  const epoch = async () => Number((await engine.executeRaw(`SELECT body_change_epoch AS epoch FROM pages
    WHERE slug=$1 AND source_id='repo-free'`, [slug]))[0].epoch);
  const base = await epoch();
  assert.equal(base, 1);
  // Byte-identical body replay and title-only update never advance body_change_epoch.
  await engine.executeRaw(`UPDATE pages SET compiled_truth=$2 WHERE slug=$1 AND source_id='repo-free'`, [slug, body]);
  assert.equal(await epoch(), base);
  await engine.executeRaw(`UPDATE pages SET title='Corrected title' WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  assert.equal(await epoch(), base);
  // Manual tamper of body_change_epoch is refused by trigger.
  await assert.rejects(
    engine.executeRaw(`UPDATE pages SET body_change_epoch=body_change_epoch+1 WHERE slug=$1 AND source_id='repo-free'`, [slug]),
    /maintained by the database/,
  );
  assert.equal(await epoch(), base);
  // Transactional consistency: rolled-back correction leaves body_change_epoch unchanged (zero drift/double-increment).
  await assert.rejects(engine.transaction(async tx => {
    await tx.executeRaw(`UPDATE pages SET compiled_truth=compiled_truth || ' rolled-back' WHERE slug=$1 AND source_id='repo-free'`, [slug]);
    const [inside] = await tx.executeRaw<{ epoch: string }>(
      `SELECT body_change_epoch AS epoch FROM pages WHERE slug=$1 AND source_id='repo-free'`, [slug]);
    assert.equal(Number(inside.epoch), base + 1);
    throw new Error('rollback_epoch_control');
  }), /rollback_epoch_control/);
  assert.equal(await epoch(), base);
  // Committed correction advances body_change_epoch exactly once (A -> B), and reversion (B -> A) advances it once more (+2 total).
  await engine.executeRaw(`UPDATE pages SET compiled_truth=compiled_truth || '!' WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  assert.equal(await epoch(), base + 1);
  await engine.executeRaw(`UPDATE pages SET compiled_truth=$2 WHERE slug=$1 AND source_id='repo-free'`, [slug, body]);
  assert.equal(await epoch(), base + 2);
  stats.epochDelta = (await epoch()) - base;
  // Materialization with knowledge_revision held constant still advances body_change_epoch.
  await engine.transaction(async tx => {
    await tx.executeRaw(`SELECT set_config('gbrain.materializing_revision', '1', true)`);
    await tx.executeRaw(`UPDATE pages SET compiled_truth=compiled_truth || ' mat' WHERE slug=$1 AND source_id='repo-free'`, [slug]);
    await tx.executeRaw(`UPDATE pages SET compiled_truth=$2 WHERE slug=$1 AND source_id='repo-free'`, [slug, body]);
  });
  assert.equal(await epoch(), base + 4);
  // body_generation-only flip advances body_change_epoch.
  await engine.executeRaw(`UPDATE pages SET body_generation=body_generation+1 WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  await engine.executeRaw(`UPDATE pages SET body_generation=body_generation-1 WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  assert.equal(await epoch(), base + 6);
  // Soft-delete and restore advance body_change_epoch.
  await engine.executeRaw(`UPDATE pages SET deleted_at=now() WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  await engine.executeRaw(`UPDATE pages SET deleted_at=NULL WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  assert.equal(await epoch(), base + 8);
  // Source move and move-back advance body_change_epoch.
  await engine.executeRaw(`INSERT INTO sources(id,name) VALUES('other','other')`);
  await engine.executeRaw(`UPDATE pages SET source_id='other' WHERE slug=$1 AND source_id='repo-free'`, [slug]);
  await engine.executeRaw(`UPDATE pages SET source_id='repo-free' WHERE slug=$1 AND source_id='other'`, [slug]);
  assert.equal(await epoch(), base + 10);
  stats.txConsistent = true;
}

async function head(engine: BrainEngine, id: number) {
  const [row] = await engine.executeRaw(`SELECT h.generation,h.idea_id, (SELECT count(*)::int FROM gnosis_history g
    WHERE g.page_id=h.page_id) AS events FROM gnosis_generation_heads h WHERE page_id=$1`, [id]);
  return row;
}

async function check(engine: BrainEngine, root: string, sourceId: string) {
  const authority = await maintenancePreflight(engine, sourceId);
  assert(authority);
  assert.equal(Boolean(authority.binding), sourceId === 'default');
  if (!authority.binding) assert.equal(authority.writer.databaseOnlyReason, 'no_repo_configured');
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  assert(snapshot);
  const fileHash = sha256(readFileSync(join(root, path)));
  const actor = authority.writer.principal;
  assert.equal(actor.kind, 'local_cli');
  const id = snapshot.page.id;
  const original = await head(engine, id);
  const assertHead = async (n: number) => assert.deepEqual(await head(engine, id), { generation: n, events: n, idea_id: original.idea_id });
  const policy = async (reviewer: string, process: boolean, idea: boolean) => engine.executeRaw(`UPDATE gnosis_generation_heads
    SET reviewer=$1, process_allowed=$2, idea_allowed=$3 WHERE page_id=$4`, [reviewer, process, idea, id]);
  const text = snapshot.page.compiled_truth;
  const origin = await fixtureOrigin(engine, id, text);
  const payload = await fixtureIdea(engine, id, origin, text, origin.idea_id);
  const carried = await fixtureIdea(engine, id, origin, text);
  const staged = async (n: number, records: typeof payload[], restore?: number) => {
    const workId = restore ? null : await withPrivateOrigin(engine, sourceId, slug, async (tx, snapshot, origin) => {
      const grant = await reviewGrant(tx, origin);
      const [row] = await tx.executeRaw<{ id: string }>(`INSERT INTO gnosis_work
        (page_id,work_key,epoch,revision,input_hash,grant_pin,expected_head,state,payload)
        VALUES($1,$2,$3,$4,$5,$6,$7,'proposed',$8::text::jsonb) RETURNING id`,
      [id, crypto.randomUUID(), origin.head.epoch, snapshot.revision, sha256(text), grant, n, JSON.stringify(records)]);
      return row.id;
    });
    return previewDecision(engine, sourceId, slug, records, n, restore, workId);
  };
  const preview = (n: number, data = payload, restore?: number) =>
    staged(n, n === 0 || restore ? [data, carried] : [data], restore);
  const current = async () => {
    const records = await currentPrivateSet(engine, sourceId, slug);
    assert.deepEqual(records?.[1], carried);
    return records?.[0] ?? null;
  };
  const submit = (decision: Awaited<ReturnType<typeof preview>>, requestId = crypto.randomUUID()) =>
    submitMaintenanceIntent(engine, authority, slug, decision, requestId);
  await assert.rejects(preview(0), /not available/);
  await changeMode(engine, sourceId, { action: 'enable', capacity: 100, budget: 100 });
  await changeMode(engine, sourceId, processing(slug, { rate: true, rewrite: true }));
  await label(engine, sourceId, slug);
  await policy(actor.id, true, true);
  await assert.rejects(previewDecision(engine, sourceId, slug, [payload], 0), /not available/);
  const badSpan = structuredClone(payload);
  badSpan.evidence[0].start_byte--;
  await assert.rejects(preview(0, badSpan), /not available/);
  const wrongRole = structuredClone(payload);
  wrongRole.attribution.role_at_event.value = 'presenter';
  await assert.rejects(preview(0, wrongRole), /not available/);
  await assert.rejects(preview(0, { ...payload, evidence_status: 'supported' }), /not available/);
  const decision = await preview(0);
  const [work] = await engine.executeRaw(`INSERT INTO gnosis_work
    (page_id,work_key,epoch,revision,input_hash,grant_pin,expected_head,state,payload)
    SELECT h.page_id,$2,p.body_change_epoch,$3,$4,$5,0,'proposed',$6::text::jsonb
      FROM gnosis_generation_heads h JOIN pages p ON p.id=h.page_id WHERE h.page_id=$1 RETURNING id`,
    [id, digest([id, sourceId]), snapshot.revision, sha256(text), digest(actor.id), JSON.stringify([payload, carried])]);
  await engine.executeRaw(`INSERT INTO gnosis_attempts(work_id,stage,target,input_hash,state,receipt)
    VALUES($1,'extract','page',$2,'completed',$3::text::jsonb)`, [work.id, sha256(text), JSON.stringify(payload.stages.extract)]);
  if (pg) {
    await engine.transaction(async tx => {
      const role = `test_reader_${crypto.randomUUID().replaceAll('-', '')}`;
      await tx.executeRaw(`CREATE ROLE ${role} NOLOGIN`);
      await tx.executeRaw(`GRANT SELECT,UPDATE,DELETE ON ${privateTables.join(',')} TO ${role}`);
      await tx.executeRaw(`SET LOCAL ROLE ${role}`);
      for (const relation of privateTables) {
        assert.equal((await tx.executeRaw(`SELECT 1 FROM ${relation}`)).length, 0);
      }
      assert.equal((await tx.executeRaw('UPDATE gnosis_grants SET enabled=false RETURNING 1')).length, 0);
      assert.equal((await tx.executeRaw('DELETE FROM gnosis_work RETURNING 1')).length, 0);
      await tx.executeRaw('RESET ROLE');
      await tx.executeRaw(`REVOKE SELECT,UPDATE,DELETE ON ${privateTables.join(',')} FROM ${role}`);
      await tx.executeRaw(`DROP ROLE ${role}`);
    });
  }
  const requestId = crypto.randomUUID();
  const result = await submit(decision, requestId);
  assert.equal(result.recorded, true);
  assert.equal(JSON.stringify(result).includes(payload.claim), false);
  assert.equal((await submit(decision, requestId)).recorded, true);
  assert.deepEqual(await current(), payload);
  await assertHead(1);
  const carriedPolicy = (allowed: boolean) => engine.executeRaw('UPDATE gnosis_idea_policies SET permitted=$1 WHERE idea_id=$2', [allowed, carried.idea_id]);
  const stalePolicy = await preview(1);
  await carriedPolicy(false);
  await assert.rejects(current(), /not available/);
  await assert.rejects(submit(stalePolicy), /not available/);
  await carriedPolicy(true);
  await assert.rejects(submit(stalePolicy), /not available/);
  const disjoint = await Promise.all(Array.from({ length: 15 }, () => fixtureIdea(engine, id, origin, text)));
  await staged(1, disjoint.slice(0, 14));
  await assert.rejects(staged(1, disjoint), /generation_overflow/);
  await assert.rejects(staged(1, [payload, payload]), /invalid_assignment/);
  const heavy = { ...payload, claim: 'x'.repeat(maxBytes) };
  assert.throws(() => boundedSet([], [heavy]), /generation_overflow/);
  assert.throws(() => boundedSet([heavy, heavy], [payload], true), /generation_overflow/);
  await assertHead(1);
  const [row] = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1', [requestId]);
  assert.equal(row.state, 'committed');
  assert.equal(Boolean(row.worktree_id), sourceId === 'default');
  assert.throws(() => prepareDecision({ ...row, authority: { ...row.authority, remote: true } }), /not available/);
  assert.throws(() => prepareDecision({ ...row, principal_id: 'other' }), /not available/);
  assert.throws(() => prepareDecision({ ...row, intent: { ...decision, publish: true } }), /not available/);
  await assert.rejects(submit({ ...decision, preview: digest('other') }, requestId));
  const candidate = { ...payload, claim: 'Use a dusk route marker.' };
  for (const [reviewer, processing, readable] of [['other', true, true], [actor.id, false, true], [actor.id, true, false]] as const) {
    const pin = await preview(1, candidate);
    await policy(reviewer, processing, readable);
    await assert.rejects(current(), /not available/);
    await assert.rejects(preview(1, candidate), /not available/);
    await assert.rejects(submit(pin), /not available/);
    await policy(actor.id, true, true);
    await assert.rejects(submit(pin), /not available/);
    await assertHead(1);
  }
  if (sourceId === 'default') {
    const old = readFileSync(join(root, path));
    const drift = await preview(1, candidate);
    try {
      writeFileSync(join(root, path), Buffer.concat([old, Buffer.from('changed\n')]));
      await assert.rejects(submit(drift));
      await assert.rejects(preview(1, candidate));
    } finally {
      writeFileSync(join(root, path), old);
    }
  } else {
    assert.throws(() => prepareDecision({ ...row, authority: { ...row.authority, databaseOnlyReason: undefined } }), /not available/);
    await assert.rejects(engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='repo-free'", [root]), /writer_coordinator_required/);
  }
  await assertHead(1);
  const first = await preview(1, candidate);
  const second = await preview(1, { ...payload, claim: 'Mark the trail before dark.' });
  await engine.executeRaw(`ALTER TABLE gnosis_history ADD CONSTRAINT synthetic_abort CHECK(generation<>2 OR page_id<>${Number(id)})`);
  try {
    await assert.rejects(submit(first), /synthetic_abort|constraint|failed/);
    await assertHead(1);
  } finally {
    await engine.executeRaw('ALTER TABLE gnosis_history DROP CONSTRAINT synthetic_abort');
  }
  const writers = await Promise.allSettled([submit(first), submit(second)]);
  assert.deepEqual(writers.map(w => w.status).sort(), ['fulfilled', 'rejected']);
  await assertHead(2);
  await assert.rejects(preview(2, candidate, 1), /not available/);
  const beforeRevoke = await preview(2, payload, 1);
  const beforeRevokeRecord = await current();
  assert(beforeRevokeRecord && beforeRevokeRecord.claim !== payload.claim);
  const [originalGrant] = await engine.executeRaw(`SELECT grant_ceiling->'sourceIds' AS sources FROM persistence_local_writers WHERE id=$1`, [actor.id]);
  const scope = (sources: unknown) => engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(
    grant_ceiling,'{sourceIds}',$2::text::jsonb) WHERE id=$1`, [actor.id, JSON.stringify(sources)]);
  await scope([sourceId === 'default' ? 'repo-free' : 'default']);
  try {
    const assertExcluded = async () => {
      await assert.rejects(maintenancePreflight(engine, sourceId), /grant.*source/i);
      await assert.rejects(current(), /grant|permits|source/i);
      await assert.rejects(preview(2, payload, 1), /grant|permits|source/i);
      await assert.rejects(preview(2, candidate), /grant|permits|source/i);
      await assert.rejects(submit(beforeRevoke), /grant|permits|source/i);
      await assert.rejects(submit(decision, requestId), /grant|permits|source/i);
      await assertHead(2);
    };
    await assertExcluded();
    const scopeOfRepair = { brain_id: String(await engine.readPersistenceBrainId()), source_ids: [sourceId] };
    for (const apply of [false, true]) {
      await assert.rejects(generationsRepair.plan(engine, scopeOfRepair, null, {
        apply, generations: { kind: 'gnosis', mode: 'restore', generation: 1 },
      }), /not a generation kind/);
    }
    const ordinary = await generationsRepair.plan(engine, scopeOfRepair, null, {
      apply: false, generations: { kind: 'atom', mode: 'restore', generation: 1 },
    });
    assert.equal(ordinary.items.length, 0);
    await assertExcluded();
    const [retained] = await engine.executeRaw(`SELECT p.payload FROM gnosis_history h
      JOIN gnosis_previews p ON (p.pin,p.page_id)=(h.pin,h.page_id) WHERE h.page_id=$1 AND h.generation=1`, [id]);
    assert.deepEqual(retained.payload, [payload, carried]);
    stats['restoreDenied-' + sourceId] = true;
  } finally {
    await scope(originalGrant.sources);
  }
  assert.deepEqual(await current(), beforeRevokeRecord);
  const undo = await preview(2, payload, 1);
  await policy(actor.id, true, false);
  await assert.rejects(submit(undo), /not available/);
  await assertHead(2);
  await policy(actor.id, true, true);
  assert.equal(await currentPrivateSet(engine, sourceId, slug), null);
  assert.equal((await submit(await preview(2, payload, 1))).recorded, true);
  assert.deepEqual(await current(), payload);
  await assertHead(3);
  const [history] = await engine.executeRaw(`SELECT p.restore_of,p.payload FROM gnosis_history g JOIN gnosis_previews p ON p.pin=g.pin
    WHERE g.page_id=$1 AND g.generation=3`, [id]);
  assert.equal(history.restore_of, 1);
  assert.deepEqual(history.payload, [payload, carried]);
  await assert.rejects(engine.executeRaw('UPDATE gnosis_previews SET payload=$1::text::jsonb WHERE page_id=$2',
    [JSON.stringify(candidate), id]), /immutable/);
  await assert.rejects(engine.executeRaw('UPDATE gnosis_history SET epoch=epoch+1 WHERE page_id=$1', [id]), /immutable/);
  assert.deepEqual(await current(), payload);
  assert(generationsSelectionRefusal({ kind: 'gnosis', mode: 'restore', key: slug }));
  await engine.transaction(tx => scrubGenerationLedger(tx, sourceId, { needles: ['amber', 'markers'] }));
  await assertHead(3);
  const [leak] = await engine.executeRaw(`SELECT count(*)::int AS n FROM persistence_requests WHERE
    source_id=$1 AND operation='submit_job' AND (intent::text LIKE $2 OR outcome::text LIKE $2)`, [sourceId, `%${payload.claim}%`]);
  assert.equal(leak.n, 0);
  const [effects] = await engine.executeRaw(`SELECT count(*)::int AS n FROM persistence_effects WHERE source_id=$1`, [sourceId]);
  assert.equal(effects.n, 0);
  assert.equal(sha256(readFileSync(join(root, path))), fileHash);
  assert.equal((await engine.readPageSnapshot(slug, { sourceId }))?.revision, snapshot.revision);
  stats[sourceId] = { page: id, idea: original.idea_id, generation: 3 };
}

try {
  await managedBrain(async ({ engine, root, ctx }) => {
    await engine.setConfig('cycle.gnosis.enabled', 'true');
    for (const id of ['default', 'repo-free']) {
      try {
        await check(engine, root, id);
      } catch (e) {
        stats[id] = String(e).slice(0, 160);
        console.error(e);
      }
    }
    assert.equal(stats.epochDelta, 2);
    assert.equal(stats.genericOrphan, true);
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    await engine.connect(config);
    for (const name of ['default', 'repo-free']) {
      const state = stats[name] as { page: number; idea: string };
      assert.equal(typeof state, 'object');
      assert.deepEqual(await head(engine, state.page), { generation: 3, events: 3, idea_id: state.idea });
      const [work] = await engine.executeRaw(`SELECT a.state,a.receipt,w.payload FROM gnosis_work w
        JOIN gnosis_attempts a ON a.work_id=w.id WHERE w.page_id=$1`, [state.page]);
      assert.equal(work.state, 'completed');
      assert.deepEqual(work.receipt, vectors.samples.verified.value.stages.extract);
      assert.equal((work.payload as unknown[]).length, 2);
    }
    stats.reopened = true;
    const dbOnly = 'repo-free';
    const prior = await currentPrivateSet(engine, dbOnly, slug);
    assert(prior);
    const readEpoch = async () => Number((await engine.executeRaw<{ epoch: string }>(
      `SELECT body_change_epoch AS epoch FROM pages WHERE slug=$1 AND source_id=$2`, [slug, dbOnly]))[0].epoch);
    const epochBeforeEdit = await readEpoch();
    // Rolled-back coordinated body edit (aborted after pages update on page_versions constraint) leaves body_change_epoch unchanged and prior private set active.
    const beforeAbort = await engine.readPageSnapshot(slug, { sourceId: dbOnly });
    assert(beforeAbort);
    await engine.executeRaw(`ALTER TABLE page_versions ADD CONSTRAINT synthetic_body_abort CHECK(page_id < 0) NOT VALID`);
    try {
      await assert.rejects(submitPageMutation({ ...ctx, sourceId: dbOnly }, {
        operation: 'put_page', params: { slug, source_id: dbOnly, content: `${markdown}\naborted_tx_probe`,
          expected_revision: beforeAbort.revision, request_id: crypto.randomUUID() },
      }), /synthetic_body_abort|constraint|failed/);
    } finally {
      await engine.executeRaw('ALTER TABLE page_versions DROP CONSTRAINT IF EXISTS synthetic_body_abort');
    }
    assert.equal(await readEpoch(), epochBeforeEdit);
    assert.deepEqual(await currentPrivateSet(engine, dbOnly, slug), prior);
    // Committed A -> B advances body_change_epoch by +1; B -> A advances by +1 (+2 total), keeping stale attribution/set withheld.
    for (const [idx, content] of [markdown.replaceAll('amber', 'violet'), markdown].entries()) {
      const before = await engine.readPageSnapshot(slug, { sourceId: dbOnly });
      assert(before);
      await submitPageMutation({ ...ctx, sourceId: dbOnly }, {
        operation: 'put_page', params: { slug, source_id: dbOnly, content, expected_revision: before.revision, request_id: crypto.randomUUID() },
      });
      assert.equal(await readEpoch(), epochBeforeEdit + idx + 1);
      assert.equal(await currentPrivateSet(engine, dbOnly, slug), null);
    }
    const back = await engine.readPageSnapshot(slug, { sourceId: dbOnly });
    assert(back);
    assert.equal(back.page.compiled_truth, body);
    await assert.rejects(previewDecision(engine, dbOnly, slug, prior, 3, 1), /not available/);
    assert.equal((await head(engine, back.page.id)).events, 3);
    stats.editedBackStillWithheld = true;
    for (const name of ['repo-free', 'default']) {
      const fixture = await engine.readPageSnapshot(slug, { sourceId: name });
      assert(fixture);
      assert(fixture.page.compiled_truth.includes('amber lanterns'));
      const removed = await submitPageMutation({ ...ctx, sourceId: name }, { operation: 'delete_page',
        params: { source_id: name, slug, purge: true, request_id: crypto.randomUUID(), expected_revision: fixture.revision } });
      assert.equal(removed.status, 'purged');
      for (const table of privateTables.filter(name => !['gnosis_attempts','gnosis_scans','gnosis_source_readers','gnosis_profiles'].includes(name))) {
        assert.equal((await engine.executeRaw(`SELECT 1 FROM ${table} WHERE page_id=$1`, [fixture.page.id])).length, 0);
      }
      stats['cleanup-' + name] = true;
    }
    assert.equal((await engine.executeRaw('SELECT 1 FROM gnosis_attempts')).length, 0);
    stats.fullSetAndAttempts = true;
  }, { setup, open: async () => { const db = await open(); await db.engine.initSchema(); return db; } });
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
} finally {
  console.log('RESULT', JSON.stringify(stats));
}
