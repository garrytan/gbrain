/**
 * GST-6571: get_page with include_timeline_entries: true must enforce the same
 * existing output redaction, quarantine omission, and room marking policies as
 * the rest of the page and get_timeline.
 *
 * Synthetic local fixtures only (runtime-generated credentials, generic names);
 * runs on both PGLite and PostgreSQL via testBackends().
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { projectGetPage } from '../src/core/ops/get-page-projection.ts';
import { parseBodyRequest, readPartialBody } from '../src/core/ops/get-page-body.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { assessRoom, readRoomDeclaration } from '../src/core/access/room.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { EGRESS_CAP_MIN, encodedFrameBytes } from '../src/core/egress-budget.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import type { Page } from '../src/core/types.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function rand(n: number): string {
  let out = '';
  for (const b of randomBytes(n)) out += ALNUM[b % ALNUM.length];
  return out;
}
const vendorToken = () => ['gh', 'p_'].join('') + rand(36);

const SRC = 'timeline-privacy-src';
const ECHO_TOKEN = vendorToken();
const DETAIL_TOKEN = vendorToken();
const LARGE_ALLOWED_DETAIL = 'Allowed milestone narrative with plain words. '.repeat(1500).trim(); // >64 KB
const QUARANTINED_SENTINEL = 'Quarantined synthetic timeline sentinel row';

type Channels = { header?: string; meta?: unknown };
type Called = { isError: boolean; text: string; json: unknown; meta: Record<string, unknown> | undefined; blocks: string[]; raw: ToolResult };

function unmarked(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(unmarked);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'room_access').map(([k, x]) => [k, unmarked(x)]));
  }
  return v;
}

describe('GST-6571 defense-in-depth quarantine projection guards', () => {
  const basePage: Page = {
    id: 42,
    source_id: SRC,
    slug: 'notes/unit-quarantined',
    type: 'note',
    title: 'Unit Quarantined',
    compiled_truth: 'Untrusted scraped body.',
    timeline: '- 2026-09-01: Scraped bullet',
    frontmatter: { [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'cloudflare_ray_id') },
    created_at: new Date('2026-09-01T00:00:00.000Z'),
    updated_at: new Date('2026-09-01T00:00:00.000Z'),
    deleted_at: null,
  } as unknown as Page;

  const sampleRows = [
    { id: 101, page_id: 42, date: '2026-09-01', source: 'web', summary: QUARANTINED_SENTINEL, detail: 'Hidden detail', event_page_id: null },
  ];
  const omittedQuarantine = { reason: 'junk_pattern', detail: 'cloudflare_ray_id', assessed_at: null, body_omitted: true };

  test('projectGetPage omits timeline_entries when quarantined.body_omitted is true (full and content_only)', () => {
    for (const contentOnly of [false, true]) {
      const projected = projectGetPage(basePage, {
        revision: 'rev-1',
        tags: [],
        includeContent: true,
        contentOnly,
        quarantined: omittedQuarantine,
        timeline_entries: sampleRows,
        remote: true,
      }) as Record<string, unknown>;
      expect('timeline_entries' in projected, `contentOnly=${contentOnly}`).toBe(false);
      expect(JSON.stringify(projected)).not.toContain(QUARANTINED_SENTINEL);
    }
  });

  test('readPartialBody omits timeline_entries when quarantined.body_omitted is true without mutating extras', async () => {
    const fakeCtx = {
      remote: true,
      sourceId: SRC,
      config: { engine: 'pglite' },
      logger: { info() {}, warn() {}, error() {} },
    } as unknown as OperationContext;
    for (const body of ['outline', 'none'] as const) {
      const extras = { quarantined: omittedQuarantine, timeline_entries: sampleRows };
      const req = parseBodyRequest(fakeCtx, { body });
      const partial = await readPartialBody(fakeCtx, {
        page: basePage,
        visibleBody: basePage,
        revision: 'rev-1',
        tags: [],
        quarantined: omittedQuarantine,
        extras,
      }, req);
      expect(partial.body_omitted).toBe(true);
      expect('timeline_entries' in partial, `body=${body}`).toBe(false);
      expect(JSON.stringify(partial)).not.toContain(QUARANTINED_SENTINEL);
      expect(extras.timeline_entries).toEqual(sampleRows);
    }
  });
});

for (const kind of testBackends()) {
  describe(`GST-6571 get_page include_timeline_entries privacy (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, { id: string; token: string }> = {};
    const provider = () => new GBrainOAuthProvider({
      sql: sqlQueryForEngine(engine),
      transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
    });
    const verify = async (who: string) => await provider().verifyAccessToken(tokens[who]!.token) as unknown as AuthInfo;

    async function callMcp(
      who: string | null,
      op: string,
      params: Record<string, unknown>,
      opts: { remote?: boolean; room?: Channels } = {},
    ): Promise<Called> {
      const auth = who ? await verify(who) : undefined;
      const remote = opts.remote ?? true;
      const out: ToolResult = await dispatchToolCall(engine, op, { ...params }, {
        remote,
        transport: who ? 'http' : 'stdio',
        auth,
        sourceId: SRC,
        takesHoldersAllowList: ['world'],
        config: { engine: kind === 'postgres' ? 'postgres' : 'pglite' } as OperationContext['config'],
        ...(opts.room ? { room: { header: opts.room.header, requestMeta: opts.room.meta === undefined ? undefined : { room: opts.room.meta } } } : {}),
      });
      const text = out.content[0]!.text;
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* prose */ }
      return { isError: out.isError === true, text, json, meta: out._meta, blocks: out.content.slice(1).map(c => c.text), raw: out };
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite' } as never);
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);

      for (const id of ['owner-example', 'alice-example', 'bob-example']) await addMember(engine, id);
      await addGroup(engine, 'team-a', ['bob-example', 'owner-example']);
      await setOwner(engine, 'owner-example');

      const mint = async (name: string, binding: { member?: string }, scopes = ['read', 'write']) => {
        const minted = await mintLegacyToken(engine, { name, scopes, takesHolders: ['world'], sourceGrant: [SRC] });
        tokens[name] = { id: minted.id, token: minted.token };
        if (binding.member) await bindCredential(engine, { kind: 'token', id: minted.id }, binding);
      };
      await mint('owner', { member: 'owner-example' }, ['read', 'write']);
      await mint('owner-admin', { member: 'owner-example' }, ['read', 'write', 'admin']);
      await mint('bob', { member: 'bob-example' }, ['read']);

      await asOwner(engine, async tx => {
        // 1. Page with secrets planted across timeline_entries (including cross-row echo)
        await importFromContent(
          tx,
          'notes/secret-timeline',
          `---\ntype: note\ntitle: Secret Timeline Control\n---\n\nBody carries explicit token ${ECHO_TOKEN} for exempt-body control.\n`,
          { sourceId: SRC, noEmbed: true },
        );
        await tx.addTimelineEntry('notes/secret-timeline', {
          date: '2026-09-01',
          source: `notes/ref-${ECHO_TOKEN}`,
          summary: `Harbor milestone alpha using ${ECHO_TOKEN}`,
          detail: `Primary secret ${DETAIL_TOKEN} and echoed ${ECHO_TOKEN}`,
        }, { sourceId: SRC });
        // A remote read hides an entry whose cited page is missing, as it hides an unreadable one, so the alpha
        // entry's slashed source resolves (through an alias) to a page every caller here may read.
        await tx.executeRaw(
          `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, 'notes/allowed-control', 'fixture')`,
          [SRC, `notes/ref-${ECHO_TOKEN}`],
        );
        await tx.addTimelineEntry('notes/secret-timeline', {
          date: '2026-09-02',
          source: 'meeting',
          summary: `Harbor milestone beta echoing ${ECHO_TOKEN}`,
          detail: 'Allowed detail without secrets.',
        }, { sourceId: SRC });

        // 2. Allowed-content control (including >64 KB detail to prove uncapped scanning)
        await importFromContent(
          tx,
          'notes/allowed-control',
          '---\ntype: note\ntitle: Allowed Control\n---\n\nOrdinary allowed body text.\n',
          { sourceId: SRC, noEmbed: true },
        );
        await tx.addTimelineEntry('notes/allowed-control', {
          date: '2026-09-05',
          source: 'meeting',
          summary: 'Clean kickoff milestone',
          detail: LARGE_ALLOWED_DETAIL,
        }, { sourceId: SRC });

        // 3. Quarantined page with an existing timeline row
        await importFromContent(
          tx,
          'notes/quarantined-page',
          '---\ntype: note\ntitle: Quarantined Page\n---\n\nScraper notes: Cloudflare Ray ID: 8f2a before content.\n',
          { sourceId: SRC, noEmbed: true },
        );
        await tx.addTimelineEntry('notes/quarantined-page', {
          date: '2026-09-03',
          source: 'web',
          summary: QUARANTINED_SENTINEL,
          detail: 'Should never surface when body_omitted is true',
        }, { sourceId: SRC });
        const qMarker = buildQuarantineMarker('junk_pattern', 'cloudflare_ray_id');
        await tx.executeRaw(
          `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb) WHERE source_id = $3 AND slug = $4`,
          [QUARANTINE_KEY, JSON.stringify(qMarker), SRC, 'notes/quarantined-page'],
        );

        // 4. Room marking pages: open parent + restricted event page + restricted parent + bodyStrips parent
        await importFromContent(
          tx,
          'notes/open-plan',
          '---\ntype: note\ntitle: Open Plan\n---\n\nOpen team roadmap notes.\n',
          { sourceId: SRC, noEmbed: true },
        );
        await importFromContent(
          tx,
          'meetings/owner-sync',
          '---\ntype: meeting\ntitle: Owner Sync\nreadable_by: [owner-example]\n---\n\nOwner-only leadership review.\n',
          { sourceId: SRC, noEmbed: true },
        );
        await tx.addTimelineEntry('notes/open-plan', {
          date: '2026-09-10',
          source: 'meeting',
          summary: 'Public roadmap checkpoint',
          detail: 'Visible to team-a.',
        }, { sourceId: SRC });
        await tx.upsertEventProjection({
          depthSlug: 'notes/open-plan',
          eventSlug: 'meetings/owner-sync',
          date: '2026-09-11',
          summary: 'Owner leadership review',
          sourceId: SRC,
        });

        await importFromContent(
          tx,
          'notes/owner-plan',
          '---\ntype: note\ntitle: Owner Plan\nreadable_by: [owner-example]\n---\n\nPrivate owner plan.\n',
          { sourceId: SRC, noEmbed: true },
        );
        await tx.addTimelineEntry('notes/owner-plan', {
          date: '2026-09-12',
          source: 'note',
          summary: 'Owner private milestone',
        }, { sourceId: SRC });

        await importFromContent(
          tx,
          'notes/fenced-plan',
          [
            '---',
            'type: note',
            'title: Fenced Plan',
            '---',
            '',
            'Public summary.',
            '',
            '## Facts',
            '',
            renderFactsTable([{ rowNum: 1, claim: 'Owner private preference for rooms test', kind: 'fact', confidence: 1, visibility: 'private', notability: 'medium', active: true }] as never),
            '',
          ].join('\n'),
          { sourceId: SRC, noEmbed: true },
        );
        await tx.addTimelineEntry('notes/fenced-plan', {
          date: '2026-09-13',
          source: 'meeting',
          summary: 'Open milestone on fenced page',
        }, { sourceId: SRC });
      });
    }, 240_000);

    afterAll(async () => {
      await close?.();
    }, 60_000);

    test('content redaction: get_page timeline_entries matches get_timeline for remote=false and remote=true, preserving allowed content', async () => {
      for (const remote of [false, true]) {
        const who = remote ? 'bob' : null;
        const pageRes = await callMcp(who, 'get_page', { slug: 'notes/secret-timeline', include_timeline_entries: true }, { remote });
        const timelineRes = await callMcp(who, 'get_timeline', { slug: 'notes/secret-timeline' }, { remote });
        expect(pageRes.isError).toBe(false);
        expect(timelineRes.isError).toBe(false);

        const pageObj = pageRes.json as Record<string, unknown>;
        const rows = pageObj.timeline_entries as Array<Record<string, unknown>>;
        const standaloneRows = timelineRes.json as Array<Record<string, unknown>>;

        // Exact parity with get_timeline (including cross-row echo redaction and preserved metadata)
        expect(rows).toEqual(standaloneRows);
        expect(rows).toHaveLength(2);
        const serializedRows = JSON.stringify(rows);
        expect(serializedRows).not.toContain(ECHO_TOKEN);
        expect(serializedRows).not.toContain(DETAIL_TOKEN);
        expect(serializedRows).toContain('<REDACTED:');
        expect(serializedRows).toContain('Harbor milestone alpha');
        expect(serializedRows).toContain('Harbor milestone beta');
        expect(serializedRows).toContain('Allowed detail without secrets.');

        // Identity/numeric/date fields preserved
        for (const row of rows) {
          expect(typeof row.id).toBe('number');
          expect(typeof row.page_id).toBe('number');
          expect(String(row.date)).toMatch(/^2026-09-0[12]/);
        }

        // Page body remains exempt per get_page's existing policy
        expect(String(pageObj.compiled_truth)).toContain(ECHO_TOKEN);

        // Redaction holds on content_only and partial shapes too
        for (const extra of [
          { include_content: true, content_only: true },
          { body: 'outline' },
          { body: 'none' },
          { body: 'window', lines: { from: 1, count: 5 } },
        ]) {
          const shaped = await callMcp(who, 'get_page', { slug: 'notes/secret-timeline', include_timeline_entries: true, ...extra }, { remote });
          expect(shaped.isError).toBe(false);
          const shapedRows = (shaped.json as Record<string, unknown>).timeline_entries;
          expect(shapedRows).toEqual(standaloneRows);
          expect(JSON.stringify(shapedRows)).not.toContain(ECHO_TOKEN);
          expect(JSON.stringify(shapedRows)).not.toContain(DETAIL_TOKEN);
        }

        // Allowed-content control (>64 KB detail stays byte-for-byte intact; uncapped: true)
        const allowedPage = await callMcp(who, 'get_page', { slug: 'notes/allowed-control', include_timeline_entries: true }, { remote });
        const allowedTimeline = await callMcp(who, 'get_timeline', { slug: 'notes/allowed-control' }, { remote });
        expect(allowedPage.isError).toBe(false);
        const allowedRows = (allowedPage.json as Record<string, unknown>).timeline_entries as Array<Record<string, unknown>>;
        expect(allowedRows).toEqual(allowedTimeline.json as Array<Record<string, unknown>>);
        expect(allowedRows).toHaveLength(1);
        expect(allowedRows[0]!.summary).toBe('Clean kickoff milestone');
        expect(allowedRows[0]!.detail).toBe(LARGE_ALLOWED_DETAIL);
        expect(String(allowedRows[0]!.detail)).not.toContain('<REDACTED:');
      }
    }, 120_000);

    test('quarantine omission: remote body_omitted omits timeline_entries across all shapes without calling getTimeline; local/admin controls keep existing behavior', async () => {
      let getTimelineCalls = 0;
      const origGetTimeline = engine.getTimeline.bind(engine);
      engine.getTimeline = (async (...args: Parameters<BrainEngine['getTimeline']>) => {
        getTimelineCalls++;
        return origGetTimeline(...args);
      }) as BrainEngine['getTimeline'];

      try {
        // Non-admin (with and without include_quarantined) and admin without include_quarantined: body_omitted === true
        const withheldCases: Array<[string, Record<string, unknown>]> = [
          ['bob', {}],
          ['bob', { include_content: true }],
          ['bob', { include_content: true, content_only: true }],
          ['bob', { include_quarantined: true }],
          ['bob', { body: 'outline' }],
          ['bob', { body: 'none' }],
          ['bob', { body: 'window', lines: { from: 1, count: 5 } }],
          ['owner-admin', {}],
          ['owner-admin', { body: 'outline' }],
        ];
        for (const [who, extra] of withheldCases) {
          const res = await callMcp(who, 'get_page', { slug: 'notes/quarantined-page', include_timeline_entries: true, ...extra });
          expect(res.isError).toBe(false);
          const obj = res.json as Record<string, unknown>;
          expect(obj.quarantined).toMatchObject({ reason: 'junk_pattern', body_omitted: true });
          expect('timeline_entries' in obj, `who=${who} extra=${JSON.stringify(extra)}`).toBe(false);
          expect(res.text).not.toContain(QUARANTINED_SENTINEL);
        }
        expect(getTimelineCalls).toBe(0);

        // Authorized controls: trusted local and remote admin with include_quarantined: true keep body_omitted: false
        const localRes = await callMcp(null, 'get_page', { slug: 'notes/quarantined-page', include_timeline_entries: true }, { remote: false });
        expect(localRes.isError).toBe(false);
        expect((localRes.json as Record<string, unknown>).quarantined).toMatchObject({ body_omitted: false });
        expect((localRes.json as Record<string, unknown>).timeline_entries).toEqual([]);

        const adminRes = await callMcp('owner-admin', 'get_page', {
          slug: 'notes/quarantined-page',
          include_timeline_entries: true,
          include_quarantined: true,
        });
        expect(adminRes.isError).toBe(false);
        expect((adminRes.json as Record<string, unknown>).quarantined).toMatchObject({ body_omitted: false, body_enveloped: true });
        expect((adminRes.json as Record<string, unknown>).timeline_entries).toEqual([]);
        expect(getTimelineCalls).toBe(2);

        // Non-quarantined sibling control still returns its timeline entries
        const cleanRes = await callMcp('bob', 'get_page', { slug: 'notes/allowed-control', include_timeline_entries: true });
        expect(cleanRes.isError).toBe(false);
        expect(((cleanRes.json as Record<string, unknown>).timeline_entries as unknown[]).length).toBe(1);
      } finally {
        engine.getTimeline = origGetTimeline;
      }
    }, 120_000);

    test('room marking: marks get_page timeline_entries like get_timeline across full, content_only, partial, restricted parent, bodyStrips, CLI, and response_cap fallback', async () => {
      // 1. Readable parent + 1 clean row + 1 restricted event_page_id row
      const marked = await callMcp('owner', 'get_page', { slug: 'notes/open-plan', include_timeline_entries: true }, { room: { header: 'group:team-a' } });
      const standalone = await callMcp('owner', 'get_timeline', { slug: 'notes/open-plan' }, { room: { header: 'group:team-a' } });
      expect(marked.isError).toBe(false);
      expect(standalone.isError).toBe(false);

      const obj = marked.json as { room_access?: unknown; timeline_entries?: Array<{ summary: string; room_access?: unknown }> };
      expect(obj.room_access).toEqual({ readable: true });
      const standaloneMarked = standalone.json as Array<{ summary: string; room_access?: unknown }>;
      expect(obj.timeline_entries).toEqual(standaloneMarked);
      const bySummary = Object.fromEntries((obj.timeline_entries ?? []).map(r => [r.summary, r.room_access]));
      expect(bySummary).toEqual({
        'Public roadmap checkpoint': { readable: true },
        'Owner leadership review': { readable: false, reason: 'readers' },
      });
      expect(marked.meta?.room).toMatchObject({
        complete: true,
        counts: { items: 3, readable: 2, above: 1, unknown: 0 },
        by_reason: { readers: 1 },
      });
      expect(marked.blocks.some(b => b.startsWith('[gbrain notice room_above_level kind=safety]'))).toBe(true);

      // 2. content_only and partial shapes get identical room marks on timeline_entries
      for (const extra of [{ include_content: true, content_only: true }, { body: 'outline' }, { body: 'none' }]) {
        const shaped = await callMcp('owner', 'get_page', { slug: 'notes/open-plan', include_timeline_entries: true, ...extra }, { room: { header: 'group:team-a' } });
        expect(shaped.isError).toBe(false);
        const sObj = shaped.json as { room_access?: unknown; timeline_entries?: Array<{ summary: string; room_access?: unknown }> };
        expect(sObj.room_access).toEqual({ readable: true });
        expect(sObj.timeline_entries).toEqual(standaloneMarked);
        expect(shaped.meta?.room).toMatchObject({ counts: { items: 3, readable: 2, above: 1, unknown: 0 } });
      }

      // 3. Restricted parent page marks BOTH page and its timeline rows
      const restricted = await callMcp('owner', 'get_page', { slug: 'notes/owner-plan', include_timeline_entries: true }, { room: { header: 'group:team-a' } });
      expect(restricted.isError).toBe(false);
      const rObj = restricted.json as { room_access?: unknown; timeline_entries?: Array<{ room_access?: unknown }> };
      expect(rObj.room_access).toEqual({ readable: false, reason: 'readers' });
      expect(rObj.timeline_entries?.map(r => r.room_access)).toEqual([{ readable: false, reason: 'readers' }]);
      expect(restricted.meta?.room).toMatchObject({ counts: { items: 2, readable: 0, above: 2, unknown: 0 } });

      // 4. bodyStrips parent: trusted local read retains private facts fence, so room marks page private_label while its clean timeline entry stays readable
      const localFenced = await operationsByName.get_page!.handler({
        engine, remote: false, sourceId: SRC, config: { engine: kind === 'postgres' ? 'postgres' : 'pglite' },
        logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext, { slug: 'notes/fenced-plan', include_timeline_entries: true });
      const { declaration: teamDecl } = readRoomDeclaration({ requestMeta: { room: 'group:team-a' } }, undefined);
      const fencedMarked = await assessRoom(engine, {
        op: 'get_page',
        result: localFenced,
        sourceId: SRC,
        declaration: teamDecl!,
        caller: { access: { owner: false, identity: [] } as never, transport: 'cli', local: true },
      });
      const fObj = fencedMarked.result as { compiled_truth?: string; room_access?: unknown; timeline_entries?: Array<{ room_access?: unknown }> };
      expect(String(fObj.compiled_truth)).toContain('Owner private preference for rooms test');
      expect(fObj.room_access).toEqual({ readable: false, reason: 'private_label' });
      expect(fObj.timeline_entries?.map(r => r.room_access)).toEqual([{ readable: true }]);
      expect(fencedMarked.meta).toMatchObject({ counts: { items: 2, readable: 1, above: 1, unknown: 0 }, by_reason: { private_label: 1 } });

      // 5. Controls: no-flag keeps single page item; no-room adds zero room_access keys
      const noFlag = await callMcp('owner', 'get_page', { slug: 'notes/open-plan' }, { room: { header: 'group:team-a' } });
      expect(noFlag.isError).toBe(false);
      expect('timeline_entries' in (noFlag.json as Record<string, unknown>)).toBe(false);
      expect(noFlag.meta?.room).toMatchObject({ counts: { items: 1, readable: 1, above: 0, unknown: 0 } });

      const noRoom = await callMcp('owner', 'get_page', { slug: 'notes/open-plan', include_timeline_entries: true });
      expect(noRoom.isError).toBe(false);
      expect(noRoom.text).not.toContain('room_access');
      expect(noRoom.meta?.room).toBeUndefined();
      expect(unmarked(marked.json)).toEqual(noRoom.json);

      // 6. Trusted local CLI assessRoom path marks page + timeline_entries identically
      const localRaw = await operationsByName.get_page!.handler({
        engine, remote: false, sourceId: SRC, config: { engine: kind === 'postgres' ? 'postgres' : 'pglite' },
        logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext, { slug: 'notes/open-plan', include_timeline_entries: true });
      const { declaration } = readRoomDeclaration({ requestMeta: { room: 'group:team-a' } }, undefined);
      const cliMarked = await assessRoom(engine, {
        op: 'get_page',
        result: localRaw,
        sourceId: SRC,
        declaration: declaration!,
        caller: { access: { owner: false, identity: [] } as never, transport: 'cli', local: true },
      });
      const cliObj = cliMarked.result as { room_access?: unknown; timeline_entries?: Array<{ summary: string; room_access?: unknown }> };
      expect(cliObj.room_access).toEqual({ readable: true });
      expect(Object.fromEntries((cliObj.timeline_entries ?? []).map(r => [r.summary, r.room_access]))).toEqual({
        'Public roadmap checkpoint': { readable: true },
        'Owner leadership review': { readable: false, reason: 'readers' },
      });
      expect(cliMarked.meta.counts).toEqual({ items: 3, readable: 2, above: 1, unknown: 0 });

      // 7. response_cap fallback: drops room marks cleanly while keeping timeline_entries redacted
      const capSlug = 'notes/wide-timeline-cap';
      await asOwner(engine, async tx => {
        await importFromContent(
          tx,
          capSlug,
          '---\ntype: note\ntitle: Wide Timeline Cap\n---\n\nShort body.\n',
          { sourceId: SRC, noEmbed: true },
        );
        for (let i = 0; i < 70; i++) {
          await tx.addTimelineEntry(capSlug, {
            date: `2026-08-${String((i % 28) + 1).padStart(2, '0')}`,
            source: 'meeting',
            summary: `Cap timeline entry ${i} ${i === 0 ? ECHO_TOKEN : 'clean'}`,
            detail: `Detail padding ${i} ` + 'a'.repeat(4200),
          }, { sourceId: SRC });
        }
      });
      // Repeat call to establish steady-state frame bytes without one-time session notices
      await callMcp('owner', 'get_page', { slug: capSlug, include_timeline_entries: true });
      const plainCap = await callMcp('owner', 'get_page', { slug: capSlug, include_timeline_entries: true });
      expect(plainCap.isError).toBe(false);
      const { access: _applied, ...plainMeta } = plainCap.raw._meta ?? {};
      const plainBytes = encodedFrameBytes({ ...plainCap.raw, _meta: plainMeta });
      expect(plainBytes).toBeGreaterThan(EGRESS_CAP_MIN);
      await engine.setConfig('mcp.max_result_bytes_http', String(plainBytes + 1200));
      try {
        const capRes = await callMcp('owner', 'get_page', { slug: capSlug, include_timeline_entries: true }, { room: { header: 'group:team-a' } });
        expect(capRes.isError).toBe(false);
        expect(capRes.text).toBe(plainCap.text);
        expect(capRes.text).not.toContain('room_access');
        expect(capRes.text).not.toContain(ECHO_TOKEN);
        expect(capRes.meta?.room).toEqual({ complete: false, unavailable: 'response_cap' });
        expect(capRes.blocks.some(b => b.startsWith('[gbrain notice room_hints_unavailable kind=degraded]') && b.includes('[reason: response_cap]'))).toBe(true);
      } finally {
        await engine.unsetConfig('mcp.max_result_bytes_http');
      }
    }, 180_000);
  });
}
