import { describe, expect, test } from 'bun:test';
import { INDEX_VERSION_STAMP } from '../src/core/mentions/pass.ts';
import { mentionCoverageNotice, readMentionCoverage } from '../src/core/mentions/coverage.ts';
import { cliRenderContext, noticeBlock, renderAction, renderNotice } from '../src/core/agent-output.ts';
import { renderCliNotices } from '../src/core/agent-markers.ts';
import { questionRecallNotices } from '../src/core/facts/question-recall.ts';
import { fenceHoldFix } from '../src/core/fence-repair/hold-fix.ts';
import { dispatchRenderContext } from '../src/mcp/dispatch.ts';

const row = (source_id: string, state: string, pending: number) => ({
  source_id,
  state,
  pending,
  counted_at: '2026-12-02T00:00:00.000000Z',
  last_pass_at: null,
  policy_fingerprint: `h;${INDEX_VERSION_STAMP}`,
});

const fakeEngine = (rows: ReturnType<typeof row>[]) => ({
  getConfig: async () => null,
  executeRaw: async () => [{ n: 0 }],
  readMentionIndexStatus: async (sourceIds: string[]) => rows.filter(r => sourceIds.includes(r.source_id)),
  countLivePagesInSource: async () => 0,
  countMentionDueSince: async () => 0,
  countPagesDueForMentions: async () => 0,
  countPagesDueForMentionsAt: async () => ({ n: 0, countedAt: '2026-12-02T00:00:00.000000Z' }),
  recountMentionIndexStatus: async () => undefined,
}) as never;

function collectArgvs(rendered: ReturnType<typeof renderAction>): string[][] {
  const argvs: string[][] = [];
  for (let cur: typeof rendered | undefined = rendered; cur; cur = cur.then) {
    argvs.push(cur.argv ?? []);
  }
  return argvs;
}

describe('mention_index notice names every degraded source (#10919)', () => {
  test('chains one --source-id catch-up per pending source despite a single routing pin', async () => {
    const coverage = await readMentionCoverage(
      fakeEngine([row('default', 'pending', 3), row('wiki', 'pending', 5), row('clean', 'complete', 0)]),
      ['default', 'wiki', 'clean'],
    );
    expect(coverage.pending_pages).toBe(8);
    const fix = mentionCoverageNotice(coverage)!.fix!;
    const rendered = renderAction(fix, cliRenderContext({ routing: { source: 'default' } }));
    const argvs = collectArgvs(rendered);
    const sources = argvs.map(v => v[v.indexOf('--source-id') + 1]);
    expect(sources.sort()).toEqual(['default', 'wiki']);
    for (const v of argvs) expect(v.filter(x => x === '--source-id').length).toBe(1);
  });

  test('names a non-routing pending source, unsettled zero-count pending source, and failed source', async () => {
    const coverage = await readMentionCoverage(
      fakeEngine([
        row('default', 'complete', 0),
        row('wiki', 'pending', 0),
        row('notes', 'failed', 0),
      ]),
      ['default', 'wiki', 'notes'],
    );
    expect(coverage.state).toBe('failed');
    // Survives object spread and JSON round-trip (no fragile hidden Symbol).
    const roundTripped = JSON.parse(JSON.stringify({ ...coverage }));
    const fix = mentionCoverageNotice(roundTripped)!.fix!;
    const rendered = renderAction(fix, cliRenderContext({ routing: { source: 'default' } }));
    const argvs = collectArgvs(rendered);
    const sources = argvs.map(v => v[v.indexOf('--source-id') + 1]);
    expect(sources.sort()).toEqual(['notes', 'wiki']);
  });

  test('renders every pending source command on CLI TTY, CLI non-TTY [AGENT], and MCP noticeBlock surfaces', async () => {
    const coverage = await readMentionCoverage(
      fakeEngine([row('default', 'pending', 2), row('wiki', 'pending', 4)]),
      ['default', 'wiki'],
    );
    const notice = mentionCoverageNotice(coverage)!;
    const rendered = renderNotice(notice, cliRenderContext({ routing: { source: 'default' } }));

    const tty = renderCliNotices([rendered], { json: false, tty: true }).stderr ?? '';
    const nonTty = renderCliNotices([rendered], { json: false, tty: false }).stdout ?? '';
    const mcp = noticeBlock(rendered);

    for (const surface of [tty, nonTty, mcp]) {
      expect(surface).toContain('--source-id default');
      expect(surface).toContain('--source-id wiki');
    }
  });

  test('bounds deep multi-source chains without emitting an un-scoped bare catch-up that pinRouting would rewrite', async () => {
    const many = Array.from({ length: 12 }, (_, i) => 'src-' + String(i + 1).padStart(2, '0'));
    const coverage = await readMentionCoverage(
      fakeEngine(many.map(id => row(id, 'pending', 1))),
      many,
    );
    const notice = mentionCoverageNotice(coverage)!;
    const rendered = renderAction(notice.fix!, cliRenderContext({ routing: { source: 'home-source' } }));
    const argvs = collectArgvs(rendered);
    expect(argvs.length).toBe(8);
    for (const v of argvs) {
      expect(v).toContain('--source-id');
      expect(v[v.indexOf('--source-id') + 1]).not.toBe('home-source');
    }
    expect(notice.why).toContain('4 more pending source');
  });

  test('never joins fix.then across consent or input boundaries (e.g. facts_unembedded paid follow-up)', () => {
    const [notice] = questionRecallNotices({
      degraded: { unembedded: 5 },
      unembeddedSource: 'default',
    } as never);
    expect(notice?.code).toBe('facts_unembedded');
    const rendered = renderNotice(notice!, cliRenderContext({}));
    const tty = renderCliNotices([rendered], { json: false, tty: true }).stderr ?? '';
    const nonTty = renderCliNotices([rendered], { json: false, tty: false }).stdout ?? '';
    const mcp = noticeBlock(rendered);

    for (const surface of [tty, nonTty, mcp]) {
      expect(surface).toContain('--dry-run');
      expect(surface).not.toContain('--yes');
      expect(surface).not.toContain('--max-cost-usd');
    }
  });

  test('renders every pending source command on real MCP stdio and http render contexts (tell_user_to_run)', async () => {
    const coverage = await readMentionCoverage(
      fakeEngine([row('default', 'pending', 2), row('wiki', 'pending', 4)]),
      ['default', 'wiki'],
    );
    const notice = mentionCoverageNotice(coverage)!;
    for (const transport of ['stdio', 'http'] as const) {
      const ctx = dispatchRenderContext({ transport, remote: true, surface: 'full' });
      const rendered = renderNotice(notice, ctx);
      expect(rendered.fix?.next).toBe('tell_user_to_run');
      const block = noticeBlock(rendered);
      expect(block).toContain('--source-id default');
      expect(block).toContain('--source-id wiki');
    }
  });

  test('never chains fenceHoldFix apply preview with --apply on CLI [AGENT], TTY, or MCP noticeBlock', () => {
    const fix = fenceHoldFix({
      source_id: 'default',
      path: 'people/alice-example.md',
      meta: {
        kind: 'invalid_fence',
        reason: 'parse_error',
        fence: { kind: 'facts', rows: 1 },
        fence_repair: { status: 'planned', plan_hash: 'abc123', rows: 1 },
      } as never,
    }, { mode: 'manual' } as never);
    const rendered = renderNotice({ code: 'held_files', kind: 'safety', why: 'held', fix }, cliRenderContext({}));
    const tty = renderCliNotices([rendered], { json: false, tty: true }).stderr ?? '';
    const nonTty = renderCliNotices([rendered], { json: false, tty: false }).stdout ?? '';
    const mcp = noticeBlock(rendered);

    for (const surface of [tty, nonTty, mcp]) {
      expect(surface).toContain('repair fences');
      expect(surface).not.toContain('--apply');
    }
  });
});
