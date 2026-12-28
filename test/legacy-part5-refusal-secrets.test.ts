/** Product paths for the Part 5 secret-store legacy SQL surface. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { countPageVersionRows, deleteChunksByIds, listChunkTextsForRedaction, listTimelineDedupRows, listVersionBodiesForRedaction, readPageRedactionRow, readRawDataValue, setRedactedPageFields, setRedactedRowText, setRetainedVersionBody } from '../src/core/repair/secret-spans.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { allowedMatcher, entryRow, insertBackupRows, insertBackupSecretOccurrence, insertSecretEntry, listEntries, listSecretHoldingPages, occurrencesOf, purgeSecretsForSlugs, readBackupEntryHold, recordOccurrence, seal, sealWithId, type BackupEntryRow } from '../src/core/secret-store/store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const sql: BrainEngine[] = [];
const home = mkdtempSync(join(tmpdir(), 'gbrain-part5-secret-refusal-'));
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  sql.push(lite);
  if (testBackends().includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    sql.push(pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  for (const engine of sql) await engine.disconnect();
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

const backupOccurrence = (entryId: string) => ({ entry_id: entryId, source_id: 'default', page_id: null, slug: null, field: 'fixture', origin: 'archive' as const,
  commit_sha: 'fixture-commit', path: 'fixture', line: 1, pre_field_sha256: null, created_by: 'fixture', created_at: '2020-01-01T00:00:00.000Z' });
const backupEntry = (id: string): BackupEntryRow => ({
  id, source_id: 'default', rule: 'fixture', ciphertext: Buffer.from('backup-fixture').toString('base64'), nonce: Buffer.alloc(12).toString('base64'),
  tag: Buffer.alloc(16).toString('base64'), key_id: '0011223344556677', key_host: 'fixture', value_mac: 'd'.repeat(64), status: 'active',
  created_at: '2020-01-01T00:00:00.000Z', updated_at: '2020-01-01T00:00:00.000Z',
});

describe('Part 5 secret legacy SQL refusal boundary', () => {
  test('each direct secret-store product helper preserves its SQL behavior', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const engine of sql) {
      const suffix = engine.kind;
      const sealed = await seal(engine, { sourceId: 'default', rule: 'fixture', value: `sealed-${suffix}` });
      expect(sealed.created).toBe(true);
      expect((await sealWithId(engine, { id: 'ss_abcdefabcdef', sourceId: 'default', rule: 'fixture', value: `spooled-${suffix}` })).kind).toBe('inserted');
      const racedId = 'ss_abcdefabcdee';
      let injected = false;
      const racingEngine = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop !== 'executeRaw') return Reflect.get(target, prop, receiver);
          return async (statement: string, params?: unknown[]) => {
            const rows = await target.executeRaw(statement, params);
            if (!injected && statement === 'SELECT id FROM secret_store WHERE source_id=$1 AND value_mac=$2') {
              injected = true;
              await insertSecretEntry(engine, { id: racedId, sourceId: 'default', rule: 'fixture', ciphertext: Buffer.from('winner').toString('base64'), nonce: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'), keyId: '0011223344556677', keyHost: 'fixture', valueMac: 'c'.repeat(64) }, 'source_value');
            }
            return rows;
          };
        },
      });
      expect(await sealWithId(racingEngine, { id: racedId, sourceId: 'default', rule: 'fixture', value: `different-${suffix}` })).toEqual({ kind: 'exists' });
      await recordOccurrence(engine, { entryId: sealed.id, sourceId: 'default', field: 'fixture', origin: 'repair', commit: `commit-${suffix}` });
      expect((await entryRow(engine, sealed.id)).id).toBe(sealed.id);
      expect(await occurrencesOf(engine, sealed.id)).toHaveLength(1);
      expect((await listEntries(engine, { sourceId: 'default' })).map(row => row.id)).toContain(sealed.id);
      await engine.executeRaw("UPDATE secret_store SET status='allowed' WHERE id=$1", [sealed.id]);
      expect((await allowedMatcher(engine, 'default'))(`sealed-${suffix}`)).toBe(true);
      const backupId = 'ss_111111111111';
      const entriesBeforeBackup = await engine.executeRaw<{ n: number | string }>('SELECT count(*) AS n FROM secret_store');
      expect(await insertBackupRows(engine, [backupEntry(backupId)], [])).toEqual({ entries: 1, occurrences: 0, skipped_no_page: 0 });
      expect(await engine.executeRaw('SELECT id,source_id,rule,ciphertext,nonce,tag,key_id,key_host,value_mac,status FROM secret_store WHERE id=$1', [backupId])).toEqual([expect.objectContaining({
        id: backupId, source_id: 'default', rule: 'fixture', value_mac: 'd'.repeat(64), status: 'active',
      })]);
      const entriesAfterBackup = await engine.executeRaw<{ n: number | string }>('SELECT count(*) AS n FROM secret_store');
      expect(Number(entriesAfterBackup[0]!.n)).toBe(Number(entriesBeforeBackup[0]!.n) + 1);

      const purged = await seal(engine, { sourceId: 'default', rule: 'fixture', value: `purged-${suffix}` });
      const retained = await seal(engine, { sourceId: 'default', rule: 'fixture', value: `retained-${suffix}` });
      const purgeSlug = `notes/purge-${suffix}`;
      const retainedSlug = `notes/retain-${suffix}`;
      await importFromContent(engine, purgeSlug, '---\ntype: note\ntitle: Purge\n---\n\nFixture\n', { noEmbed: true, sourceId: 'default' });
      await importFromContent(engine, retainedSlug, '---\ntype: note\ntitle: Retain\n---\n\nFixture\n', { noEmbed: true, sourceId: 'default' });
      const [purgePage] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', ['default', purgeSlug]);
      const [retainedPage] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', ['default', retainedSlug]);
      await recordOccurrence(engine, { entryId: purged.id, sourceId: 'default', pageId: purgePage!.id, slug: purgeSlug, field: 'fixture', origin: 'repair' });
      await recordOccurrence(engine, { entryId: retained.id, sourceId: 'default', pageId: retainedPage!.id, slug: retainedSlug, field: 'fixture', origin: 'repair' });
      expect(await purgeSecretsForSlugs(engine, 'default', [purgeSlug])).toEqual({ occurrences: 1, entries: 1 });
      expect(await engine.executeRaw('SELECT id FROM secret_store WHERE id=$1', [purged.id])).toEqual([]);
      expect(await engine.executeRaw('SELECT entry_id FROM secret_store_occurrence WHERE entry_id=$1', [purged.id])).toEqual([]);
      expect(await engine.executeRaw('SELECT id FROM secret_store WHERE id=$1', [retained.id])).toEqual([{ id: retained.id }]);
      expect(await engine.executeRaw('SELECT entry_id FROM secret_store_occurrence WHERE entry_id=$1', [retained.id])).toEqual([{ entry_id: retained.id }]);
      const preview = await previewRestore(engine, sealed.id);
      expect(preview.pages).toEqual([]);
      expect((await applyRestore(engine, sealed.id, preview.hash, 'fixture')).status).toBe('allowed');

      const id = 'ss_001122334455';
      expect(await insertSecretEntry(engine, { id, sourceId: 'default', rule: 'fixture', ciphertext: Buffer.from('fixture').toString('base64'), nonce: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'), keyId: '0011223344556677', keyHost: 'fixture', valueMac: 'a'.repeat(64) }, 'source_value')).toEqual([{ id }]);
      expect(await insertSecretEntry(engine, { id, sourceId: 'default', rule: 'fixture', ciphertext: Buffer.from('other').toString('base64'), nonce: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'), keyId: '0011223344556677', keyHost: 'fixture', valueMac: 'b'.repeat(64) }, 'any')).toEqual([]);
      expect(await readBackupEntryHold(engine, id, 'default', 'a'.repeat(64))).toEqual([{ same: true }]);
      expect(await insertBackupSecretOccurrence(engine, backupOccurrence(id), null)).toHaveLength(1);
      expect(await listSecretHoldingPages(engine, 'default', [], id)).toEqual([]);

      const slug = `notes/part5-${suffix}`;
      await importFromContent(engine, slug, '---\ntype: note\ntitle: Part 5\n---\n\nFixture\n', { noEmbed: true, sourceId: 'default' });
      const [page] = await readPageRedactionRow(engine, 'default', slug);
      expect(page?.slug).toBe(slug);
      await setRedactedPageFields(engine, { ...page!, id: Number(page!.id) }, page!.title, page!.frontmatter ?? {}, page!.compiled_truth ?? '', page!.timeline ?? '');
      expect(await listTimelineDedupRows(engine, Number(page!.id))).toEqual([]);
      expect(await readRawDataValue(engine, -1)).toEqual([]);
      const chunks = await listChunkTextsForRedaction(engine, Number(page!.id));
      expect(chunks).toHaveLength(1);
      await deleteChunksByIds(engine, chunks.map(chunk => Number(chunk.id)));
      expect(await listChunkTextsForRedaction(engine, Number(page!.id))).toEqual([]);
      expect(await setRedactedRowText(engine, { store: 'facts', column: 'fact' }, -1, 'fixture')).toEqual([]);
      expect(await listVersionBodiesForRedaction(engine, Number(page!.id))).toEqual([]);
      expect(await setRetainedVersionBody(engine, -1, null, {})).toEqual([]);
      expect(await countPageVersionRows(engine, Number(page!.id))).toEqual([{ n: 0 }]);
    }

  }));
});
