/**
 * Regression suite for:
 *   1. Bounded title-prefix metadata candidate arm in page-grain keyword search
 *      (`search --match keyword`, CLI & MCP parity) reusing `idx_pages_trgm` with
 *      zero schema migrations (title-only discovery, chunkless pages, recurring-title
 *      truncation resistance, and SQL-level 5-dimension + held-record isolation).
 *   2. Strict absent-type filtering under `match: "keyword"` (`reconcileTypeFilter`)
 *      returning 0 results without silently dropping the requested `types` filter.
 *   3. Local `--as <member>` preview privacy parity (`worldOnlyFacts`, `entitySavedFacts`,
 *      `matchingSavedFacts`, held fence stripping, and CLI `--json` stderr isolation).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { addMember } from '../../src/core/access/members.ts';
import { bindMemberSource } from '../../src/core/access/member-sources.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { withTrustPromotion } from '../../src/core/persistence/context.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import { MAX_TITLE_PREFIXES, titlePrefixes } from '../../src/core/search/keyword-title-prefix.ts';
import { entitySavedFacts } from '../../src/core/search/entity-facts.ts';
import { __resetPrivateVisibilityCacheForTests, appliesRemoteReadPolicy, worldOnlyFacts } from '../../src/core/search/private-visibility.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { guestViewerIsOwner } from '../../src/core/guests/stamp.ts';
import { sourceScopeOpts } from '../../src/core/ops/context.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { dispatchToolCall, type ToolResult } from '../../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

function referencedBinds(sql: string): number[] {
  return [...new Set([...sql.matchAll(/\$(\d+)(?!\d)/g)].map(m => Number(m[1])))].sort((a, b) => a - b);
}

function rowsOf(res: ToolResult): Array<Record<string, unknown>> {
  const first = res.content[0]?.text ?? '[]';
  const parsed = JSON.parse(first);
  return Array.isArray(parsed) ? parsed : [];
}

function allTextOf(res: ToolResult): string {
  return res.content.map(c => c.text ?? '').join('\n');
}

describe('titlePrefixes helper and SQL parameter integrity', () => {
  test('extracts bare, quoted, and OR-alternative prefixes while rejecting negations, short terms, and mixed segments', () => {
    expect(titlePrefixes('Cobalt Relay Runbook')).toEqual(['Cobalt Relay Runbook']);
    expect(titlePrefixes('  Weekly   Ops Sync 2026-03-21  ')).toEqual(['Weekly Ops Sync 2026-03-21']);
    expect(titlePrefixes('"Cobalt Relay Runbook"')).toEqual(['Cobalt Relay Runbook']);
    expect(titlePrefixes('"Alias One" OR "Alias Two"')).toEqual(['Alias One', 'Alias Two']);
    expect(titlePrefixes('Alpha OR alpha')).toEqual(['Alpha']);
    expect(titlePrefixes('ab')).toBeNull();
    expect(titlePrefixes('...')).toBeNull();
    expect(titlePrefixes('???')).toBeNull();
    expect(titlePrefixes('   ')).toBeNull();
    expect(titlePrefixes('Cobalt -draft')).toBeNull();
    expect(titlePrefixes('Cobalt -"private draft"')).toBeNull();
    expect(titlePrefixes('Alpha OR Beta -gamma')).toEqual(['Alpha']);
    expect(titlePrefixes('"foo" "bar"')).toBeNull();
    expect(titlePrefixes('a'.repeat(201))).toBeNull();
    const many = Array.from({ length: 24 }, (_, i) => `prefix-${i}`).join(' OR ');
    expect(titlePrefixes(many)?.length).toBe(MAX_TITLE_PREFIXES);
  });

  test('buildKeywordCountStatement and buildKeywordPagesStatement bind exact parameters across every plan branch', () => {
    const cases: Array<[string, string, SearchOpts]> = [
      ['unscoped chunkDriven', 'Cobalt Relay Runbook', { titlePrefix: true, excludePrivate: true }],
      ['source-scoped broadScopeCheck', 'Cobalt Relay Runbook', { titlePrefix: true, sourceId: 'default', excludePrivate: true }],
      ['type-scoped broadScopeCheck', 'Cobalt Relay Runbook', { titlePrefix: true, types: ['runbook'], excludePrivate: true }],
      ['date+where pageJoin', 'Cobalt Relay Runbook', { titlePrefix: true, sourceId: 'default', afterDate: '2026-01-01', beforeDate: '2026-12-31', where: { env: ['prod'] }, excludePrivate: true }],
      ['handle + titlePrefix combined', 'alice-example', { titlePrefix: true, excludePrivate: true }],
      ['language disables titlePrefix', 'Cobalt Relay Runbook', { titlePrefix: true, language: 'typescript' }],
    ];
    for (const [label, q, opts] of cases) {
      const countStmt = buildKeywordCountStatement(q, opts)!;
      const pageStmt = buildKeywordPagesStatement(q, opts, { limit: 10 })!;
      expect(referencedBinds(countStmt.sql), `count:${label}`).toEqual(countStmt.params.map((_, i) => i + 1));
      expect(referencedBinds(pageStmt.sql), `page:${label}`).toEqual(pageStmt.params.map((_, i) => i + 1));
      if (opts.language) {
        expect(countStmt.sql, label).not.toContain('ILIKE');
        expect(pageStmt.sql, label).not.toContain('ILIKE');
      } else {
        expect(countStmt.sql, label).toContain('ILIKE');
        expect(pageStmt.sql, label).toContain('ILIKE');
      }
    }
    // Two-phase sample_chunks (60,000-chunk) fast path must stay intact when titlePrefix is active
    const broadCount = buildKeywordCountStatement('meeting', { titlePrefix: true, excludePrivate: true })!;
    expect(broadCount.sql).toContain('sample_chunks AS MATERIALIZED');
    expect(broadCount.sql).toContain('LIMIT 60000');

    const withoutFlag = buildKeywordPagesStatement('Cobalt Relay Runbook', { excludePrivate: true }, { limit: 10 })!;
    expect(withoutFlag.sql).not.toContain('ILIKE');
  });
});

for (const kind of testBackends()) {
  describe(`keyword title-prefix arm, strict absent-type filter, and --as held-fact isolation (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    const SENTINEL_PRIVATE = 'SYNTH_PRIVATE_FACT_8821';
    const SENTINEL_REMEMBER = 'SYNTH_REMEMBER_PRIVATE_7742';

    const remoteMcp = (args: Record<string, unknown>) =>
      withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', args, { remote: true, transport: 'http', sourceId: 'default' }));

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('partner-src', 'Partner', false), ('archived-src', 'Archived', true) ON CONFLICT (id) DO NOTHING`);
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'alice-example');

      const seed = async (
        slug: string,
        body: string,
        opts: {
          title: string;
          type?: string;
          sourceId?: string;
          date?: string;
          frontmatter?: Record<string, unknown>;
          quarantine?: boolean;
          softDelete?: boolean;
          unseal?: boolean;
          trustTier?: 'user_confirmed' | 'operator_curated' | 'agent_written';
        },
      ) => {
        const sourceId = opts.sourceId ?? 'default';
        const fm: Record<string, unknown> = { ...(opts.frontmatter ?? {}) };
        if (opts.date) fm.date = opts.date;
        const r = await importFromContent(
          engine,
          slug,
          serializeMarkdown(fm, body, '', { type: opts.type ?? 'note', title: opts.title, tags: [] }),
          { noEmbed: true, forceRechunk: true, sourceId },
        );
        expect(r.status).toBe('imported');
        if (opts.date) {
          await engine.executeRaw(`UPDATE pages SET effective_date = $1::timestamptz WHERE source_id = $2 AND slug = $3`, [`${opts.date}T12:00:00Z`, sourceId, slug]);
        }
        if (opts.trustTier) {
          const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = $2`, [sourceId, slug]);
          await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed',
            () => tx.executeRaw(`UPDATE pages SET trust_tier = $1 WHERE id = $2`, [opts.trustTier, row!.id])));
        }
        if (opts.quarantine) {
          await engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"quarantine":{"reason":"bot_block"}}'::jsonb WHERE source_id = $1 AND slug = $2`, [sourceId, slug]);
        }
        if (opts.unseal) {
          await engine.executeRaw(`UPDATE pages SET chunker_version = 1 WHERE source_id = $1 AND slug = $2`, [sourceId, slug]);
        }
        if (opts.softDelete) {
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2`, [sourceId, slug]);
        }
      };

      // 1. Title-only target (0 body overlap) + isolation decoys across all 5 dimensions + held states
      await seed('runbooks/cobalt-relay-01', '## Deployment Gate\nStage four signoff token is SIG-4021.', {
        title: 'Cobalt Relay Runbook',
        type: 'runbook',
        date: '2026-06-12',
        trustTier: 'operator_curated',
      });
      await seed('runbooks/cobalt-relay-prefix', '## Secondary Gate\nPrefix sibling token is SIG-PREFIX.', {
        title: 'Cobalt Relay Runbook Extended',
        type: 'runbook',
        date: '2026-06-12',
      });
      await seed('runbooks/cobalt-relay-partner', '## Partner Gate\nPartner token SIG-PARTNER.', {
        title: 'Cobalt Relay Runbook Partner',
        type: 'runbook',
        sourceId: 'partner-src',
        date: '2026-06-12',
      });
      await seed('notes/cobalt-relay-wrongtype', '## Memo\nWrong type token SIG-TYPE.', {
        title: 'Cobalt Relay Runbook Memo',
        type: 'memo',
        date: '2026-06-12',
      });
      await seed('runbooks/cobalt-relay-early', '## Early\nOut of date token SIG-EARLY.', {
        title: 'Cobalt Relay Runbook Early',
        type: 'runbook',
        date: '2026-02-01',
      });
      await seed('runbooks/cobalt-relay-private', '## Private\nPrivate token SIG-PRIV.', {
        title: 'Cobalt Relay Runbook Private',
        type: 'runbook',
        date: '2026-06-12',
        frontmatter: { visibility: 'private' },
      });
      await seed('runbooks/cobalt-relay-restricted', '## Owner Only\nRestricted token SIG-ACL.', {
        title: 'Cobalt Relay Runbook Restricted',
        type: 'runbook',
        date: '2026-06-12',
        frontmatter: { readable_by: ['member:alice-example'] },
      });
      await seed('runbooks/cobalt-relay-quarantined', '## Quarantined\nQuarantined token SIG-QUAR.', {
        title: 'Cobalt Relay Runbook Quarantined',
        type: 'runbook',
        date: '2026-06-12',
        quarantine: true,
      });
      await seed('runbooks/cobalt-relay-deleted', '## Deleted\nDeleted token SIG-DEL.', {
        title: 'Cobalt Relay Runbook Deleted',
        type: 'runbook',
        date: '2026-06-12',
        softDelete: true,
      });
      await seed('runbooks/cobalt-relay-archived', '## Archived\nArchived token SIG-ARCH.', {
        title: 'Cobalt Relay Runbook Archived',
        type: 'runbook',
        sourceId: 'archived-src',
        date: '2026-06-12',
      });
      await seed('runbooks/cobalt-relay-unsealed', '## Unsealed\nUnsealed token SIG-UNSEALED.', {
        title: 'Cobalt Relay Runbook Unsealed',
        type: 'runbook',
        date: '2026-06-12',
        unseal: true,
      });

      // 2. Chunkless page (title-only, 0 rows in content_chunks)
      await seed('specs/chunkless-beacon', 'Initial text to seal page.', {
        title: 'Chunkless Beacon Spec',
        type: 'spec',
        date: '2026-06-15',
      });
      await engine.executeRaw(`DELETE FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE source_id = 'default' AND slug = 'specs/chunkless-beacon')`);

      // 3. Word-boundary & LIKE-escape fixtures
      await seed('notes/ambergris', 'Marine fragrance notes.', { title: 'Ambergris Archive', type: 'note' });
      await seed('notes/amber-colon', 'Operational log without title tokens.', { title: 'Amber: Runbook', type: 'note' });
      await seed('notes/pct-literal', 'Exact percent body.', { title: '100% Reliability Guide', type: 'note' });
      await seed('notes/pct-wildcard', 'Wildcard trap body.', { title: '1000 Reliability Guide', type: 'note' });

      // 4. Multi-chunk page matching BOTH exact title AND chunk index >= 1
      const filler = 'Neutral background prose. '.repeat(200);
      await seed('notes/multi-chunk-exact', `${filler}\n\n## Target Section\nExact phrase Quartz Horizon Guide appears here with marker QH-99.`, {
        title: 'Quartz Horizon Guide',
        type: 'note',
      });

      // 5. Mixed-visibility facts fence + remembered private fact for --as preview test
      const mixedBody = [
        '## Public Status',
        'Harbor Lantern Protocol monitor stayed green.',
        '',
        '## Facts',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | Public Harbor Lantern Protocol check passed | fact | 1.0 | world | medium | 2026-08-05 | | ops | |',
        `| 2 | Private held secret ${SENTINEL_PRIVATE} for Harbor Lantern Protocol | fact | 1.0 | private | low | 2026-08-05 | | ops | |`,
        '<!--- gbrain:facts:end -->',
      ].join('\n');
      await seed('notes/harbor-lantern-mixed', mixedBody, {
        title: 'Harbor Lantern Protocol Mixed Facts',
        type: 'note',
        date: '2026-08-05',
      });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier)
         VALUES ('default', 'notes/harbor-lantern-mixed', $1, 'fact', 'private', 'remember', 'operator_curated')`,
        [`Private remembered Harbor Lantern Protocol secret ${SENTINEL_REMEMBER}`],
      );

      // 6. Recurring cluster (220 pages) with tiered body repeats so #195 ranks > 170 unconstrained
      const baseMs = Date.parse('2026-01-01T12:00:00Z');
      for (let i = 1; i <= 220; i++) {
        const num = String(i).padStart(3, '0');
        const day = new Date(baseMs + (i - 1) * 86_400_000).toISOString().slice(0, 10);
        const repeats = i <= 60 ? 4 : i <= 170 ? 3 : i <= 205 ? 2 : 1;
        const preamble = Array.from({ length: repeats }, () => 'Weekly Ops Sync routine status.').join(' ');
        const detail = i === 195 ? 'Ticket OPS-195 approved by Jordan Lee.' : `Standing slot ${num} green.`;
        await seed(`meetings/weekly-ops-sync-${num}`, `## Notes\n${detail}\n${preamble}`, {
          title: `Weekly Ops Sync ${day}`,
          type: 'meeting',
          date: day,
        });
      }
      if (kind === 'postgres') {
        await engine.executeRaw('ANALYZE pages');
        await engine.executeRaw('ANALYZE content_chunks');
      }
    }, 240_000);

    afterAll(async () => {
      await close?.();
    }, 60_000);

    test('title-only discovery recovers 0-body-overlap pages, ranks exact ahead of prefix, and enforces all 5 isolation dimensions + held states inside SQL', async () => {
      const res = await remoteMcp({
        query: 'Cobalt Relay Runbook',
        match: 'keyword',
        source_id: 'default',
        types: ['runbook'],
        since: '2026-06-01',
        until: '2026-06-30',
        limit: 20,
      });
      const rows = rowsOf(res);
      expect(rows.map(r => r.slug)).toEqual(['runbooks/cobalt-relay-01', 'runbooks/cobalt-relay-prefix']);
      expect(Number(rows[0]!.score)).toBeGreaterThan(Number(rows[1]!.score));
      expect(String(rows[0]!.chunk_text)).toContain('SIG-4021');
      expect(allTextOf(res)).toContain('2 pages');

      // Direct engine count & pages parity + min_trust exclusion
      const opts: SearchOpts = { titlePrefix: true, sourceId: 'default', types: ['runbook'], excludePrivate: true, requireSafeChunks: true, afterDate: '2026-06-01', afterDateInclusive: true, beforeDate: '2026-07-01', beforeDateInclusive: false };
      expect(await engine.countKeywordPages('Cobalt Relay Runbook', opts)).toBe(2);
      expect(await engine.countKeywordPages('Cobalt Relay Runbook', { ...opts, minTrust: 'user_confirmed' })).toBe(0);
      expect(await engine.searchKeywordPages('Cobalt Relay Runbook', { ...opts, minTrust: 'user_confirmed' }, { limit: 20 })).toEqual([]);
      // symbolKind disables titlePrefix fallback
      expect(await engine.searchKeywordPages('Cobalt Relay Runbook', { ...opts, symbolKind: 'function' }, { limit: 20 })).toEqual([]);
      expect(await engine.countKeywordPages('Cobalt Relay Runbook', { ...opts, symbolKind: 'function' })).toBe(0);
      // detail:'low' filters out timeline-only title-prefix hits (requires compiled_truth chunk)
      await importFromContent(engine, 'notes/timeline-only-title-hit', serializeMarkdown({}, '', '## 2026-06-10\n- Routine entry without title words.', { type: 'note', title: 'Quartz Lantern Ledger', tags: [] }), { noEmbed: true, forceRechunk: true });
      const tlHigh = await engine.searchKeywordPages('Quartz Lantern Ledger', { titlePrefix: true, sourceId: 'default', excludePrivate: true, detail: 'high' }, { limit: 10 });
      expect(tlHigh.map(r => r.slug)).toEqual(['notes/timeline-only-title-hit']);
      expect(tlHigh[0]!.chunk_source).toBe('timeline');
      const tlLow = await engine.searchKeywordPages('Quartz Lantern Ledger', { titlePrefix: true, sourceId: 'default', excludePrivate: true, detail: 'low' }, { limit: 10 });
      expect(tlLow.map(r => r.slug)).toEqual(['notes/timeline-only-title-hit']);
      expect(tlLow[0]!.chunk_id).toBe(0);
      expect(tlLow[0]!.chunk_text).toBe('');
      // Multi-prefix OR query matches both title-only pages and binds exact params with btree_gin chunkFts
      const btreeStmt = buildKeywordPagesStatement('"Cobalt Relay Runbook" OR "Chunkless Beacon Spec"', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 }, { indexMode: 'btree_gin' });
      expect(btreeStmt).not.toBeNull();
      const orRows = await engine.searchKeywordPages('"Cobalt Relay Runbook" OR "Chunkless Beacon Spec"', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 });
      expect(orRows.map(r => r.slug).sort()).toEqual(['notes/cobalt-relay-wrongtype', 'runbooks/cobalt-relay-01', 'runbooks/cobalt-relay-early', 'runbooks/cobalt-relay-prefix', 'specs/chunkless-beacon']);
    });

    test('chunkless pages, word boundaries, LIKE escaping, negation suppression, and multi-chunk best-chunk preservation', async () => {
      // Chunkless page
      const chunkless = await engine.searchKeywordPages('Chunkless Beacon Spec', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 });
      expect(chunkless.map(r => r.slug)).toEqual(['specs/chunkless-beacon']);
      expect(chunkless[0]!.chunk_id).toBe(0);
      expect(chunkless[0]!.chunk_text).toBe('');
      expect(await engine.countKeywordPages('Chunkless Beacon Spec', { titlePrefix: true, sourceId: 'default', excludePrivate: true })).toBe(1);

      // Word boundary: Amber matches "Amber: Runbook" but NOT "Ambergris Archive"
      const amber = await engine.searchKeywordPages('Amber', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 });
      expect(amber.map(r => r.slug)).toEqual(['notes/amber-colon']);

      // LIKE escaping: "100% Reliability" matches only literal "100% Reliability Guide", NOT "1000 Reliability Guide"
      const pct = await engine.searchKeywordPages('100% Reliability', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 });
      expect(pct.map(r => r.slug)).toEqual(['notes/pct-literal']);

      // Negation suppresses title-prefix arm
      const neg = await engine.searchKeywordPages('Cobalt -nonexistent', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 });
      expect(neg).toEqual([]);

      // Multi-chunk exact title match preserves the chunk containing the query words (not chunk 0)
      const multi = await engine.searchKeywordPages('Quartz Horizon Guide', { titlePrefix: true, sourceId: 'default', excludePrivate: true }, { limit: 10 });
      expect(multi.map(r => r.slug)).toEqual(['notes/multi-chunk-exact']);
      expect(multi[0]!.chunk_text).toContain('QH-99');
    });

    test('recurring-title cluster (>200 pages): exact title-prefix and date bounds hit rank 1; unconstrained cursor walk preserves tiered chunk ranks', async () => {
      const date195 = new Date(Date.parse('2026-01-01T12:00:00Z') + 194 * 86_400_000).toISOString().slice(0, 10);

      // 1. Exact title-prefix query hits rank 1 on page 1
      const exactRes = await remoteMcp({ query: `Weekly Ops Sync ${date195}`, match: 'keyword', source_id: 'default', types: ['meeting'], limit: 20 });
      expect(rowsOf(exactRes).map(r => r.slug)).toEqual(['meetings/weekly-ops-sync-195']);
      expect(String(rowsOf(exactRes)[0]!.chunk_text)).toContain('OPS-195');

      // 2. Date-bounded query hits rank 1 on page 1
      const datedRes = await remoteMcp({ query: 'Weekly Ops Sync', match: 'keyword', source_id: 'default', types: ['meeting'], since: date195, until: date195, limit: 20 });
      expect(rowsOf(datedRes).map(r => r.slug)).toEqual(['meetings/weekly-ops-sync-195']);

      // 3. Unconstrained cursor walk across all 220 pages preserves tiered chunk ranking (target #195 sits past rank 170)
      const seen: string[] = [];
      let after: { score: number; page_id: number } | undefined;
      for (let page = 0; page < 4; page++) {
        const batch = await engine.searchKeywordPages('Weekly Ops Sync', { titlePrefix: true, sourceId: 'default', types: ['meeting'], excludePrivate: true }, { limit: 100, ...(after ? { after } : {}) });
        for (const r of batch) seen.push(r.slug);
        if (batch.length < 100) break;
        const last = batch[batch.length - 1]!;
        after = { score: Number(last.score), page_id: Number(last.page_id) };
      }
      expect(seen.length).toBe(220);
      expect(new Set(seen).size).toBe(220);
      expect(await engine.countKeywordPages('Weekly Ops Sync', { titlePrefix: true, sourceId: 'default', types: ['meeting'], excludePrivate: true })).toBe(220);
      const rank195 = seen.indexOf('meetings/weekly-ops-sync-195') + 1;
      expect(rank195).toBeGreaterThan(170);
    });

    if (kind === 'postgres') {
      test('Postgres EXPLAIN uses idx_pages_trgm for the title-prefix arm under enable_seqscan = off', async () => {
        const stmt = buildKeywordPagesStatement('Cobalt Relay Runbook', { titlePrefix: true, sourceId: 'default', types: ['runbook'], excludePrivate: true }, { limit: 10 })!;
        const planJson = await engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
          const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.sql}`, stmt.params);
          return JSON.stringify(row!['QUERY PLAN']);
        });
        expect(planJson).toContain('idx_pages_trgm');
      });
    }

    test('strict absent-type filter under match: "keyword" returns 0 rows without dropping the filter, while hybrid keeps lifting', async () => {
      const kwAbsent = await remoteMcp({ query: 'Harbor Lantern Protocol', match: 'keyword', source_id: 'default', types: ['nonexistent_audit_type'], limit: 20 });
      expect(rowsOf(kwAbsent)).toEqual([]);
      expect(allTextOf(kwAbsent)).toContain('No pages have type nonexistent_audit_type');
      expect(allTextOf(kwAbsent)).not.toContain('so the type filter was dropped');

      const kwMixed = await remoteMcp({ query: 'Cobalt Relay Runbook', match: 'keyword', source_id: 'default', types: ['runbook', 'nonexistent_audit_type'], since: '2026-06-01', until: '2026-06-30', limit: 20 });
      expect(rowsOf(kwMixed).map(r => r.slug)).toEqual(['runbooks/cobalt-relay-01', 'runbooks/cobalt-relay-prefix']);

      const hybridAbsent = await remoteMcp({ query: 'Harbor Lantern Protocol', source_id: 'default', types: ['nonexistent_audit_type'], limit: 20 });
      expect(rowsOf(hybridAbsent).map(r => r.slug)).toContain('notes/harbor-lantern-mixed');
    });

    test('local --as <member> preview enforces worldOnlyFacts, strips held fence rows, and omits private saved_facts for non-owners', async () => {
      // Plain local CLI (no --as): worldOnlyFacts(false) === false
      expect(worldOnlyFacts(false)).toBe(false);

      // Non-owner --as bob-example: worldOnlyFacts(false) === true; neither rows nor saved_facts leak private sentinels
      const asBob = await openAsPreview(engine, 'bob-example', 'search', true);
      const bobWorldOnly = await asBob.run(async () => worldOnlyFacts(false));
      expect(bobWorldOnly).toBe(true);

      const bobRes = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'search', { query: 'Harbor Lantern Protocol', match: 'keyword', fields: 'full', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      const bobText = allTextOf(bobRes);
      expect(rowsOf(bobRes).map(r => r.slug)).toEqual(['notes/harbor-lantern-mixed']);
      expect(bobText).not.toContain(SENTINEL_PRIVATE);
      expect(bobText).not.toContain(SENTINEL_REMEMBER);
      expect(JSON.stringify(bobRes._meta ?? {})).not.toContain(SENTINEL_PRIVATE);
      expect(JSON.stringify(bobRes._meta ?? {})).not.toContain(SENTINEL_REMEMBER);

      // Direct get_page under --as bob-example also strips held/private fences (while plain local CLI sees them)
      const bobGet = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug: 'notes/harbor-lantern-mixed', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(allTextOf(bobGet)).not.toContain(SENTINEL_PRIVATE);
      const localGet = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: 'notes/harbor-lantern-mixed', source_id: 'default' }, { remote: false, sourceId: 'default' }),
      );
      expect(allTextOf(localGet)).toContain(SENTINEL_PRIVATE);

      // Direct entitySavedFacts under --as bob-example honors appliesRemoteReadPolicy and omits private facts
      const harborEntity = { pages: [{ slug: 'notes/harbor-lantern-mixed', source_id: 'default' }], tokens: [0, 2] as [number, number] };
      const localEntityFacts = await entitySavedFacts(engine, harborEntity, { remote: false, excludePrivate: false });
      expect(JSON.stringify(localEntityFacts)).toContain(SENTINEL_REMEMBER);
      const bobEntityFacts = await asBob.run(() =>
        entitySavedFacts(engine, harborEntity, { remote: false, excludePrivate: true }),
      );
      expect(JSON.stringify(bobEntityFacts)).not.toContain(SENTINEL_REMEMBER);
      expect(JSON.stringify(bobEntityFacts)).not.toContain(SENTINEL_PRIVATE);

      // Hybrid search + query under --as bob-example enforce requireSafeChunks (unsealed pages are hidden)
      const unsealedMd = serializeMarkdown(
        {},
        'Unsealed hybrid sentinel body SYNTH_UNSEALED_BODY_5519.',
        '',
        { type: 'note', title: 'Unsealed Lantern Probe', tags: [] },
      );
      const unsealed = await importFromContent(engine, 'notes/unsealed-as-sentinel', unsealedMd, { noEmbed: true, forceRechunk: true, sourceId: 'default' });
      expect(unsealed.status).toBe('imported');
      const unsealedPage = await engine.getPage('notes/unsealed-as-sentinel', { sourceId: 'default' });
      await engine.executeRaw(`UPDATE pages SET chunker_version = 0 WHERE id = $1`, [unsealedPage!.id]);
      const bobHybrid = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'search', { query: 'SYNTH_UNSEALED_BODY_5519', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(rowsOf(bobHybrid).map(r => r.slug)).not.toContain('notes/unsealed-as-sentinel');
      const bobQuery = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'query', { query: 'SYNTH_UNSEALED_BODY_5519', expand: false, source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(rowsOf(bobQuery).map(r => r.slug)).not.toContain('notes/unsealed-as-sentinel');

      // Keyless recall and get_chunks under --as bob-example also enforce requireSafeChunks (plain-local control sees it)
      const localRecall = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'recall', { query: 'SYNTH_UNSEALED_BODY_5519', source_id: 'default' }, { remote: false, sourceId: 'default' }),
      );
      expect(localRecall.isError).not.toBe(true);
      expect(allTextOf(localRecall)).toContain('SYNTH_UNSEALED_BODY_5519');
      const bobRecall = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'recall', { query: 'SYNTH_UNSEALED_BODY_5519', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobRecall.isError).not.toBe(true);
      expect(allTextOf(bobRecall)).not.toContain('SYNTH_UNSEALED_BODY_5519');
      const bobChunks = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_chunks', { slug: 'notes/unsealed-as-sentinel', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(allTextOf(bobChunks)).not.toContain('SYNTH_UNSEALED_BODY_5519');

      // Quarantined page body is omitted for get_page and get_versions under --as bob-example (plain-local control sees SIG-QUAR)
      const localQuarGet = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: 'runbooks/cobalt-relay-quarantined', source_id: 'default' }, { remote: false, sourceId: 'default' }),
      );
      expect(localQuarGet.isError).not.toBe(true);
      expect(allTextOf(localQuarGet)).toContain('SIG-QUAR');
      const bobQuarGet = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug: 'runbooks/cobalt-relay-quarantined', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobQuarGet.isError).not.toBe(true);
      expect(allTextOf(bobQuarGet)).not.toContain('SIG-QUAR');
      // Snapshot the quarantined page so page_versions holds a revision with SIG-QUAR
      await engine.createVersion('runbooks/cobalt-relay-quarantined', { sourceId: 'default' });
      const localQuarVers = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_versions', { slug: 'runbooks/cobalt-relay-quarantined', include_body: true }, { remote: false, sourceId: 'default' }),
      );
      expect(localQuarVers.isError).not.toBe(true);
      expect(allTextOf(localQuarVers)).toContain('SIG-QUAR');
      const bobQuarVers = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_versions', { slug: 'runbooks/cobalt-relay-quarantined', include_body: true }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobQuarVers.isError).not.toBe(true);
      expect(allTextOf(bobQuarVers)).not.toContain('SIG-QUAR');
      expect(allTextOf(bobQuarVers)).not.toContain('written_by');

      // memory_recall under --as bob-example hides private facts (plain-local control sees them)
      const localMemRecall = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'memory_recall', { query: SENTINEL_REMEMBER, source_id: 'default' }, { remote: false, sourceId: 'default' }),
      );
      expect(allTextOf(localMemRecall)).toContain(SENTINEL_REMEMBER);
      const bobMemRecall = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'memory_recall', { query: SENTINEL_REMEMBER, source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobMemRecall.isError).not.toBe(true);
      expect(allTextOf(bobMemRecall)).not.toContain(SENTINEL_REMEMBER);

      // whois under --as bob-example hides private person pages (plain-local control sees them)
      const privPersonMd = serializeMarkdown(
        { visibility: 'private', email: 'secret-contact@example.test' },
        'Private contact note.',
        '',
        { type: 'person', title: 'Secret Contact Person', tags: [] },
      );
      await importFromContent(engine, 'people/secret-contact', privPersonMd, { noEmbed: true, forceRechunk: true, sourceId: 'default' });
      const localWhois = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'whois', { query: 'secret-contact@example.test', types: ['person'], source_id: 'default' }, { remote: false, sourceId: 'default' }),
      );
      expect(allTextOf(localWhois)).toContain('people/secret-contact');
      const bobWhois = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'whois', { query: 'secret-contact@example.test', types: ['person'], source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobWhois.isError).not.toBe(true);
      expect(allTextOf(bobWhois)).not.toContain('people/secret-contact');

      // takes_scorecard grouped journal remains allowed for local --as preview with member privacy filtering, while remote callers are refused
      const bobScorecard = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'takes_scorecard', { group_by: 'holder' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobScorecard.isError).not.toBe(true);
      expect(JSON.parse(allTextOf(bobScorecard))).toMatchObject({ total_bets: 0, journal: { predictions: 0 }, groups: [] });
      const remoteScorecard = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'takes_scorecard', { group_by: 'holder' }, { remote: true, sourceId: 'default' })),
      );
      expect(remoteScorecard.isError).toBe(true);
      expect(allTextOf(remoteScorecard)).toContain('scorecard_group_by_local_only');

      // chronicle ontology redacts life/diary provenance under --as bob-example (plain-local control sees it)
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, confidence, source, source_markdown_slug, valid_from)
         VALUES ('default', 'notes/harbor-lantern-mixed', 'mood: SYNTH_DIARY_SECRET_7741', 'fact', 'world', 'mood', 'SYNTH_DIARY_SECRET_7741', md5('SYNTH_DIARY_SECRET_7741'), 0.8, 'life/diary/2026-06-01', 'life/diary/2026-06-01', '2026-06-01T00:00:00Z')`,
      );
      const localOnt = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'ontology_get', { entity: 'notes/harbor-lantern-mixed', source_id: 'default' }, { remote: false, sourceId: 'default' }),
      );
      expect(allTextOf(localOnt)).toContain('SYNTH_DIARY_SECRET_7741');
      const bobOnt = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'ontology_get', { entity: 'notes/harbor-lantern-mixed', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobOnt.isError).not.toBe(true);
      expect(allTextOf(bobOnt)).not.toContain('SYNTH_DIARY_SECRET_7741');

      // entity under --as bob-example omits quarantined pages (plain-local control sees it)
      const bobEntityQuar = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'entity', { name: 'Cobalt Relay Quarantined', source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobEntityQuar.isError).not.toBe(true);
      expect(allTextOf(bobEntityQuar)).not.toContain('SIG-QUAR');

      // learned --stats under --as bob-example uses readable scope, never ledger
      const bobLearned = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'learned', { stats: true }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobLearned.isError).not.toBe(true);
      expect((JSON.parse(allTextOf(bobLearned)) as { stats?: { scope?: string } }).stats?.scope).toBe('readable');

      // context_pack --profile under --as bob-example does not resolve to owner's profile entity
      const bobProfile = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'context_pack', { profile: true, source_id: 'default' }, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobProfile.isError).not.toBe(true);
      expect(allTextOf(bobProfile)).not.toContain('memory/members/alice-example');

      // propose_jobs under --as non-owner is refused (propose_owner_only)
      const bobPropose = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'propose_jobs', {}, asBob.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobPropose.isError).toBe(true);
      expect(allTextOf(bobPropose)).toContain('propose_owner_only');

      // memory_recall on a named scope under --as non-owner preserves remote read policy
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('team-scope', 'Team Scope', false), ('alice-personal', 'Alice Personal', false) ON CONFLICT (id) DO NOTHING`);
      await importFromContent(engine, 'notes/team-fact-host', serializeMarkdown({}, 'Team scope note.', '', { type: 'note', title: 'Team Scope Note', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: 'team-scope' });
      const SENTINEL_TEAM_PRIV = 'SYNTH_TEAM_PRIVATE_FACT_7204';
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier, notability, confidence, valid_from) VALUES ('team-scope', 'notes/team-fact-host', $1, 'fact', 'private', 'remember', 'operator_curated', 'high', 1.0, CURRENT_DATE)`,
        [`Saffron team secret ${SENTINEL_TEAM_PRIV}`],
      );
      const localNamedRecall = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'memory_recall', { query: 'Saffron team secret', source_id: 'team-scope' }, { remote: false, sourceId: 'team-scope' }),
      );
      expect(allTextOf(localNamedRecall)).toContain(SENTINEL_TEAM_PRIV);
      const bobNamedRecall = await asBob.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'memory_recall', { query: 'Saffron team secret', source_id: 'team-scope' }, asBob.context({ remote: false, sourceId: 'default', localFederatedSourceIds: ['default', 'team-scope'] }))),
      );
      expect(bobNamedRecall.isError).not.toBe(true);
      expect(allTextOf(bobNamedRecall)).not.toContain(SENTINEL_TEAM_PRIV);

      // Personal source bound to alice-example: verify --as bob-example isolation vs plain-local across guarded ops
      await bindMemberSource(engine, 'alice-example', 'alice-personal');
      const SENTINEL_CORE = 'SYNTH_CORE_PERSONAL_4412';
      const SENTINEL_QUAR = 'SYNTH_QUAR_BODY_7719';
      await importFromContent(
        engine,
        'core/alice-always-load',
        serializeMarkdown({ always_load: true }, `Core secret ${SENTINEL_CORE}.`, '', { type: 'note', title: 'Alice Core', tags: [] }),
        { noEmbed: true, forceRechunk: true, sourceId: 'alice-personal' },
      );
      await importFromContent(
        engine,
        'notes/quar-pack-host',
        serializeMarkdown({}, `Quarantined pack body ${SENTINEL_QUAR}.`, '', { type: 'note', title: 'Quarantine Pack Host', tags: [] }),
        { noEmbed: true, forceRechunk: true, sourceId: 'default' },
      );
      await engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"quarantine":{"reason":"bot_block"}}'::jsonb WHERE source_id = 'default' AND slug = 'notes/quar-pack-host'`);
      const fed = ['default', 'team-scope', 'alice-personal'];
      const asBobScoped = await openAsPreview(engine, 'bob-example', 'sources_list', true);

      // sources_list & sources_status & get_status_snapshot
      const localSources = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'sources_list', {}, { remote: false, sourceId: 'default', localFederatedSourceIds: fed }));
      expect(allTextOf(localSources)).toContain('alice-personal');
      const bobSources = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'sources_list', {}, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobSources.isError).not.toBe(true);
      expect(allTextOf(bobSources)).not.toContain('alice-personal');
      const bobSourceStatus = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'sources_status', { id: 'alice-personal' }, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobSourceStatus.isError).toBe(true);
      const localStatusSnap = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_status_snapshot', {}, { remote: false, sourceId: 'default', localFederatedSourceIds: fed }));
      expect(allTextOf(localStatusSnap)).toContain('alice-personal');
      const bobStatusSnap = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_status_snapshot', {}, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobStatusSnap.isError).not.toBe(true);
      expect(allTextOf(bobStatusSnap)).not.toContain('alice-personal');

      // context_pack: personal always_load core block, include_private, include_quarantined, and entity_refs
      const asBobPack = await openAsPreview(engine, 'bob-example', 'context_pack', true);
      const bobPack = await asBobPack.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'context_pack', { entities: ['notes/harbor-lantern-mixed', 'notes/quar-pack-host'], include_private: true, include_quarantined: true }, asBobPack.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobPack.isError).not.toBe(true);
      expect(allTextOf(bobPack)).not.toContain(SENTINEL_CORE);
      expect(allTextOf(bobPack)).not.toContain(SENTINEL_PRIVATE);
      expect(allTextOf(bobPack)).not.toContain(SENTINEL_QUAR);
      expect(() => asBobPack.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }, { entity_refs: [{ source_id: 'alice-personal', slug: 'core/alice-always-load' }] })).toThrow();

      // get_skill_policy, list_jobs, agent_policy, policy_snapshot, run_doctor (default + tier:ops)
      const bobSkillPolicy = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_skill_policy', { source_id: 'default' }, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobSkillPolicy.isError).toBe(true);
      const localJobs = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'list_jobs', {}, { remote: false, sourceId: 'default' }));
      expect(localJobs.isError).not.toBe(true);
      const bobJobs = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'list_jobs', {}, asBobScoped.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobJobs.isError).toBe(true);
      const bobPolicySnap = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'policy_snapshot', {}, asBobScoped.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobPolicySnap.isError).not.toBe(true);
      const bobDoctorDefault = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'run_doctor', {}, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobDoctorDefault.isError).not.toBe(true);
      expect(allTextOf(bobDoctorDefault)).not.toContain('alice-personal');
      const bobDoctorOps = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'run_doctor', { tier: 'ops' }, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobDoctorOps.isError).not.toBe(true);
      expect(allTextOf(bobDoctorOps)).not.toContain('alice-personal');

      // get_links cross-source edge to alice-personal, entity_identity_list, and code_def
      const [harborRow] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/harbor-lantern-mixed'`);
      const [aliceCoreRow] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'alice-personal' AND slug = 'core/alice-always-load'`);
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type) VALUES ($1, $2, 'mentions') ON CONFLICT DO NOTHING`,
        [harborRow!.id, aliceCoreRow!.id],
      );
      const localLinks = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_links', { slug: 'notes/harbor-lantern-mixed', source_id: 'default' }, { remote: false, sourceId: 'default', localFederatedSourceIds: fed }));
      expect(allTextOf(localLinks)).toContain('alice-always-load');
      const bobLinks = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_links', { slug: 'notes/harbor-lantern-mixed' }, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobLinks.isError).not.toBe(true);
      expect(allTextOf(bobLinks)).not.toContain('alice-always-load');
      await engine.executeRaw(
        `INSERT INTO entity_identities (entity_id, source_id, page_id, confidence, established_by, canonical) VALUES ('id-group-1', 'default', $1, 1.0, 'manual', true), ('id-group-1', 'alice-personal', $2, 1.0, 'manual', false) ON CONFLICT DO NOTHING`,
        [harborRow!.id, aliceCoreRow!.id],
      );
      const localIdentities = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'entity_identity_list', {}, { remote: false, sourceId: 'default', localFederatedSourceIds: fed }));
      expect(allTextOf(localIdentities)).toContain('alice-personal');
      const bobIdentities = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'entity_identity_list', {}, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: fed }))),
      );
      expect(bobIdentities.isError).not.toBe(true);
      expect(allTextOf(bobIdentities)).not.toContain('alice-personal');
      await importFromContent(engine, 'code/alice-secret-fn', serializeMarkdown({}, 'export function alicePrivateSecretFn() {}', '', { type: 'code', title: 'Alice Secret Fn', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: 'alice-personal' });
      const [aliceCodeRow] = await engine.executeRaw<{ id: number }>(`UPDATE pages SET page_kind = 'code' WHERE source_id = 'alice-personal' AND slug = 'code/alice-secret-fn' RETURNING id`);
      await engine.executeRaw(
        `UPDATE content_chunks SET language = 'typescript', symbol_name = 'alicePrivateSecretFn', symbol_type = 'function' WHERE page_id = $1`,
        [aliceCodeRow!.id],
      );
      const { loadOperation } = await import('../../src/core/operation-load.ts');
      const codeDefOp = await loadOperation('code_def');
      expect(codeDefOp).toBeDefined();
      await expect(
        asBobScoped.run(() =>
          codeDefOp!.handler(asBobScoped.context({ engine, config: {} as never, logger: console as never, dryRun: false, remote: false, sourceId: 'default', localFederatedSourceIds: fed }), { symbol: 'alicePrivateSecretFn' }),
        ),
      ).rejects.toThrow();

      // episode_query, reveal_secret, get_recent_transcripts, connectors_status, and sources_inspect fail closed under --as bob-example
      for (const [opName, opParams] of [
        ['episode_query', { source_id: 'default', project: 'demo' }],
        ['reveal_secret', { id: 'sec_nonexistent' }],
        ['get_recent_transcripts', {}],
        ['connectors_status', {}],
        ['sources_inspect', { path: '/tmp' }],
      ] as const) {
        const opDef = await loadOperation(opName);
        expect(opDef).toBeDefined();
        await expect(
          asBobScoped.run(() =>
            opDef!.handler(asBobScoped.context({ engine, config: {} as never, logger: console as never, dryRun: false, remote: false, sourceId: 'default', localFederatedSourceIds: fed }), { ...opParams }),
          ),
        ).rejects.toThrow();
      }

      // list_write_requests fails closed under --as non-owner; delta --session-id isolates its cursor from remote stdio
      const bobWriteReqs = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'list_write_requests', {}, asBobScoped.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobWriteReqs.isError).toBe(true);
      await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'delta', { session_id: 'shared-s1', source_id: 'default' }, { remote: true, transport: 'stdio', sourceId: 'default' }));
      const [remoteCursorBefore] = await engine.executeRaw<{ updated_at: string }>(`SELECT updated_at::text AS updated_at FROM session_context_state WHERE client_id = 'remote' AND session_id = 'shared-s1'`);
      const bobDelta = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'delta', { session_id: 'shared-s1', source_id: 'default' }, asBobScoped.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobDelta.isError).not.toBe(true);
      const [remoteCursorAfter] = await engine.executeRaw<{ updated_at: string }>(`SELECT updated_at::text AS updated_at FROM session_context_state WHERE client_id = 'remote' AND session_id = 'shared-s1'`);
      expect(remoteCursorAfter?.updated_at).toBe(remoteCursorBefore?.updated_at);

      // Unqualified memory_recall under --as excludes qm_scope sources via withoutScopeSources
      await engine.executeRaw(`INSERT INTO sources (id, name, archived, config) VALUES ('qm-only', 'QM Scope', false, '{"qm_scope":true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      const SENTINEL_QM = 'SYNTH_QM_SCOPE_FACT_5512';
      await importFromContent(engine, 'notes/qm-scope-host', serializeMarkdown({}, 'QM scope note.', '', { type: 'note', title: 'QM Scope Host', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: 'qm-only' });
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier) VALUES ('qm-only', 'notes/qm-scope-host', $1, 'fact', 'world', 'remember', 'operator_curated')`, [`Saffron ${SENTINEL_QM}`]);
      const bobQmRecall = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'memory_recall', { query: 'Saffron' }, asBobScoped.context({ remote: false, sourceId: 'default', localFederatedSourceIds: ['default', 'qm-only'] }))),
      );
      expect(bobQmRecall.isError).not.toBe(true);
      expect(allTextOf(bobQmRecall)).not.toContain(SENTINEL_QM);

      // Brain owner --as alice-example: worldOnlyFacts(false) === false (owner reads private facts via recall) while GST-3058 keeps ownerWidened() off outside MCP dispatch
      const asOwner = await openAsPreview(engine, 'alice-example', 'get', true);
      expect(await asOwner.run(async () => worldOnlyFacts(false))).toBe(false);
      const ownerRecall = await asOwner.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'memory_recall', { query: 'Harbor Lantern' }, asOwner.context({ remote: false, sourceId: 'default' }))),
      );
      expect(ownerRecall.isError).not.toBe(true);
      expect(allTextOf(ownerRecall)).toContain('SYNTH_REMEMBER_PRIVATE_7742');
      const ownerGet = await asOwner.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug: 'notes/harbor-lantern-mixed', source_id: 'default' }, asOwner.context({ remote: false, sourceId: 'default' }))),
      );
      expect(ownerGet.isError).not.toBe(true);
      expect(allTextOf(ownerGet)).not.toContain(SENTINEL_PRIVATE);
      // --as owner with __all__ expands live sources even when hidden.size === 0; explicit non-hidden source succeeds under --as bob
      const ownerAllCtx = asOwner.context({ remote: false, sourceId: '__all__' }) as { localFederatedSourceIds?: string[] };
      expect(ownerAllCtx.localFederatedSourceIds).toContain('default');
      const bobExplicitIsolated = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug: 'notes/team-fact-host', source_id: 'team-scope' }, asBobScoped.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobExplicitIsolated.isError).not.toBe(true);
      expect(allTextOf(bobExplicitIsolated)).toContain('Team scope note');
      // ALL_SOURCES fails closed in sourceScopeOpts under appliesRemoteReadPolicy, known_names refuses partial ambient scope, and find_pages honors ALS without ctx.applyRemoteReadPolicy
      expect(await asBobScoped.run(async () => sourceScopeOpts({ engine, remote: false, sourceId: '__all__' } as Parameters<typeof sourceScopeOpts>[0]))).toEqual({ sourceId: '__all__' });
      const bobKnownPartial = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'known_names', {}, asBobScoped.context({ remote: false, sourceId: 'default' }))),
      );
      expect(bobKnownPartial.isError).toBe(true);
      expect(allTextOf(bobKnownPartial)).toContain('source_bound');
      const localFindRunbooks = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'find_pages', { pattern: 'runbooks/*' }, { remote: false, sourceId: 'default' }),
      );
      expect(allTextOf(localFindRunbooks)).toContain('runbooks/cobalt-relay-private');
      const bobFindViaAls = await asBobScoped.run(() =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'find_pages', { pattern: 'runbooks/*' }, { remote: false, sourceId: 'default' })),
      );
      expect(bobFindViaAls.isError).not.toBe(true);
      expect(allTextOf(bobFindViaAls)).not.toContain('runbooks/cobalt-relay-private');
      expect(guestViewerIsOwner({ remote: false })).toBe(true);
      expect(await asBobScoped.run(async () => guestViewerIsOwner({ remote: false }))).toBe(false);
    });
  });
}

describe('CLI --as --json stderr isolation and absent-type parity (real CLI subprocess)', () => {
  const sentinel = 'SYNTH_CLI_STDERR_SECRET_6419';
  let root: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gb-kw-as-cli-'));
    const home = join(root, 'home');
    const db = join(root, 'db');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
    env = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete env[k];
    Object.assign(env, { HOME: home, GBRAIN_HOME: home, GBRAIN_NO_DAEMON: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' });
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: db } as never);
    try {
      await engine.initSchema();
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'alice-example');
      const body = [
        '## Status',
        'Saffron Signal Protocol monitor nominal.',
        '',
        '## Facts',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | Public Saffron Signal Protocol check | fact | 1.0 | world | medium | 2026-08-05 | | ops | |',
        `| 2 | Private held secret ${sentinel} for Saffron Signal Protocol | fact | 1.0 | private | low | 2026-08-05 | | ops | |`,
        '<!--- gbrain:facts:end -->',
      ].join('\n');
      await importFromContent(engine, 'notes/saffron-signal', serializeMarkdown({}, body, '', { type: 'note', title: 'Saffron Signal Protocol', tags: [] }), { noEmbed: true, forceRechunk: true });
    } finally {
      await engine.disconnect();
    }
  }, 120_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('gbrain search --match keyword --as bob-example --json leaks zero private facts on stdout or stderr and honors absent --types', () => {
    const cliBoth = (args: string[]) => {
      const r = Bun.spawnSync([process.execPath, join(process.cwd(), 'src/cli.ts'), ...args], { env, cwd: root, stdout: 'pipe', stderr: 'pipe' });
      return { code: r.exitCode, stdout: new TextDecoder().decode(r.stdout), stderr: new TextDecoder().decode(r.stderr) };
    };
    const res = cliBoth(['search', 'Saffron Signal Protocol', '--match', 'keyword', '--as', 'bob-example', '--json']);
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain(sentinel);
    expect(res.stderr).not.toContain(sentinel);
    expect((JSON.parse(res.stdout) as Array<{ slug: string }>).map(r => r.slug)).toEqual(['notes/saffron-signal']);

    const absent = cliBoth(['search', 'Saffron Signal Protocol', '--match', 'keyword', '--types', 'nonexistent_cli_type', '--as', 'bob-example', '--json']);
    expect(absent.code).toBe(0);
    expect(JSON.parse(absent.stdout)).toEqual([]);
    expect(absent.stderr).not.toContain(sentinel);
  }, 60_000);
});
