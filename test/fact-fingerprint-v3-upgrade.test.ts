/**
 * After the v353 fingerprint upgrade, purge and withdrawal checks still match a claim recorded under its pre-upgrade
 * fingerprint: the import filter, the database guard, the guards an upgraded brain re-creates, the page snapshot and
 * export, and embedding eligibility, on a claim holding U+0085. Pre-v353 ledger rows are written with the locale fold spelled out here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { FINGERPRINT_PUNCTUATION, FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL, legacyFingerprintV2Sql } from '../src/core/facts/withdrawal-schema.ts';
import { REFUSE_PURGED_FACT_FUNCTION_SQL } from '../src/core/facts/purge-schema.ts';
import { dropPurgedFenceRows } from '../src/core/facts/purge-overlay.ts';
import { eligibleFactEmbedding } from '../src/core/facts/embedding-identity.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import { parseFactsFenceFor, renderFactsTable } from '../src/core/facts-fence.ts';
import { readExportPages, readExportWithdrawals } from '../src/core/export-snapshot.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const fence = (...claims: string[]) => renderFactsTable(claims.map((claim, i) => ({ rowNum: i + 1, claim, kind: 'fact' as const, confidence: 1,
  visibility: 'world' as const, notability: 'medium' as const, active: true, context: '' })));
const legacyFp = (claim: string) => `encode(sha256(convert_to(btrim(regexp_replace(regexp_replace(regexp_replace(
  translate(lower(${claim}), '${FINGERPRINT_PUNCTUATION.replace(/'/g, "''")}', '${' '.repeat([...FINGERPRINT_PUNCTUATION].length)}'),
  '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|$)', ' ', 'g'), ' +', ' ', 'g'), ' '), 'UTF8')), 'hex')`;
// The guard bodies a brain upgraded from master has before v353 runs (no legacy-fingerprint leg).
const OLD_PRESERVE = FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL.replace(`${legacyFingerprintV2Sql('NEW.fact')}, `, '');
const OLD_REFUSE = REFUSE_PURGED_FACT_FUNCTION_SQL.replace(`fact_hash IN (gbrain_fact_fingerprint(NEW.fact), ${legacyFingerprintV2Sql('NEW.fact')})`, 'fact_hash = gbrain_fact_fingerprint(NEW.fact)');

for (const backend of testBackends()) describe(`v353 repro (${backend})`, () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = backend === 'postgres' ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect(backend === 'postgres' ? { database_url: requirePostgresTestDatabase() } : {});
    await engine.initSchema();
  });
  afterAll(async () => { await engine.disconnect(); });
  const source = async () => {
    const id = `v353-${backend}-${crypto.randomUUID().slice(0, 8)}`;
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING', [id]);
    return id;
  };
  const expired = async (id: number) => (await engine.executeRaw<{ e: boolean }>('SELECT expired_at IS NOT NULL AS e FROM facts WHERE id=$1', [id]))[0]!.e;

  test('precondition: the pre-v353 hash differs from the current one only on Postgres', async () => {
    const [r] = await engine.executeRaw<{ same: boolean; v2: string | null }>(`SELECT ${legacyFp('$1::text')} = gbrain_fact_fingerprint($1) AS same, gbrain_fact_fingerprint_v2($1) AS v2`, ['Mu\u0085pre claim']);
    expect(r!.same).toBe(backend !== 'postgres');
    expect(r!.v2 === null).toBe(backend !== 'postgres');
  });

  test('#1 import filter: a pre-v353 purge tombstone drops its claim from incoming Markdown', async () => {
    const s = await source(), claim = 'Nu\u0085imported claim';
    await engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) VALUES ($1,'world','*',${legacyFp('$2::text')})`, [s, claim]);
    const out = await dropPurgedFenceRows(engine, s, 'Lead.\n\n' + fence(claim, 'A live claim'), 'notes/imp');
    expect(parseFactsFenceFor(out, { slug: 'notes/imp' }).facts.map(f => f.claim)).toEqual(['A live claim']);
  });

  test('#1 database guard: a pre-v353 purge tombstone refuses the claim', async () => {
    const s = await source(), claim = 'Xi\u0085guarded claim';
    await engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) VALUES ($1,'world','*',${legacyFp('$2::text')})`, [s, claim]);
    await expect(engine.insertFact({ fact: claim, visibility: 'world', source: 'synthetic' }, { source_id: s })).rejects.toThrow(/purged_content/);
  });

  test('upgrade: v353 re-creates the purge and withdrawal guards an upgraded brain holds', async () => {
    const v353 = MIGRATIONS.find(m => m.name === 'fact_fingerprint_v3')!;
    await engine.executeRaw(OLD_PRESERVE);
    await engine.executeRaw(OLD_REFUSE);
    await engine.runMigration(v353.version, v353.sql);
    await v353.handler!(engine);
    const s = await source(), purged = 'Omicron\u0085purged claim', withdrawn = 'Pi\u0085withdrawn, claim.';
    await engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) VALUES ($1,'world','*',${legacyFp('$2::text')})`, [s, purged]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES ($1,'world','*',${legacyFp('$2::text')})`, [s, withdrawn]);
    await expect(engine.insertFact({ fact: purged, visibility: 'world', source: 'synthetic' }, { source_id: s })).rejects.toThrow(/purged_content/);
    const row = await engine.insertFact({ fact: withdrawn, visibility: 'world', source: 'synthetic' }, { source_id: s });
    expect(await expired(row.id)).toBe(true);
  });

  test('#3 page snapshot and export strike a claim withdrawn after v353', async () => {
    const s = await source(), slug = 'notes/snap', claim = 'Rho\u0085fresh claim';
    await engine.putPage(slug, { type: 'note', title: 'Snap', compiled_truth: 'Lead.\n\n' + fence(claim, 'A live claim') }, { sourceId: s });
    await engine.insertFactWithdrawal(s, 'world', claim, '*', null);
    const read = (await engine.readPageSnapshot(slug, { sourceId: s }))!;
    const page = (await engine.getPage(slug, { sourceId: s }))!;
    const [exported] = await readExportPages(engine, [{ id: String(page.id), source_id: s, slug }], await readExportWithdrawals(engine, s));
    for (const body of [read.page.compiled_truth, exported!.page.compiled_truth]) {
      expect(parseFactsFenceFor(body, { slug }).facts.map(f => [f.claim, f.forgotten ?? false])).toEqual([[claim, true], ['A live claim', false]]);
    }
  });

  test('#4 embedding eligibility skips an active fact withdrawn under its pre-v353 fingerprint', async () => {
    const s = await source(), claim = 'Sigma\u0085embedded, claim.';
    const row = await engine.insertFact({ fact: claim, visibility: 'world', source: 'synthetic' }, { source_id: s });
    // An active fact that a stale guard let through (see the upgrade test): the ledger row lands after it, as stored.
    await engine.executeRaw('ALTER TABLE fact_withdrawals DISABLE TRIGGER USER');
    try {
      await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES ($1,'world','*',${legacyFp('$2::text')})`, [s, claim]);
    } finally { await engine.executeRaw('ALTER TABLE fact_withdrawals ENABLE TRIGGER USER'); }
    expect(await expired(row.id)).toBe(false);
    const [n] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM facts f WHERE f.source_id=$1 AND ${eligibleFactEmbedding}`, [s, [...AUDIT_ROW_SOURCES]]);
    expect(n!.n).toBe(0);
  });
});
