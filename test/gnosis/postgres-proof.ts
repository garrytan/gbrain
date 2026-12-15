import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runMigrations } from '../../src/core/migrate.ts';
import { isStalePlanError } from '../../src/core/retry-matcher.ts';
import { GNOSIS_PRIVATE_ROLLBACK_SQL, privateTables } from '../../src/core/gnosis/schema.ts';
import { v352 } from '../../src/core/schema-migrations/v352-gnosis-private-store.ts';
import { digest, sha256 } from '../../src/core/persistence/digest.ts';
import { profile } from '../../src/core/gnosis/records.ts';

const PRE_GNOSIS_VERSION = String(v352.version - 1);
const GNOSIS_FUNCTIONS = [
  'gnosis_fence_classic',
  'gnosis_refuse_rewrite',
  'gnosis_track_grant',
  'gnosis_track_origin',
  'gnosis_track_policy',
  'gnosis_track_readers',
] as const;

function docsSegmentedRlsRecipe(role: string): string {
  const doc = readFileSync(join(import.meta.dir, '../../docs/reference/engines-internals.md'), 'utf8');
  const block = /<!-- gbrain:segmented-rls-recipe:begin[^>]*-->\s*```sql\n([\s\S]*?)```\s*<!-- gbrain:segmented-rls-recipe:end -->/.exec(doc);
  assert(block, 'docs/reference/engines-internals.md must contain segmented-rls-recipe block');
  return block[1]!.replaceAll('<reader-role>', role);
}

function sqlState(error: unknown): string | null {
  let cur: unknown = error;
  for (let i = 0; i < 6 && cur; i++) {
    if (typeof cur === 'object' && cur !== null) {
      const code = (cur as { code?: unknown }).code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
      cur = (cur as { cause?: unknown }).cause;
    } else break;
  }
  return null;
}

/**
 * Checks (b) and (c) on real PostgreSQL:
 *  - (b) Restricted scoped Postgres writer (NOSUPERUSER NOBYPASSRLS, baseline
 *    segmented RLS recipe only, zero gnosis_* grants/policies) cleanly edits
 *    unrelated classic note bodies before v352, after empty v352, and with an
 *    active private profile + proposed proposal on another source (zero P0001).
 *  - (c) Strict access isolation: all 13 private tables & proposal mutations
 *    fail with 42501 for the scoped writer; an unprivileged role granted table
 *    privileges sees/mutates 0 rows via RLS; all 13 tables have RLS enabled and
 *    zero gnosis functions use SECURITY DEFINER.
 */
export async function scopedWriterAndIsolationProof(admin: BrainEngine, databaseUrl: string) {
  const tag = randomUUID().replaceAll('-', '').slice(0, 12);
  const writerRole = `gnosis_scoped_writer_${tag}`;
  const writerPass = `pw_${randomUUID().replaceAll('-', '')}`;
  const rlsProbeRole = `gnosis_rls_probe_${tag}`;

  // Start cleanly at pre-gnosis baseline (v351) so we test before and after v352.
  await admin.transaction(async tx => {
    await tx.runMigration(v352.version, GNOSIS_PRIVATE_ROLLBACK_SQL);
    await tx.executeRaw(`UPDATE config SET value=$1 WHERE key='version'`, [PRE_GNOSIS_VERSION]);
  });

  await admin.executeRaw(`INSERT INTO sources (id, name) VALUES ('src-a', 'src-a'), ('src-b', 'src-b') ON CONFLICT (id) DO NOTHING`);
  await admin.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'Alpha initial body' }, { sourceId: 'src-a' });
  await admin.putPage('notes/beta', { type: 'note', title: 'Beta', compiled_truth: 'Beta secret body' }, { sourceId: 'src-b' });

  await admin.executeRaw(`CREATE ROLE ${writerRole} LOGIN PASSWORD '${writerPass}' NOSUPERUSER NOBYPASSRLS`);
  await admin.executeRaw(`CREATE ROLE ${rlsProbeRole} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.executeRaw(`GRANT USAGE ON SCHEMA public TO ${writerRole}, ${rlsProbeRole}`);
  await admin.runMigration(v352.version, docsSegmentedRlsRecipe(writerRole));

  // Mirror the documented N7 non-owner scoped writer recipe BEFORE v352 exists:
  // grants cover only pre-v352 tables (zero gnosis_* grants or policies ever exist).
  await admin.executeRaw(`ALTER ROLE ${writerRole} SET app.scopes = 'src-a'`);
  await admin.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${writerRole}`);
  await admin.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${writerRole}`);
  const recipeSql = docsSegmentedRlsRecipe(writerRole);
  const recipeScoped = new Set(['pages', 'sources', ...[...recipeSql.matchAll(/CREATE POLICY \w+ ON (\w+)/g)].map(m => m[1]!)]);
  const createdPolicies: Array<{ table: string; name: string }> = [];
  await admin.executeRaw(`CREATE POLICY gnosis_test_${tag}_pages ON pages FOR ALL TO ${writerRole}
    USING (source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))
    WITH CHECK (source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
  createdPolicies.push({ table: 'pages', name: `gnosis_test_${tag}_pages` });
  await admin.executeRaw(`CREATE POLICY gnosis_test_${tag}_sources ON sources FOR ALL TO ${writerRole}
    USING (id = ANY(string_to_array(current_setting('app.scopes', true), ',')))
    WITH CHECK (id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
  createdPolicies.push({ table: 'sources', name: `gnosis_test_${tag}_sources` });
  const baselineRlsTables = await admin.executeRaw<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity ORDER BY 1`,
  );
  for (const { relname } of baselineRlsTables) {
    if (recipeScoped.has(relname)) continue;
    const pol = `gnosis_test_${tag}_${relname}`;
    await admin.executeRaw(`CREATE POLICY ${pol} ON ${relname} FOR ALL TO ${writerRole} USING (true) WITH CHECK (true)`);
    createdPolicies.push({ table: relname, name: pol });
  }

  const writerUrl = new URL(databaseUrl);
  writerUrl.username = writerRole;
  Reflect.set(writerUrl, 'password', writerPass);
  const scoped = new PostgresEngine();
  await scoped.connect({ database_url: writerUrl.toString(), poolSize: 2 });

  const exerciseClassicEdit = async (label: string, newBody: string, expectEpoch: number | null) => {
    // Unrelated classic body edit on src-a must commit cleanly with zero P0001.
    await scoped.putPage('notes/alpha', { type: 'note', title: `Alpha ${label}`, compiled_truth: newBody }, { sourceId: 'src-a' });
    const [row] = await admin.executeRaw<{ compiled_truth: string; epoch?: string }>(
      expectEpoch === null
        ? `SELECT compiled_truth FROM pages WHERE source_id='src-a' AND slug='notes/alpha'`
        : `SELECT compiled_truth, body_change_epoch AS epoch FROM pages WHERE source_id='src-a' AND slug='notes/alpha'`,
    );
    assert.equal(row.compiled_truth, newBody, `${label}: owner reread must see updated body`);
    if (expectEpoch !== null) assert.equal(Number(row.epoch), expectEpoch, `${label}: body_change_epoch must advance once`);

    // Title-only SQL update on src-a must succeed and leave body_change_epoch unchanged.
    await scoped.executeRaw(`UPDATE pages SET title=$1 WHERE source_id='src-a' AND slug='notes/alpha'`, [`Title ${label}`]);
    if (expectEpoch !== null) {
      const [afterTitle] = await admin.executeRaw<{ epoch: string }>(
        `SELECT body_change_epoch AS epoch FROM pages WHERE source_id='src-a' AND slug='notes/alpha'`,
      );
      assert.equal(Number(afterTitle.epoch), expectEpoch, `${label}: title-only edit must not bump body_change_epoch`);
    }

    // Source config edit on unrelated classic src-a must succeed cleanly.
    await scoped.updateSourceConfig('src-a', { extract_atoms: label !== 'after-v352' });
    // src-b pages remain completely invisible to scoped writer.
    const leaked = await scoped.executeRaw(`SELECT 1 FROM pages WHERE source_id='src-b'`);
    assert.equal(leaked.length, 0, `${label}: src-b must stay hidden from src-a scoped writer`);
  };

  try {
    // Phase 1: Before v352 migration (baseline v351).
    await exerciseClassicEdit('before-v352', 'Alpha edited before v352', null);

    // Phase 2: Apply real v352 migration; zero private rows exist yet.
    await runMigrations(admin);
    assert.equal(await admin.getConfig('version'), String(v352.version));
    await exerciseClassicEdit('after-v352', 'Alpha edited after empty v352', 2);

    // Phase 3: Seed an active private profile + generation head + proposed work row on src-b.
    const [srcB] = await admin.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id='src-b'`);
    const [pageB] = await admin.executeRaw<{ id: number; knowledge_revision: string; body_change_epoch: string }>(
      `SELECT id, knowledge_revision, body_change_epoch FROM pages WHERE source_id='src-b' AND slug='notes/beta'`,
    );
    await admin.executeRaw(
      `INSERT INTO gnosis_profiles(incarnation, actor, binding_hash, enabled, capacity, budget)
       VALUES($1, 'owner-cli', $2, true, 10, 100)`,
      [srcB.incarnation, digest(['database_only'])],
    );
    await admin.executeRaw(
      `UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || jsonb_build_object('gnosis_profile', $1::text) WHERE id='src-b'`,
      [profile],
    );
    await admin.executeRaw(
      `INSERT INTO gnosis_generation_heads(page_id, incarnation, reviewer, processing_actor, process_allowed, idea_allowed)
       VALUES($1, $2, 'owner-cli', 'owner-cli', true, true)`,
      [pageB.id, srcB.incarnation],
    );
    const proposalPayload = JSON.stringify([{ synthetic: true, claim: 'Isolated synthetic proposal on src-b' }]);
    const [workRow] = await admin.executeRaw<{ id: string }>(
      `INSERT INTO gnosis_work(page_id, work_key, epoch, revision, input_hash, grant_pin, expected_head, state, payload)
       VALUES($1, $2, $3, $4, $5, $6, 0, 'proposed', $7::text::jsonb) RETURNING id`,
      [pageB.id, digest(['src-b', pageB.id]), pageB.body_change_epoch, pageB.knowledge_revision, sha256('Beta secret body'), digest('grant'), proposalPayload],
    );

    // Scoped writer editing unrelated classic src-a still succeeds cleanly with zero P0001!
    await exerciseClassicEdit('with-active-private-src-b', 'Alpha edited while src-b has private proposal', 3);

    // Phase 4: Strict access isolation (Check c).
    // 4a. Scoped writer has zero grants on all 13 private tables: every SELECT fails with 42501.
    for (const table of privateTables) {
      let caught: unknown = null;
      try {
        await scoped.executeRaw(`SELECT 1 FROM ${table} LIMIT 1`);
      } catch (err) {
        caught = err;
      }
      assert(caught, `Scoped writer must be denied SELECT on ${table}`);
      assert.equal(sqlState(caught), '42501', `Expected 42501 on SELECT ${table}, got ${sqlState(caught)}`);
    }

    // 4b. Proposal mutations by scoped writer fail with 42501 and leave payload untouched.
    for (const mut of [
      `UPDATE gnosis_work SET state='rejected' WHERE id='${workRow.id}'`,
      `DELETE FROM gnosis_work WHERE id='${workRow.id}'`,
    ]) {
      let caught: unknown = null;
      try {
        await scoped.executeRaw(mut);
      } catch (err) {
        caught = err;
      }
      assert(caught, `Scoped writer must be denied mutation: ${mut}`);
      assert.equal(sqlState(caught), '42501', `Expected 42501 on mutation, got ${sqlState(caught)}`);
    }
    const [untouched] = await admin.executeRaw<{ state: string; payload: unknown }>(
      `SELECT state, payload FROM gnosis_work WHERE id=$1`, [workRow.id],
    );
    assert.equal(untouched.state, 'proposed');
    assert.deepEqual(untouched.payload, JSON.parse(proposalPayload));

    // 4c. Defense-in-depth RLS: even an unprivileged role explicitly granted SELECT/UPDATE/DELETE reads & mutates 0 rows.
    await admin.transaction(async tx => {
      await tx.executeRaw(`GRANT SELECT, UPDATE, DELETE ON ${privateTables.join(', ')} TO ${rlsProbeRole}`);
      await tx.executeRaw(`SET LOCAL ROLE ${rlsProbeRole}`);
      for (const table of privateTables) {
        assert.equal((await tx.executeRaw(`SELECT 1 FROM ${table}`)).length, 0, `RLS must hide all rows of ${table}`);
      }
      assert.equal((await tx.executeRaw(`UPDATE gnosis_work SET state='rejected' RETURNING 1`)).length, 0);
      assert.equal((await tx.executeRaw(`DELETE FROM gnosis_work RETURNING 1`)).length, 0);
      await tx.executeRaw('RESET ROLE');
      await tx.executeRaw(`REVOKE ALL ON ${privateTables.join(', ')} FROM ${rlsProbeRole}`);
    });

    // 4d. Zero broadened permissions: all 13 tables have relrowsecurity=true, all 6 functions are SECURITY INVOKER.
    const rlsRows = await admin.executeRaw<{ relname: string; relrowsecurity: boolean }>(
      `SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])`,
      [[...privateTables]],
    );
    assert.equal(rlsRows.length, privateTables.length);
    assert(rlsRows.every(r => r.relrowsecurity));
    const fnRows = await admin.executeRaw<{ proname: string; prosecdef: boolean }>(
      `SELECT p.proname, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname=ANY($1::text[])`,
      [[...GNOSIS_FUNCTIONS]],
    );
    assert.equal(fnRows.length, GNOSIS_FUNCTIONS.length);
    assert(fnRows.every(f => f.prosecdef === false));
  } finally {
    await scoped.disconnect();
    await admin.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${writerRole}, ${rlsProbeRole}`);
    await admin.executeRaw(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${writerRole}, ${rlsProbeRole}`);
    await admin.executeRaw(`REVOKE USAGE ON SCHEMA public FROM ${writerRole}, ${rlsProbeRole}`);
    for (const { table, name } of createdPolicies) {
      await admin.executeRaw(`DROP POLICY IF EXISTS ${name} ON ${table}`);
    }
    await admin.executeRaw(`DROP ROLE IF EXISTS ${writerRole}, ${rlsProbeRole}`);
  }
}

/**
 * Check (e) on real PostgreSQL: prepared reads across live v352 DDL / reconnect.
 * Verifies exact 0A000 (RevalidateCachedQuery) behavior when ALTER TABLE pages
 * ADD COLUMN body_change_epoch runs against a live warmed pool (prepare: true):
 *  1. Explicit-column prepared read inside a transaction succeeds without 0A000.
 *  2. Autocommit readPageSnapshot (SELECT p.*) transparently re-prepares and succeeds.
 *  3. Transactional readPageSnapshot (SELECT p.*) surfaces PostgreSQL 0A000
 *     classified by isStalePlanError(err) === true, rolls back cleanly without
 *     corruption, and succeeds immediately after reconnect reading unchanged
 *     revision and body_change_epoch = 1.
 */
export async function preparedReadsAcrossLiveDdlProof(admin: BrainEngine, databaseUrl: string) {
  await admin.transaction(async tx => {
    await tx.runMigration(v352.version, GNOSIS_PRIVATE_ROLLBACK_SQL);
    await tx.executeRaw(`UPDATE config SET value=$1 WHERE key='version'`, [PRE_GNOSIS_VERSION]);
  });

  const slug = 'notes/prepared-ddl-probe';
  await admin.putPage(slug, { type: 'note', title: 'Prepared probe', compiled_truth: 'Warm pool body text' }, { sourceId: 'default' });

  const app = new PostgresEngine();
  await app.connect({ database_url: databaseUrl, poolSize: 1 });
  try {
    // Warm all three prepared plans on the single pooled connection BEFORE live DDL.
    const explicitBefore = await app.transaction(tx =>
      tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        `SELECT id, slug, knowledge_revision FROM pages WHERE source_id=$1 AND slug=$2`,
        ['default', slug],
      ),
    );
    assert.equal(explicitBefore.length, 1);
    const expectedRevision = explicitBefore[0]!.knowledge_revision;

    const autoBefore = await app.readPageSnapshot(slug, { sourceId: 'default' });
    assert(autoBefore);
    assert.equal(autoBefore.revision, expectedRevision);

    const txBefore = await app.transaction(tx => tx.readPageSnapshot(slug, { sourceId: 'default' }));
    assert(txBefore);
    assert.equal(txBefore.revision, expectedRevision);

    // Apply live v352 DDL (ALTER TABLE pages ADD COLUMN body_change_epoch ...) on admin connection.
    await runMigrations(admin);
    assert.equal(await admin.getConfig('version'), String(v352.version));

    // 1. Explicit-column prepared read inside a transaction succeeds cleanly (zero 0A000).
    const explicitAfter = await app.transaction(tx =>
      tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        `SELECT id, slug, knowledge_revision FROM pages WHERE source_id=$1 AND slug=$2`,
        ['default', slug],
      ),
    );
    assert.equal(explicitAfter[0]?.knowledge_revision, expectedRevision);

    // 2. Transactional SELECT p.* (readPageSnapshot) raises PostgreSQL 0A000 (RevalidateCachedQuery).
    let caughtTxErr: unknown = null;
    try {
      await app.transaction(tx => tx.readPageSnapshot(slug, { sourceId: 'default' }));
    } catch (err) {
      caughtTxErr = err;
    }
    assert(caughtTxErr, 'Expected transactional SELECT p.* across live ALTER TABLE pages to fail with 0A000');
    assert.equal(sqlState(caughtTxErr), '0A000', `Expected SQLSTATE 0A000, got ${sqlState(caughtTxErr)}`);
    assert.equal(isStalePlanError(caughtTxErr), true, 'isStalePlanError must classify 0A000 cached-plan invalidation');

    // 3. Autocommit readPageSnapshot recovers transparently across live DDL.
    const autoAfter = await app.readPageSnapshot(slug, { sourceId: 'default' });
    assert(autoAfter);
    assert.equal(autoAfter.revision, expectedRevision);
    assert.equal(autoAfter.page.compiled_truth, 'Warm pool body text');

    // 4. Reconnect clears the stale cached statement cleanly so transactional readPageSnapshot succeeds.
    await app.disconnect();
    await app.connect({ database_url: databaseUrl, poolSize: 1 });
    const txAfterReconnect = await app.transaction(tx => tx.readPageSnapshot(slug, { sourceId: 'default' }));
    assert(txAfterReconnect);
    assert.equal(txAfterReconnect.revision, expectedRevision);
    assert.equal(txAfterReconnect.page.compiled_truth, 'Warm pool body text');

    const [epochRow] = await app.executeRaw<{ epoch: string }>(
      `SELECT body_change_epoch AS epoch FROM pages WHERE source_id='default' AND slug=$1`, [slug],
    );
    assert.equal(Number(epochRow.epoch), 1);
  } finally {
    await app.disconnect();
  }
}
