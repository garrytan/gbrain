/**
 * Regression suite for the 3 deterministic contract/catalog bugs identified in
 * the 2026-12-21 cat40-hard-m nightly audit (GBRA-1902, GST-7103 / GST-7105):
 *
 * 1. keyword-date-cursor ergonomics + fail-closed cutoff isolation (#12044):
 *    - valid d1. cursor with omitted since/until inherits pinned bounds with
 *      zero post-cutoff leakage (both starter and full MCP surfaces)
 *    - valid d1. cursor accepts repeating the unchanged relative duration
 *      (e.g. "90d" / "1d") without Date.now() drift
 *    - conflicting explicit dates, changed relative durations, relative dates
 *      against absolute cursors, forged d1. payloads, legacy d1. cursors with
 *      omitted dates, and dateless cursors paired with dates still fail closed
 * 2. submit_agent / get_agent_job stdio catalog truth:
 *    - stdioVisibleTools and isCallable(transport: 'stdio') omit scope='agent'
 *      ops when no agent scope grant exists, while keeping HTTP OAuth agent
 *      callers and STARTER_OPS unchanged
 * 3. remember returning page_revision:
 *    - single remember, batch remember (items[]), and idempotent replay return
 *      page_revision matching the updated entity page's revision so immediate
 *      edit_page calls succeed with zero revision_conflict
 *    - pageless and duplicate remembers omit page_revision
 *    - QM memory_write contract output remains byte-identical
 *
 * Pre-fix red proof on origin/master (fdf7666db9d8):
 * - 8/9 original tests failed red before edits (starter/full cursor omit-until
 *   returned invalid_params; relative duration repeat failed invalid_params;
 *   stdioVisibleTools & isCallable advertised submit_agent/get_agent_job;
 *   remember single/batch/replay returned undefined page_revision);
 * - request_tools / hiddenToolHint / non-ISO embedded cursor edge cases added
 *   after Pass 1 review also failed before the Pass 1 fix commit.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { isCallable } from '../src/core/ops/callable.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { stdioVisibleTools } from '../src/mcp/server.ts';
import { allowedOpNames, filterOpsForSurface, STARTER_OPS, type McpSurface } from '../src/mcp/surface.ts';
import { withEnv } from './helpers/with-env.ts';

function parseMcpJson(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

function parseMcpRows(res: { content: Array<{ text: string }> }): Array<{ slug: string }> {
  const parsed = JSON.parse(res.content[0]!.text) as unknown;
  return Array.isArray(parsed) ? parsed as Array<{ slug: string }> : [];
}

function mcpOpts(surface: McpSurface) {
  return {
    remote: true as const,
    transport: 'stdio' as const,
    surface,
    allowedOps: allowedOpNames(operations, surface),
    sourceId: 'default',
  };
}

describe('GBRA-1902 wave: date cursor ergonomics, stdio agent catalog truth, and remember page_revision', () => {
  let dir: string;
  let engine: PGLiteEngine;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbra1902-wave-'));
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: dir } as never);
    await engine.initSchema();

    const seed = async (slug: string, title: string, body: string, date?: string) => {
      const content = date
        ? `---\ntitle: ${title}\ntype: note\ndate: ${date}\n---\n# ${title}\n\n${body}\n`
        : `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\n${body}\n`;
      const res = await dispatchToolCall(engine, 'put_page', { slug, content }, mcpOpts('full'));
      if (res.isError) throw new Error(`seed put_page failed for ${slug}: ${res.content[0]?.text}`);
      if (date) {
        await engine.executeRaw(
          `UPDATE pages SET effective_date = $1::timestamptz, effective_date_source = 'frontmatter', created_at = $1::timestamptz, updated_at = $1::timestamptz WHERE source_id = 'default' AND slug = $2`,
          [`${date}T12:00:00Z`, slug],
        );
      }
    };

    // 3 pre-cutoff + 1 post-cutoff page for keyword-date-cursor pagination tests
    await seed('notes/cur-pre-1', 'Cur Pre 1', 'datecurtok pre record one', '2025-03-01');
    await seed('notes/cur-pre-2', 'Cur Pre 2', 'datecurtok pre record two', '2025-04-01');
    await seed('notes/cur-pre-3', 'Cur Pre 3', 'datecurtok pre record three', '2025-05-01');
    await seed('notes/cur-post-1', 'Cur Post 1', 'datecurtok post cutoff leak', '2026-06-01');

    // Entity pages for remember -> edit_page H5-01 pattern
    for (let i = 1; i <= 5; i++) {
      await engine.putPage(`companies/h5-entity-${i}`, {
        title: `H5 Entity ${i}`,
        type: 'company',
        compiled_truth: `# H5 Entity ${i}\n\nStatus: active-${i}.`,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  describe('1. keyword-date-cursor ergonomics and fail-closed cutoff isolation', () => {
    const CUTOFF = '2025-12-31';

    for (const surface of ['starter', 'full'] as const) {
      test(`${surface}: omitting until on page 2 inherits pinned until with zero post-cutoff leakage`, async () => {
        const p1 = await dispatchToolCall(engine, 'search', {
          query: 'datecurtok', match: 'keyword', limit: 1, until: CUTOFF, fields: 'full',
        }, mcpOpts(surface));
        expect(p1.isError).toBeFalsy();
        const r1 = parseMcpRows(p1);
        expect(r1).toHaveLength(1);
        const next1 = (p1._meta as { retrieval?: { total?: number; next?: Record<string, unknown> } } | undefined)?.retrieval?.next;
        expect(next1?.until).toBe(CUTOFF);
        expect(String(next1?.cursor)).toMatch(/^d1\./);

        // Omit until on page 2 (common when starter schema hides until or agent forwards only cursor)
        const p2Args = { query: next1!.query, match: 'keyword', limit: 1, cursor: next1!.cursor, fields: 'full' };
        const p2 = await dispatchToolCall(engine, 'search', p2Args, mcpOpts(surface));
        expect(p2.isError).toBeFalsy();
        const r2 = parseMcpRows(p2);
        expect(r2).toHaveLength(1);
        expect(r2[0]!.slug).not.toBe('notes/cur-post-1');
        const ret2 = (p2._meta as { retrieval?: { total?: number; next?: Record<string, unknown> } } | undefined)?.retrieval;
        expect(ret2?.total).toBe(3);
        expect(ret2?.next?.until).toBe(CUTOFF);

        // Page 3 also omitting until collects the 3rd pre-cutoff page and stops without post-cutoff leak
        const p3 = await dispatchToolCall(engine, 'search', {
          query: ret2!.next!.query, match: 'keyword', limit: 1, cursor: ret2!.next!.cursor, fields: 'full',
        }, mcpOpts(surface));
        expect(p3.isError).toBeFalsy();
        const r3 = parseMcpRows(p3);
        expect(r3).toHaveLength(1);
        const slugs = [r1[0]!.slug, r2[0]!.slug, r3[0]!.slug].sort();
        expect(slugs).toEqual(['notes/cur-pre-1', 'notes/cur-pre-2', 'notes/cur-pre-3']);
        expect((p3._meta as { retrieval?: { next?: unknown } } | undefined)?.retrieval?.next).toBeUndefined();
      });
    }

    test('repeating unchanged relative since/until with d1. cursor reuses exact pinned ISO timestamps without drift', async () => {
      const p1 = await dispatchToolCall(engine, 'search', {
        query: 'datecurtok', match: 'keyword', limit: 1, since: '5000d', until: '1d', fields: 'full',
      }, mcpOpts('full'));
      expect(p1.isError).toBeFalsy();
      const next1 = (p1._meta as { retrieval?: { next?: Record<string, unknown> } } | undefined)?.retrieval?.next;
      expect(String(next1?.since)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(String(next1?.until)).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      // Page 2 repeats raw relative durations (including case/whitespace normalization)
      const p2 = await dispatchToolCall(engine, 'search', {
        query: next1!.query, match: 'keyword', limit: 1, since: ' 5000D ', until: '1d', cursor: next1!.cursor, fields: 'full',
      }, mcpOpts('full'));
      expect(p2.isError).toBeFalsy();
      const r2 = parseMcpRows(p2);
      expect(r2).toHaveLength(1);
      const next2 = (p2._meta as { retrieval?: { next?: Record<string, unknown> } } | undefined)?.retrieval?.next;
      expect(next2?.since).toBe(next1!.since);
      expect(next2?.until).toBe(next1!.until);

      // Page 3 also accepts repeating the same relative duration
      const p3 = await dispatchToolCall(engine, 'search', {
        query: next2!.query, match: 'keyword', limit: 1, since: '5000d', until: '1d', cursor: next2!.cursor, fields: 'full',
      }, mcpOpts('full'));
      expect(p3.isError).toBeFalsy();
      expect(parseMcpRows(p3)).toHaveLength(1);

      // Conflicting relative duration (2d vs original 1d) must still fail closed
      const diffRel = await dispatchToolCall(engine, 'search', {
        query: next1!.query, match: 'keyword', limit: 1, since: '5000d', until: '2d', cursor: next1!.cursor, fields: 'full',
      }, mcpOpts('full'));
      expect(diffRel.isError).toBe(true);
      expect(parseMcpJson(diffRel).code).toBe('invalid_params');
    });

    test('conflicting explicit dates, added bounds, relative-on-absolute, forged d1. payloads, and legacy bound-less d1. cursors fail closed', async () => {
      const p1 = await dispatchToolCall(engine, 'search', {
        query: 'datecurtok', match: 'keyword', limit: 1, until: CUTOFF, fields: 'full',
      }, mcpOpts('full'));
      const next1 = (p1._meta as { retrieval?: { next?: Record<string, unknown> } } | undefined)?.retrieval?.next!;

      // Widening until -> fail closed
      const widened = await dispatchToolCall(engine, 'search', { ...next1, until: '2026-07-01' }, mcpOpts('full'));
      expect(widened.isError).toBe(true);
      expect(parseMcpJson(widened).code).toBe('invalid_params');

      // Adding since to an until-only cursor -> fail closed
      const addedSince = await dispatchToolCall(engine, 'search', { ...next1, since: '2025-01-01' }, mcpOpts('full'));
      expect(addedSince.isError).toBe(true);
      expect(parseMcpJson(addedSince).code).toBe('invalid_params');

      // Relative duration against an absolute-date cursor -> fail closed
      const relOnAbs = await dispatchToolCall(engine, 'search', { ...next1, until: '1d' }, mcpOpts('full'));
      expect(relOnAbs.isError).toBe(true);
      expect(parseMcpJson(relOnAbs).code).toBe('invalid_params');

      // Forged d1. payload where embedded u disagrees with fingerprint d -> fail closed
      const decoded = JSON.parse(Buffer.from(String(next1.cursor).slice(3), 'base64url').toString('utf8')) as Record<string, unknown>;
      const forged = 'd1.' + Buffer.from(JSON.stringify({ ...decoded, u: '2099-12-31' })).toString('base64url');
      const forgedRes = await dispatchToolCall(engine, 'search', { query: next1.query, match: 'keyword', limit: 1, cursor: forged }, mcpOpts('full'));
      expect(forgedRes.isError).toBe(true);
      expect(parseMcpJson(forgedRes).code).toBe('invalid_params');

      // Legacy d1. payload ({ c, d } without embedded s/u) with omitted until -> fail closed
      const legacy = 'd1.' + Buffer.from(JSON.stringify({ c: decoded.c, d: decoded.d })).toString('base64url');
      const legacyOmitted = await dispatchToolCall(engine, 'search', { query: next1.query, match: 'keyword', limit: 1, cursor: legacy }, mcpOpts('full'));
      expect(legacyOmitted.isError).toBe(true);
      expect(parseMcpJson(legacyOmitted).code).toBe('invalid_params');
      // Legacy d1. payload with matching explicit until still works
      const legacyExplicit = await dispatchToolCall(engine, 'search', { query: next1.query, match: 'keyword', limit: 1, until: CUTOFF, cursor: legacy }, mcpOpts('full'));
      expect(legacyExplicit.isError).toBeFalsy();

      // Changed query with omitted until -> fail closed AND fix preserves inherited until
      const diffQuery = await dispatchToolCall(engine, 'search', { query: 'otherquery', match: 'keyword', limit: 1, cursor: next1.cursor }, mcpOpts('full'));
      expect(diffQuery.isError).toBe(true);
      const diffBody = parseMcpJson(diffQuery) as { code?: string; fix?: { mcp?: { arguments?: Record<string, unknown> } } };
      expect(diffBody.code).toBe('invalid_params');
      expect(diffBody.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(diffBody.fix?.mcp?.arguments?.cursor).toBeUndefined();
    });

    test('d1. cursor edge cases: early-error fix keeps embedded until, malformed embedded fields fail closed, partial since+until omission inherits both', async () => {
      // 1) Page 1 with BOTH since and until -> page 2 passing only since inherits pinned until
      const p1Both = await dispatchToolCall(engine, 'search', {
        query: 'datecurtok', match: 'keyword', limit: 1, since: '2025-01-01', until: CUTOFF, fields: 'full',
      }, mcpOpts('full'));
      expect(p1Both.isError).toBeFalsy();
      const nextBoth = (p1Both._meta as { retrieval?: { next?: Record<string, unknown> } } | undefined)?.retrieval?.next!;
      expect(nextBoth.since).toBe('2025-01-01');
      expect(nextBoth.until).toBe(CUTOFF);

      const p2Partial = await dispatchToolCall(engine, 'search', {
        query: 'datecurtok', match: 'keyword', limit: 1, since: '2025-01-01', cursor: nextBoth.cursor, fields: 'full',
      }, mcpOpts('full'));
      expect(p2Partial.isError).toBeFalsy();
      const r2Partial = parseMcpRows(p2Partial);
      expect(r2Partial).toHaveLength(1);
      expect(r2Partial[0]!.slug).not.toBe('notes/cur-post-1');
      const next2Partial = (p2Partial._meta as { retrieval?: { next?: Record<string, unknown> } } | undefined)?.retrieval?.next!;
      expect(next2Partial.since).toBe('2025-01-01');
      expect(next2Partial.until).toBe(CUTOFF);

      // 2) Early error (match: 'hybrid' with d1. cursor and omitted dates) preserves embedded bounds in err.fix
      const hybridErr = await dispatchToolCall(engine, 'search', {
        query: 'datecurtok', match: 'hybrid', limit: 1, cursor: nextBoth.cursor,
      }, mcpOpts('full'));
      expect(hybridErr.isError).toBe(true);
      const hybridBody = parseMcpJson(hybridErr) as { code?: string; fix?: { mcp?: { arguments?: Record<string, unknown> } } };
      expect(hybridBody.code).toBe('search_cursor_requires_keyword');
      expect(hybridBody.fix?.mcp?.arguments?.match).toBe('keyword');
      expect(hybridBody.fix?.mcp?.arguments?.since).toBe('2025-01-01');
      expect(hybridBody.fix?.mcp?.arguments?.until).toBe(CUTOFF);
      expect(hybridBody.fix?.mcp?.arguments?.cursor).toBe(nextBoth.cursor);

      // 3) Malformed embedded fields in unwrapDateCursor all fail closed as invalid cursor (even with matching recomputed sha256 d)
      const decoded = JSON.parse(Buffer.from(String(nextBoth.cursor).slice(3), 'base64url').toString('utf8')) as { c: string; d: string };
      const fp = (s: string | null, u: string | null) =>
        createHash('sha256').update(JSON.stringify([1, s, u])).digest('base64url').slice(0, 16);
      const malformedPayloads: Array<Record<string, unknown>> = [
        { c: decoded.c, d: fp(null, null), rs: '1d' },
        { c: decoded.c, d: fp(null, '1d'), u: '1d' },
        { c: decoded.c, d: fp(null, null), u: null },
        { c: decoded.c, d: fp(null, 'not-a-date'), u: 'not-a-date' },
      ];
      for (const bad of malformedPayloads) {
        const forged = 'd1.' + Buffer.from(JSON.stringify(bad)).toString('base64url');
        // Keyword call fails closed as invalid cursor
        const kwRes = await dispatchToolCall(engine, 'search', {
          query: 'datecurtok', match: 'keyword', limit: 1, cursor: forged,
        }, mcpOpts('full'));
        expect(kwRes.isError).toBe(true);
        expect(parseMcpJson(kwRes).code).toBe('invalid_params');
        // Early-error hybrid call must NOT echo unvalidated u ('not-a-date') into err.fix
        const hybRes = await dispatchToolCall(engine, 'search', {
          query: 'datecurtok', match: 'hybrid', limit: 1, cursor: forged,
        }, mcpOpts('full'));
        expect(hybRes.isError).toBe(true);
        const hybBody = parseMcpJson(hybRes) as { fix?: { mcp?: { arguments?: Record<string, unknown> } } };
        expect(hybBody.fix?.mcp?.arguments?.until).toBeUndefined();
      }
    });
  });

  describe('2. submit_agent / get_agent_job stdio catalog truth', () => {
    const submitMeta = OPERATION_MANIFEST.find(o => o.name === 'submit_agent')!;
    const getJobMeta = OPERATION_MANIFEST.find(o => o.name === 'get_agent_job')!;

    test('stdioVisibleTools hides submit_agent and get_agent_job on starter and full stdio sessions', async () => {
      for (const surface of ['starter', 'full'] as const) {
        const surfaced = filterOpsForSurface(OPERATION_MANIFEST, surface);
        const visible = await stdioVisibleTools(engine, surfaced);
        const names = new Set(visible.map(o => o.name));
        expect(names.has('submit_agent')).toBe(false);
        expect(names.has('get_agent_job')).toBe(false);
      }
    });

    test('isCallable hides scope=agent ops on stdio without agent scope while preserving HTTP OAuth agent callers and STARTER_OPS', () => {
      expect(STARTER_OPS.has('submit_agent')).toBe(true);
      expect(STARTER_OPS.has('get_agent_job')).toBe(true);

      for (const op of [submitMeta, getJobMeta]) {
        for (const surface of ['starter', 'full'] as const) {
          for (const scopes of [[], ['read'], ['read', 'write'], ['admin']] as const) {
            expect(isCallable(op, { transport: 'stdio', surface, scopes, publishGates: {} })).toBe(false);
            expect(isCallable(op, { transport: 'http', surface, scopes, publishGates: {} })).toBe(false);
          }
          expect(isCallable(op, { transport: 'http', surface, scopes: ['agent'], publishGates: {} })).toBe(true);
        }
      }
    });

    test('stdio request_tools hides submit_agent and get_agent_job from catalog and {tools} lookups, and core/verbs unknown_tool never offers widen hints or agent suggestions', async () => {
      const catRes = await dispatchToolCall(engine, 'request_tools', {}, mcpOpts('full'));
      expect(catRes.isError).toBeFalsy();
      const catNames = (parseMcpJson(catRes).catalog as Array<{ tools: string[] }>).flatMap(g => g.tools);
      expect(catNames).not.toContain('submit_agent');
      expect(catNames).not.toContain('get_agent_job');

      const lookupRes = await dispatchToolCall(engine, 'request_tools', { tools: ['submit_agent', 'get_agent_job'] }, mcpOpts('full'));
      expect(lookupRes.isError).toBeFalsy();
      expect(parseMcpJson(lookupRes).tools).toEqual([]);

      // On stdio verbs/core, calling submit_agent must NOT emit a request_tools {surface:'full'} widen fix
      const coreHidden = await dispatchToolCall(engine, 'submit_agent', {}, mcpOpts('core'));
      expect(coreHidden.isError).toBe(true);
      const coreBody = parseMcpJson(coreHidden) as { code?: string; fix?: unknown };
      expect(coreBody.code).toBe('unknown_tool');
      expect(coreBody.fix).toBeUndefined();

      // Typos on stdio full/starter must not suggest hidden OAuth-only agent ops
      const typoRes = await dispatchToolCall(engine, 'submit_agen', {}, mcpOpts('full'));
      expect(typoRes.isError).toBe(true);
      expect(JSON.stringify(parseMcpJson(typoRes))).not.toContain('submit_agent');
    });

    test('stdioVisibleTools and request_tools strip agent scope even when a verified local stdio writer grant includes agent', async () => {
      const writerHome = mkdtempSync(join(tmpdir(), 'gbrain-cat40-writer-'));
      try {
        await withEnv({ GBRAIN_HOME: writerHome }, async () => {
          await registerLocalWriter(engine, 'stdio', {
            scopes: ['read', 'skills_member_self', 'agent'],
            operations: ['join_brain', 'submit_agent', 'get_agent_job'],
            sourceIds: ['default'],
            slugPrefixes: null,
          });
          const visible = await stdioVisibleTools(engine, filterOpsForSurface(OPERATION_MANIFEST, 'full'));
          const names = new Set(visible.map(o => o.name));
          expect(names.has('submit_agent')).toBe(false);
          expect(names.has('get_agent_job')).toBe(false);
          expect(names.has('join_brain')).toBe(true);

          const lookup = await dispatchToolCall(engine, 'request_tools', { tools: ['submit_agent', 'get_agent_job'] }, mcpOpts('full'));
          expect(lookup.isError).toBeFalsy();
          expect(parseMcpJson(lookup).tools).toEqual([]);
        });
      } finally {
        rmSync(writerHome, { recursive: true, force: true });
      }
    });
  });

  describe('3. remember returns page_revision for fence writes (GST-7105 H5-01)', () => {
    test('5x remember followed by 5x edit_page succeeds on first try using page_revision', async () => {
      for (let i = 1; i <= 5; i++) {
        const slug = `companies/h5-entity-${i}`;
        const before = await operationsByName.get_page.handler(
          { engine, remote: true, transport: 'stdio', sourceId: 'default' } as never,
          { slug },
        ) as { revision: string };

        const remRes = await dispatchToolCall(engine, 'remember', {
          fact: `H5 Entity ${i} quarterly audit passed`,
          entity: slug,
          provenance: 'h5-01 session 3',
        }, mcpOpts('starter'));
        expect(remRes.isError).toBeFalsy();
        const rem = parseMcpJson(remRes);
        expect(typeof rem.page_revision).toBe('string');
        expect(rem.page_revision).not.toBe(before.revision);

        const after = await operationsByName.get_page.handler(
          { engine, remote: true, transport: 'stdio', sourceId: 'default' } as never,
          { slug },
        ) as { revision: string };
        expect(rem.page_revision).toBe(after.revision);

        const editRes = await dispatchToolCall(engine, 'edit_page', {
          slug,
          expected_revision: rem.page_revision,
          edits: [{ old_text: `Status: active-${i}.`, new_text: `Status: audited-${i}.` }],
        }, mcpOpts('starter'));
        expect(editRes.isError).toBeFalsy();
      }
    });

    test('batch remember (items[]) returns page_revision per mutated item and idempotent replay preserves page_revision', async () => {
      const slug = 'companies/h5-entity-1';
      const reqId = randomUUID();
      const first = await dispatchToolCall(engine, 'remember', {
        fact: 'H5 Entity 1 uses annual invoicing',
        entity: slug,
        provenance: 'h5-01 replay test',
        request_id: reqId,
      }, mcpOpts('starter'));
      expect(first.isError).toBeFalsy();
      const firstBody = parseMcpJson(first);
      expect(typeof firstBody.page_revision).toBe('string');

      const replay = await dispatchToolCall(engine, 'remember', {
        fact: 'H5 Entity 1 uses annual invoicing',
        entity: slug,
        provenance: 'h5-01 replay test',
        request_id: reqId,
      }, mcpOpts('starter'));
      expect(replay.isError).toBeFalsy();
      expect(parseMcpJson(replay).page_revision).toBe(firstBody.page_revision);

      const batch = await dispatchToolCall(engine, 'remember', {
        items: [
          { fact: 'H5 Entity 1 EMEA lead is Pat Example', entity: slug, provenance: 'h5-01 batch test' },
          { fact: 'H5 Entity 2 EMEA lead is Sam Example', entity: 'companies/h5-entity-2', provenance: 'h5-01 batch test' },
        ],
      }, mcpOpts('starter'));
      expect(batch.isError).toBeFalsy();
      const batchBody = parseMcpJson(batch) as { items: Array<{ page?: string; page_revision?: string }> };
      expect(typeof batchBody.items[0]?.page_revision).toBe('string');
      expect(typeof batchBody.items[1]?.page_revision).toBe('string');

      const editFromBatch = await dispatchToolCall(engine, 'edit_page', {
        slug,
        expected_revision: batchBody.items[0]!.page_revision,
        edits: [{ old_text: 'Status: audited-1.', new_text: 'Status: verified-1.' }],
      }, mcpOpts('starter'));
      expect(editFromBatch.isError).toBeFalsy();
    });

    test('pageless and duplicate remembers omit page_revision', async () => {
      // Pageless entity (no page exists)
      const pageless = await dispatchToolCall(engine, 'remember', {
        fact: 'Uncreated Entity has tier gold',
        entity: 'companies/uncreated-entity-999',
        provenance: 'h5-01 pageless test',
      }, mcpOpts('starter'));
      expect(pageless.isError).toBeFalsy();
      expect(parseMcpJson(pageless).page_revision).toBeUndefined();

      // Exact duplicate on existing page (noop: true -> page unchanged)
      const dup = await dispatchToolCall(engine, 'remember', {
        fact: 'H5 Entity 1 uses annual invoicing',
        entity: 'companies/h5-entity-1',
        provenance: 'h5-01 duplicate test',
      }, mcpOpts('starter'));
      expect(dup.isError).toBeFalsy();
      const dupBody = parseMcpJson(dup);
      expect(dupBody.status).toBe('duplicate');
      expect(dupBody.page_revision).toBeUndefined();
    });
  });
});
