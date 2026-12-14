/**
 * sb2-09 Part 1 PR 1 (GST-5466): pure-TS `get_page slug#line=N[-M]` deep links
 * and authorized delivery-time `line_start` / `line_end` on expanded search results.
 *
 * Protects:
 *   1. `parseSlugLineAnchor` / `inspectSlugLineAnchor` grammar, safe-integer bounds,
 *      and 500-line span cap.
 *   2. `get_page slug#line=N` (N +/- 20 + focus_line) and `slug#line=N-M` on inline
 *      and segmented pages across `starter`, `core`, `full` MCP surfaces and CLI
 *      (`wantsWholePage === false`), with literal-#line= slug fallback, conflict
 *      refusals, past-EOF notice, and remote privacy projection (stripped Takes and
 *      private Facts never shift line numbers).
 *   3. Delivery-time `line_start` / `line_end` in `evidence-delivery.ts` and
 *      `segmented-evidence.ts`, whitelisted in `lean-rows.ts` and rendered in
 *      `search-row-format.ts`, with strict omission on chunk/fallback/unverified/
 *      redacted blocks and primary-hit ranges on disjoint multi-run blocks (never
 *      a fabricated cross-gap bounding span).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, OperationError, type OperationContext } from '../src/core/operations.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { pageDocument } from '../src/core/page-window/document.ts';
import { deliveredBlockLineRange, inspectSlugLineAnchor, MAX_LINE_ANCHOR_SPAN, parseSlugLineAnchor } from '../src/core/line-anchors.ts';
import { capDeliveredSnippets, capEvidenceToBudget, deliverEvidence, EVIDENCE_OMISSION, type EvidencePlan } from '../src/core/search/evidence-delivery.ts';
import { redactRetrievalOutput } from '../src/core/search/output-redaction.ts';
import { neutralizeTranscriptRows } from '../src/core/search/transcript-quote.ts';
import { NOTICE_CODES } from '../src/core/error-registry.ts';
import { withStoredSlug } from '../src/core/utils.ts';
import { leanRow } from '../src/core/search/lean-rows.ts';
import { formatSearchRow } from '../src/cli/search-row-format.ts';
import { formatGetPage, wantsWholePage } from '../src/cli/page-render.ts';
import type { SearchResult } from '../src/core/types.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { withEnv } from './helpers/with-env.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { factRow, importSegmented, inlineProjection, pageContent, PRIVATE, privacyText, privateTokensIn, seedLedger } from './helpers/segmented-privacy-fixture.ts';
import { mulberry32 } from './helpers/seeded-random.ts';
import { buildSegmentedProjection } from '../src/core/page-body/projection.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';

const getPageOp = operations.find(o => o.name === 'get_page')!;
const assembleOp = operations.find(o => o.name === 'assemble_evidence')!;

let engine: PGLiteEngine;

const makeCtx = (remote: boolean, notices?: Array<{ code: string; why: string }>): OperationContext => ({
  engine,
  config: {} as GBrainConfig,
  logger: { info() {}, warn() {}, error() {} },
  dryRun: false,
  remote,
  sourceId: 'default',
  ...(notices ? { emitNotice: (n: { code: string; why: string }) => { notices.push(n); } } : {}),
  ...(remote ? {
    transport: 'http' as const,
    auth: {
      token: 'fixture',
      clientId: 'line-anchor-client',
      principal: { kind: 'oauth_client', id: 'line-anchor-client' },
      scopes: ['read'],
      sourceId: 'default',
      allowedSources: ['default'],
    },
  } : {}),
}) as unknown as OperationContext;

const get = async (params: Record<string, unknown>, remote = false, notices?: Array<{ code: string; why: string }>) =>
  await getPageOp.handler(makeCtx(remote, notices), params) as Record<string, any>;

async function refusal(p: Promise<unknown>): Promise<OperationError> {
  try { await p; } catch (e) {
    if (e instanceof OperationError) return e;
    throw e;
  }
  throw new Error('expected OperationError refusal');
}

async function put(slug: string, body: string, timeline = '', frontmatter: Record<string, unknown> = {}) {
  const r = await asOwner(engine, tx => importFromContent(
    tx,
    slug,
    serializeMarkdown(frontmatter, body, timeline, { type: 'note', title: String(frontmatter.title ?? slug), tags: [] }),
    { sourceId: 'default', noEmbed: true, forceRechunk: true },
  ));
  expect(r.status).toBe('imported');
}

async function projectionLines(slug: string): Promise<string[]> {
  const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  return ['', ...pageDocument({ compiled_truth: snap!.page.compiled_truth, timeline: snap!.page.timeline }).bytes.toString('utf8').split('\n')];
}

function numberedDoc(count: number, prefix = 'spec'): string {
  const out: string[] = ['# Auth Spec Overview', ''];
  for (let i = 3; i <= count; i++) {
    if (i === 20) out.push('## Token Validation');
    else if (i === 55) out.push('## Session Rotation');
    else if (i === 90) out.push('## Audit Logging');
    else out.push(`line ${i} ${prefix} detail item-${i} for acme-example`);
  }
  return out.join('\n');
}

function segmentedLongDoc(days: number): string {
  const day = (d: number) => [
    `## Day ${d}`,
    '',
    ...Array.from({ length: 120 }, (_, i) => {
      const marker = d === 5 && i === 10
        ? ' zzsegfirsthit'
        : d === 180 && i === 15
          ? ' zzsegsecondhit'
          : '';
      return `- ${d}.${i} alice-example discussed acme-example milestone${marker}`;
    }),
    '',
  ].join('\n');
  const truth = Array.from({ length: days }, (_, d) => day(d)).join('\n');
  const timeline = Array.from({ length: 300 }, (_, i) => `- 2026-01-${String(1 + (i % 28)).padStart(2, '0')}: log entry ${i}`).join('\n');
  return `---\ntitle: Segmented Spec Log\ntype: note\ntags: [log]\n---\n${truth}\n\n<!-- timeline -->\n\n${timeline}\n`;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  await importSegmented(engine, 'logs/days-segmented', segmentedLongDoc(200));
  await engine.setConfig('pages.segmented_storage', 'off');
  await asOwner(engine, tx => importFromContent(tx, 'logs/days-inline', segmentedLongDoc(200), { sourceId: 'default', noEmbed: true }));

  await put('docs/auth-spec', numberedDoc(120));
  await engine.executeRaw(
    `INSERT INTO slug_aliases (alias_slug, canonical_slug, source_id) VALUES ('auth-spec-alias', 'docs/auth-spec', 'default')`,
  );
  await put('docs/short-note', Array.from({ length: 12 }, (_, i) => `short line ${i + 1}`).join('\n'));
  await put('docs/medium-note', Array.from({ length: 30 }, (_, i) => `medium line ${i + 1}`).join('\n'));
  await put('notes/literal#line=10', 'Literal slug page with hash-line in its name.\nSecond literal line.');
  await put('notes/secret-lit#line=10', 'Top secret literal page body zzsecretlit', '', { visibility: 'private' });
  await put('notes/hidden-example', 'Private page body zzhiddenanchor', '', { visibility: 'private' });

  // Privacy projection twins:
  // 1) Takes-only vs clean: adding a 25-line Takes fence causes 0-line shift in remote read projection.
  // 2) Facts-1 vs Facts-12+Takes: adding 11 private Facts rows + 25 Takes lines causes 0-line shift (no line-count oracle).
  const publicLead = ['# Privacy Anchor Check', '', 'Public intro line 3.', 'Public intro line 4.'].join('\n');
  const publicTail = ['## Public Findings', '', 'zzpublicanchorline is the verified public target.', 'Public closing line.'].join('\n');
  const heavyTakes = `<!--- gbrain:takes:begin -->\n## ${PRIVATE.takesHeading} takes\n` +
    Array.from({ length: 25 }, (_, i) => `${PRIVATE.takes} private take line ${i + 1}`).join('\n') +
    `\n<!--- gbrain:takes:end -->`;
  const factsOnePrivate = renderFactsTable([
    factRow('zzworldfact baseline public fact', 'world'),
    factRow(`${PRIVATE.privateFact} secret detail 1`, 'private'),
  ]);
  const factsManyPrivate = renderFactsTable([
    factRow('zzworldfact baseline public fact', 'world'),
    ...Array.from({ length: 12 }, (_, i) => factRow(`${PRIVATE.privateFact} secret detail ${i + 1}`, 'private')),
  ]);
  await put('notes/privacy-clean', `${publicLead}\n\n${publicTail}`);
  await put('notes/privacy-takes', `${publicLead}\n\n${heavyTakes}${publicTail}`);
  await put('notes/privacy-facts-small', `${publicLead}\n\n${factsOnePrivate}\n\n${publicTail}`);
  await put('notes/privacy-facts-heavy', `${publicLead}\n\n${heavyTakes}${factsManyPrivate}\n\n${publicTail}`);

  // Disjoint inline page (far-apart hits separated by many full-sized chunks so window radius=1 leaves an omission gap)
  const fillerPara = (i: number) => `## Filler Section ${i + 1}\n\n` +
    Array.from({ length: 10 }, (_, j) => `Paragraph ${i + 1}.${j + 1}: acme-example architecture note covering distributed queue mechanics and rollout timing without matching the targeted needles.`).join(' ');
  const disjointLines = [
    '# Disjoint Inline Spec',
    '',
    '## Early Section',
    'zzinlinefirsthit belongs to the first section.',
    '',
    ...Array.from({ length: 12 }, (_, i) => fillerPara(i)),
    '',
    '## Late Section',
    'zzinlinesecondhit belongs to the distant late section.',
    'Trailing context after late hit.',
  ];
  await put('docs/disjoint-inline', disjointLines.join('\n'));

  // Secret-bearing page for redaction omission check (synthetic AWS-shaped test token)
  const syntheticSecret = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  await put('docs/redacted-evidence', [
    '# Redaction Evidence Test',
    '',
    'Intro context before credential.',
    `zzredactedhit leaked token ${syntheticSecret} in line four.`,
    'Outro context after credential.',
  ].join('\n'));
}, 600_000);

afterAll(async () => {
  await engine?.disconnect();
});

describe('parseSlugLineAnchor / inspectSlugLineAnchor', () => {
  test('parses valid bare #line=N and range #line=N-M anchors with safe bounds', () => {
    expect(parseSlugLineAnchor('docs/auth-spec#line=42')).toEqual({
      baseSlug: 'docs/auth-spec',
      start: 42,
      focusLine: 42,
      lines: { from: 22, count: 41 },
    });
    expect(parseSlugLineAnchor('docs/auth-spec#line=5')).toEqual({
      baseSlug: 'docs/auth-spec',
      start: 5,
      focusLine: 5,
      lines: { from: 1, count: 25 },
    });
    expect(parseSlugLineAnchor('docs/auth-spec#line=1')).toEqual({
      baseSlug: 'docs/auth-spec',
      start: 1,
      focusLine: 1,
      lines: { from: 1, count: 21 },
    });
    expect(parseSlugLineAnchor('docs/auth-spec#line=42-80')).toEqual({
      baseSlug: 'docs/auth-spec',
      start: 42,
      end: 80,
      lines: { from: 42, count: 39 },
    });
    expect(parseSlugLineAnchor('docs/auth-spec#line=42-42')).toEqual({
      baseSlug: 'docs/auth-spec',
      start: 42,
      end: 42,
      lines: { from: 42, count: 1 },
    });
    expect(parseSlugLineAnchor(`docs/auth-spec#line=1-${MAX_LINE_ANCHOR_SPAN}`)).toEqual({
      baseSlug: 'docs/auth-spec',
      start: 1,
      end: MAX_LINE_ANCHOR_SPAN,
      lines: { from: 1, count: MAX_LINE_ANCHOR_SPAN },
    });
    expect(parseSlugLineAnchor('docs/c#guide#line=10')).toEqual({
      baseSlug: 'docs/c#guide',
      start: 10,
      focusLine: 10,
      lines: { from: 1, count: 30 },
    });
  });

  test('returns none for plain slugs and non-line fragments, invalid for malformed #line= anchors', () => {
    expect(inspectSlugLineAnchor('docs/auth-spec')).toEqual({ kind: 'none' });
    expect(inspectSlugLineAnchor('docs/auth-spec#overview')).toEqual({ kind: 'none' });
    expect(parseSlugLineAnchor('docs/auth-spec')).toBeNull();
    expect(parseSlugLineAnchor('docs/auth-spec#overview')).toBeNull();

    for (const bad of [
      'docs/auth-spec#line=0',
      'docs/auth-spec#line=-5',
      'docs/auth-spec#line=042',
      'docs/auth-spec#line=80-42',
      `docs/auth-spec#line=1-${MAX_LINE_ANCHOR_SPAN + 1}`,
      'docs/auth-spec#line=abc',
      'docs/auth-spec#line=42-',
      'docs/auth-spec#line=99999999999999999999',
      'docs/auth-spec#line=9007199254740991',
      '#line=42',
      '   #line=42',
    ]) {
      expect(inspectSlugLineAnchor(bad).kind, bad).toBe('invalid');
      expect(parseSlugLineAnchor(bad), bad).toBeNull();
    }
  });
});

describe('get_page slug#line=N[-M]', () => {
  test('inline bare #line=42 returns centered 22..62 window with focus_line, revision, source_id', async () => {
    const lines = await projectionLines('docs/auth-spec');
    for (const remote of [false, true]) {
      const r = await get({ slug: 'docs/auth-spec#line=42' }, remote);
      expect(r.body).toBe('window');
      expect(r.slug).toBe('docs/auth-spec');
      expect(r.source_id).toBe('default');
      expect(typeof r.revision).toBe('string');
      expect(r.line_start).toBe(22);
      expect(r.line_end).toBe(62);
      expect(r.focus_line).toBe(42);
      expect(r.window.line_start).toBe(22);
      expect(r.window.line_end).toBe(62);
      expect(r.compiled_truth).toBeUndefined();
      expect(r.window.text.replace(/\n$/, '')).toBe(lines.slice(22, 63).join('\n'));
    }
  });

  test('inline range #line=42-80 and single-line #line=42-42 return exact inclusive lines without focus_line', async () => {
    const lines = await projectionLines('docs/auth-spec');
    const r = await get({ slug: 'docs/auth-spec#line=42-80' }, true);
    expect(r.line_start).toBe(42);
    expect(r.line_end).toBe(80);
    expect(r.focus_line).toBeUndefined();
    expect(r.window.text.replace(/\n$/, '')).toBe(lines.slice(42, 81).join('\n'));

    const single = await get({ slug: 'docs/auth-spec#line=42-42' }, true);
    expect(single.line_start).toBe(42);
    expect(single.line_end).toBe(42);
    expect(single.focus_line).toBeUndefined();
    expect(single.window.text.replace(/\n$/, '')).toBe(lines[42]);
  });

  test('alias and fuzzy resolution work after stripping #line= anchor, and cursor wins by SELECTOR_ORDER', async () => {
    const r = await get({ slug: 'auth-spec-alias#line=42-45' }, true);
    expect(r.slug).toBe('docs/auth-spec');
    expect(r.resolved_slug).toBe('docs/auth-spec');
    expect(r.line_start).toBe(42);
    expect(r.line_end).toBe(45);

    const fuzzyRes = await get({ slug: 'auth-spec#line=42-45', fuzzy: true }, true);
    expect(fuzzyRes.slug).toBe('docs/auth-spec');
    expect(fuzzyRes.resolved_slug).toBe('docs/auth-spec');
    expect(fuzzyRes.line_start).toBe(42);
    expect(fuzzyRes.line_end).toBe(45);

    // SELECTOR_ORDER: explicit cursor overrides #line= anchor and omits spurious focus_line
    const first = await get({ slug: 'docs/auth-spec#line=1-5' }, true);
    expect(typeof first.next_cursor).toBe('string');
    const cont = await get({ slug: 'docs/auth-spec#line=90', cursor: first.next_cursor }, true);
    expect(cont.window.line_start).toBe(6);
    expect(cont.focus_line).toBeUndefined();
    expect(cont.window_selector?.applied).toBe('cursor');
    expect(cont.window_selector?.ignored).toContain('lines');
  });

  // A page stored in segments is read only by the brain owner: the remote reader of one is the owner's own credential.
  test('segmented page #line=N and #line=N-M match inline twin byte-for-byte', () => withCallerAccess({ owner: true }, async () => {
    const [segRow] = await engine.executeRaw<{ body_storage: string }>(`SELECT body_storage FROM pages WHERE slug='logs/days-segmented'`);
    expect(segRow?.body_storage).toBe('segmented');

    for (const anchor of ['#line=42', '#line=42-80', '#line=5000-5020']) {
      for (const remote of [false, true]) {
        const seg = await get({ slug: `logs/days-segmented${anchor}` }, remote);
        const inl = await get({ slug: `logs/days-inline${anchor}` }, remote);
        expect(seg.body_storage).toBe('segmented');
        expect(seg.line_start).toBe(inl.line_start);
        expect(seg.line_end).toBe(inl.line_end);
        expect(seg.focus_line).toBe(inl.focus_line);
        expect(seg.window.text).toBe(inl.window.text);
        expect(seg.source_id).toBe('default');
        expect(typeof seg.revision).toBe('string');
      }
    }
  }));

  test('works across starter, core, and full MCP surfaces without any new parameter', async () => {
    const baseOpts: DispatchOpts = {
      remote: true,
      transport: 'http',
      sourceId: 'default',
      auth: { token: 't', clientId: 'surface-test', clientName: 's', scopes: ['read'], expiresAt: Date.now() / 1000 + 3600 },
    };
    for (const surface of ['starter', 'core', 'full'] as const) {
      const opts: DispatchOpts = { ...baseOpts, surface, surfaceCeiling: 'full', allowedOps: allowedOpNames(operations, surface) };
      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: 'docs/auth-spec#line=42' }, opts));
      expect(res.isError, surface).not.toBe(true);
      const body = JSON.parse(res.content[0]!.text) as Record<string, any>;
      expect(body.line_start, surface).toBe(22);
      expect(body.line_end, surface).toBe(62);
      expect(body.focus_line, surface).toBe(42);
      expect(body.slug, surface).toBe('docs/auth-spec');

      const rangeRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: 'docs/auth-spec#line=42-80' }, opts));
      expect(rangeRes.isError, surface).not.toBe(true);
      const rangeBody = JSON.parse(rangeRes.content[0]!.text) as Record<string, any>;
      expect(rangeBody.line_start, surface).toBe(42);
      expect(rangeBody.line_end, surface).toBe(80);
      expect(rangeBody.focus_line, surface).toBeUndefined();
    }
  });

  test('literal slug containing #line= resolves literally before anchor stripping; private literal slug stays hidden remotely', async () => {
    const lit = await get({ slug: 'notes/literal#line=10' }, true);
    expect(lit.slug).toBe('notes/literal#line=10');
    expect(lit.compiled_truth).toContain('Literal slug page');
    expect(lit.window).toBeUndefined();

    // Local caller sees private literal page; remote caller does not (no existence oracle).
    const localPriv = await get({ slug: 'notes/secret-lit#line=10' }, false);
    expect(localPriv.slug).toBe('notes/secret-lit#line=10');
    const remotePriv = await refusal(get({ slug: 'notes/secret-lit#line=10' }, true));
    expect(remotePriv.code).toBe('page_not_found');
    expect(JSON.stringify(remotePriv)).not.toContain('zzsecretlit');
  });

  test('refuses #line= combined with conflicting selectors, view markdown, historical reads, or whole-page modes', async () => {
    const conflicts: Array<Record<string, unknown>> = [
      { view: 'markdown' },
      { as_of: '2026-01-01' },
      { known_as_of: '2026-01-01T00:00:00Z' },
      { lines: { from: 1, count: 10 } },
      { section: 'Token Validation' },
      { grep: 'acme-example' },
      { body: 'full' },
      { body: 'none' },
      { body: 'outline' },
      { include_content: true },
      { content_only: true },
    ];
    for (const extra of conflicts) {
      const err = await refusal(get({ slug: 'docs/auth-spec#line=42', ...extra }, true));
      expect({ extra, code: err.code }).toEqual({ extra, code: 'invalid_params' });
    }

    // Invalid anchor bounds/syntax also fail with invalid_params
    for (const badSlug of ['docs/auth-spec#line=0', 'docs/auth-spec#line=80-42', 'docs/auth-spec#line=1-501', 'docs/auth-spec#line=abc']) {
      const err = await refusal(get({ slug: badSlug }, true));
      expect({ badSlug, code: err.code }).toEqual({ badSlug, code: 'invalid_params' });
    }
  });

  test('a #line= anchor on a segmented page is refused to a remote reader who is not the brain owner, in range or past the end', async () => {
    for (const anchor of ['#line=42', '#line=42-80', '#line=999999']) {
      const err = await refusal(get({ slug: `logs/days-segmented${anchor}` }, true));
      expect({ anchor, code: err.code }).toEqual({ anchor, code: 'segmented_page_owner_only' });
    }
  });

  // A page stored in segments is read only by the brain owner: the remote reader of one is the owner's own credential.
  test('past-EOF anchor emits clear notice with revision and source_id on inline and segmented pages', () => withCallerAccess({ owner: true }, async () => {
    const notices: Array<{ code: string; why: string }> = [];
    const r = await get({ slug: 'docs/short-note#line=500' }, true, notices);
    expect(r.slug).toBe('docs/short-note');
    expect(r.source_id).toBe('default');
    expect(typeof r.revision).toBe('string');
    expect(r.focus_line).toBe(500);
    expect(typeof r.notice).toBe('string');
    expect(r.notice).toContain('500');
    expect(r.notice).toContain('past end of page');
    expect(r.notice).toContain(r.revision);
    expect(notices.some(n => n.code === 'line_anchor_past_eof')).toBe(true);

    // N > total_lines even when N - 20 <= total_lines (30-line page, #line=40 -> from=20)
    const nearEof = await get({ slug: 'docs/medium-note#line=40' }, true);
    expect(nearEof.focus_line).toBe(40);
    expect(nearEof.notice).toContain('40');
    expect(nearEof.notice).toContain('past end of page');

    // Segmented past-EOF
    const segEof = await get({ slug: 'logs/days-segmented#line=999999' }, true);
    expect(segEof.source_id).toBe('default');
    expect(typeof segEof.revision).toBe('string');
    expect(segEof.notice).toContain('999999');
    expect(segEof.notice).toContain('past end of page');
  }));

  test('remote privacy projection: stripped Takes and private Facts never shift line numbers and never leak', async () => {
    // 1. Clean vs 25-line Takes fence
    const cleanLines = await projectionLines('notes/privacy-clean');
    const takesLines = await projectionLines('notes/privacy-takes');
    const cleanTarget = cleanLines.findIndex(l => l.includes('zzpublicanchorline'));
    expect(cleanTarget).toBeGreaterThan(1);
    expect(takesLines.findIndex(l => l.includes('zzpublicanchorline'))).toBe(cleanTarget);
    const rClean = await get({ slug: `notes/privacy-clean#line=${cleanTarget}-${cleanTarget}` }, true);
    const rTakes = await get({ slug: `notes/privacy-takes#line=${cleanTarget}-${cleanTarget}` }, true);
    expect(rTakes.line_start).toBe(cleanTarget);
    expect(rTakes.line_end).toBe(cleanTarget);
    expect(rTakes.window.text).toBe(rClean.window.text);
    expect(privateTokensIn(JSON.stringify(rTakes), { ledger: false })).toEqual([]);

    // 2. 1 private Fact vs 12 private Facts + 25 Takes lines: 0-line shift
    const smallLines = await projectionLines('notes/privacy-facts-small');
    const heavyLines = await projectionLines('notes/privacy-facts-heavy');
    const factsTarget = smallLines.findIndex(l => l.includes('zzpublicanchorline'));
    expect(heavyLines.findIndex(l => l.includes('zzpublicanchorline'))).toBe(factsTarget);
    const rSmall = await get({ slug: `notes/privacy-facts-small#line=${factsTarget}-${factsTarget}` }, true);
    const rHeavy = await get({ slug: `notes/privacy-facts-heavy#line=${factsTarget}-${factsTarget}` }, true);
    expect(rHeavy.line_start).toBe(factsTarget);
    expect(rHeavy.line_end).toBe(factsTarget);
    expect(rHeavy.window.text).toBe(rSmall.window.text);
    expect(rHeavy.window.text).toContain('zzpublicanchorline');
    expect(privateTokensIn(JSON.stringify(rHeavy), { ledger: false })).toEqual([]);

    // 3. Private page stays indistinguishable from missing
    const privFull = await refusal(get({ slug: 'notes/hidden-example' }, true));
    const privLine = await refusal(get({ slug: 'notes/hidden-example#line=1' }, true));
    expect(privLine.code).toBe(privFull.code);
    expect(privLine.message).toBe(privFull.message);
  });

  test('CLI wantsWholePage returns false for anchored slugs and formatGetPage handles partial window cleanly', async () => {
    expect(wantsWholePage({ slug: 'docs/auth-spec' })).toBe(true);
    expect(wantsWholePage({ slug: 'docs/auth-spec#line=42' })).toBe(false);
    expect(wantsWholePage({ slug: 'docs/auth-spec#line=42-80' })).toBe(false);
    expect(wantsWholePage({ slug: 'docs/auth-spec#overview' })).toBe(true);

    const r = await get({ slug: 'docs/auth-spec#line=42-44' }, false);
    const stderr: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let rendered = '';
    try { rendered = formatGetPage(r); } finally { process.stderr.write = origWrite; }
    expect(rendered).toBe(r.window.text);
    expect(stderr.join('')).toContain('lines 42-44');
  });
});

describe('delivery-time line_start / line_end', () => {
  const windowPlan = (unit: 'window' | 'section' | 'page' = 'window'): EvidencePlan => ({
    requestedUnit: unit,
    unit,
    window: 1,
    budgetTokens: 20_000,
    explicitUnit: true,
    budgetExplicit: false,
    packing: 'off',
  });

  async function chunkHit(slug: string, needle: string, score = 0.9): Promise<SearchResult> {
    const rows = await engine.executeRaw<{ page_id: number; id: number; chunk_index: number; chunk_text: string; chunk_source: string; title: string; type: string }>(
      `SELECT p.id AS page_id, c.id, c.chunk_index, c.chunk_text, c.chunk_source, p.title, p.type
       FROM pages p JOIN content_chunks c ON c.page_id = p.id
       WHERE p.source_id = 'default' AND p.slug = $1 AND strpos(c.chunk_text, $2) > 0
       ORDER BY c.chunk_index LIMIT 1`,
      [slug, needle],
    );
    const row = rows[0];
    expect(row, `chunk for ${slug} containing ${needle}`).toBeDefined();
    return {
      slug,
      page_id: Number(row!.page_id),
      title: row!.title,
      type: row!.type as SearchResult['type'],
      chunk_text: row!.chunk_text,
      chunk_source: row!.chunk_source as SearchResult['chunk_source'],
      chunk_id: Number(row!.id),
      chunk_index: Number(row!.chunk_index),
      score,
      stale: false,
      source_id: 'default',
    };
  }

  test('inline expanded delivery computes exact 1-based line_start/line_end matching get_page #line= round-trip', async () => {
    const hit = await chunkHit('docs/auth-spec', 'item-42');
    const { results } = await deliverEvidence(engine, [hit], windowPlan('window'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    expect(results.length).toBe(1);
    const row = results[0]!;
    expect(typeof row.line_start).toBe('number');
    expect(typeof row.line_end).toBe('number');
    expect(row.line_start!).toBeGreaterThanOrEqual(1);
    expect(row.line_end!).toBeGreaterThanOrEqual(row.line_start!);

    // Round-trip via get_page slug#line=start-end
    const jumped = await get({ slug: `${row.slug}#line=${row.line_start}-${row.line_end}` }, true);
    expect(jumped.window.text.trim()).toBe(row.chunk_text.trim());
    expect(jumped.window.text).toContain('item-42');
  });

  test('remote privacy projection in deliverEvidence: stripped Takes/private-Facts never shift line_start/line_end', async () => {
    for (const [aSlug, bSlug] of [
      ['notes/privacy-clean', 'notes/privacy-takes'],
      ['notes/privacy-facts-small', 'notes/privacy-facts-heavy'],
    ] as const) {
      const aHit = await chunkHit(aSlug, 'zzpublicanchorline');
      const bHit = await chunkHit(bSlug, 'zzpublicanchorline');
      const aOut = await deliverEvidence(engine, [aHit], windowPlan('section'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
      const bOut = await deliverEvidence(engine, [bHit], windowPlan('section'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });

      const a = aOut.results[0]!;
      const b = bOut.results[0]!;
      expect(b.line_start, bSlug).toBe(a.line_start);
      expect(b.line_end, bSlug).toBe(a.line_end);
      expect(privateTokensIn(b.chunk_text, { ledger: false })).toEqual([]);
      const jumped = await get({ slug: `${b.slug}#line=${b.line_start}-${b.line_end}` }, true);
      expect(jumped.window.text.trim()).toBe(b.chunk_text.trim());
    }
  });

  test('disjoint inline multi-hit block emits primary verified hit range, never a cross-gap bounding span', async () => {
    const first = await chunkHit('docs/disjoint-inline', 'zzinlinefirsthit', 0.95);
    const second = await chunkHit('docs/disjoint-inline', 'zzinlinesecondhit', 0.85);
    const { results } = await deliverEvidence(engine, [first, second], windowPlan('window'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    expect(results.length).toBe(1);
    const row = results[0]!;
    expect(row.chunk_text).toContain(EVIDENCE_OMISSION);
    expect(row.line_start).toBeDefined();
    expect(row.line_end).toBeDefined();
    // Primary hit is in the early section (lines <= 20), late hit is past line 80 — span must NOT bridge across the gap.
    expect(row.line_end!).toBeLessThan(30);
    const jumped = await get({ slug: `${row.slug}#line=${row.line_start}-${row.line_end}` }, true);
    expect(jumped.window.text).toContain('zzinlinefirsthit');
    expect(jumped.window.text).not.toContain('zzinlinesecondhit');
  });

  // A page stored in segments is read only by the brain owner: the remote reader of one is the owner's own credential.
  test('segmented single-hit and disjoint multi-run blocks compute exact absolute line_start/line_end without bridging runs', () => withCallerAccess({ owner: true }, async () => {
    const segFirst = await chunkHit('logs/days-segmented', 'zzsegfirsthit', 0.95);
    const segSecond = await chunkHit('logs/days-segmented', 'zzsegsecondhit', 0.85);
    const inlFirst = await chunkHit('logs/days-inline', 'zzsegfirsthit', 0.95);

    // Single hit matches inline twin and round-trips through get_page #line=
    const segSingle = (await assembleOp.handler(makeCtx(true), {
      hits: [{ source_id: 'default', slug: 'logs/days-segmented', chunk_id: segFirst.chunk_id }],
      return_unit: 'window',
      return_window: 1,
      token_budget: 20_000,
    }) as { results: Array<Record<string, any>> }).results[0]!;
    const inlSingle = (await assembleOp.handler(makeCtx(true), {
      hits: [{ source_id: 'default', slug: 'logs/days-inline', chunk_id: inlFirst.chunk_id }],
      return_unit: 'window',
      return_window: 1,
      token_budget: 20_000,
    }) as { results: Array<Record<string, any>> }).results[0]!;
    expect(segSingle.line_start).toBe(inlSingle.line_start);
    expect(segSingle.line_end).toBe(inlSingle.line_end);
    const jumpedSingle = await get({ slug: `logs/days-segmented#line=${segSingle.line_start}-${segSingle.line_end}` }, true);
    expect(jumpedSingle.window.text.trim()).toBe(segSingle.chunk_text.trim());

    // Disjoint multi-run: two hits ~20,000 lines apart — must emit primary verified hit's range ONLY
    const segMulti = (await assembleOp.handler(makeCtx(true), {
      hits: [
        { source_id: 'default', slug: 'logs/days-segmented', chunk_id: segFirst.chunk_id },
        { source_id: 'default', slug: 'logs/days-segmented', chunk_id: segSecond.chunk_id },
      ],
      return_unit: 'window',
      return_window: 1,
      token_budget: 20_000,
    }) as { results: Array<Record<string, any>> }).results[0]!;
    expect(segMulti.chunk_text).toContain(EVIDENCE_OMISSION);
    expect(segMulti.line_start).toBeDefined();
    expect(segMulti.line_end).toBeDefined();
    expect(segMulti.line_end! - segMulti.line_start!).toBeLessThan(200);
    expect(segMulti.line_end!).toBeLessThan(2000);
    const jumpedMulti = await get({ slug: `logs/days-segmented#line=${segMulti.line_start}-${segMulti.line_end}` }, true);
    expect(jumpedMulti.window.text).toContain('zzsegfirsthit');
    expect(jumpedMulti.window.text).not.toContain('zzsegsecondhit');
  }));

  test('omits line_start/line_end on fallback, unverified, and redacted blocks', async () => {
    // Fallback block (missing page_id)
    const missingHit: SearchResult = {
      slug: 'docs/missing',
      page_id: 999_999,
      title: 'Missing',
      type: 'note',
      chunk_text: 'unanchored fallback chunk text here',
      chunk_source: 'compiled_truth',
      chunk_id: 999_999,
      chunk_index: 0,
      score: 0.5,
      stale: false,
      source_id: 'default',
    };
    const fb = await deliverEvidence(engine, [{ ...missingHit, page_id: 0 }], windowPlan('window'), { sourceId: 'default', excludePrivate: true }, { liveHits: true });
    expect(fb.results[0]?.line_start).toBeUndefined();
    expect(fb.results[0]?.line_end).toBeUndefined();

    // Unverified anchor (chunk_id not in page chunks and chunk_text does not appear in page -> positional fallback, mapped=false)
    const realHit = await chunkHit('docs/auth-spec', 'item-42');
    const unverifiedHit: SearchResult = { ...realHit, chunk_id: 888_888, chunk_text: 'completely stale text absent from current page revision' };
    const unv = await deliverEvidence(engine, [unverifiedHit], windowPlan('window'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    expect(unv.results[0]?.delivered.unmapped_chunk_ids).toContain(888_888);
    expect(unv.results[0]?.line_start).toBeUndefined();
    expect(unv.results[0]?.line_end).toBeUndefined();

    // Redacted block (secret redacted -> redaction_unmapped)
    const secHit = await chunkHit('docs/redacted-evidence', 'zzredactedhit');
    const red = await deliverEvidence(engine, [secHit], windowPlan('window'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    expect(red.delivery.fallbacks).toContain('redaction_unmapped');
    expect(red.results[0]?.line_start).toBeUndefined();
    expect(red.results[0]?.line_end).toBeUndefined();
  });

  test('leanRow whitelists line_start/line_end and CLI formatSearchRow renders #line=N[-M]', () => {
    const kept = leanRow({
      slug: 'docs/auth-spec',
      title: 'Auth Spec',
      type: 'note',
      chunk_text: 'snippet',
      score: 0.75,
      source_id: 'default',
      chunk_id: 1,
      page_id: 1,
      line_start: 42,
      line_end: 80,
    });
    expect(kept.line_start).toBe(42);
    expect(kept.line_end).toBe(80);
    expect(kept.page_id).toBeUndefined();

    const omitted = leanRow({ slug: 'docs/auth-spec', title: 'Auth Spec', type: 'note', chunk_text: 'snippet', score: 0.75, source_id: 'default', chunk_id: 1 });
    expect('line_start' in omitted).toBe(false);
    expect('line_end' in omitted).toBe(false);

    expect(formatSearchRow({ slug: 'docs/auth-spec', score: 0.5, chunk_text: 'hello', line_start: 42, line_end: 80 } as never))
      .toBe('[0.5000] docs/auth-spec#line=42-80 -- hello');
    expect(formatSearchRow({ slug: 'docs/auth-spec', score: 0.5, chunk_text: 'hello', line_start: 42, line_end: 42 } as never))
      .toBe('[0.5000] docs/auth-spec#line=42 -- hello');
    expect(formatSearchRow({ slug: 'docs/auth-spec', score: 0.5, chunk_text: 'hello' } as never))
      .toBe('[0.5000] docs/auth-spec -- hello');
    expect(formatSearchRow({ result_type: 'fact', fact_id: '7', page_slug: 'people/alice-example', score: 0.5, chunk_text: 'hello', line_start: 1, line_end: 2 } as never))
      .toBe('[0.5000] fact:7 people/alice-example -- hello');
  });

  test('MCP starter search (return_unit: window) emits lean line_start/line_end and chunk omits them', async () => {
    const opts: DispatchOpts = {
      remote: true,
      transport: 'http',
      sourceId: 'default',
      surface: 'starter',
      surfaceCeiling: 'full',
      allowedOps: allowedOpNames(operations, 'starter'),
      auth: { token: 't', clientId: 'starter-search', clientName: 's', scopes: ['read'], expiresAt: Date.now() / 1000 + 3600 },
    };
    const winRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'search', { query: 'item-42', return_unit: 'window' }, opts));
    expect(winRes.isError).not.toBe(true);
    const winRows = JSON.parse(winRes.content[0]!.text) as Array<Record<string, any>>;
    const target = winRows.find(r => r.slug === 'docs/auth-spec');
    expect(target).toBeDefined();
    expect(typeof target!.line_start).toBe('number');
    expect(typeof target!.line_end).toBe('number');
    expect(target!.page_id).toBeUndefined();

    // Starter jump directly using returned line_start/line_end
    const jumpRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'get_page', { slug: `${target!.slug}#line=${target!.line_start}-${target!.line_end}` }, opts));
    expect(jumpRes.isError).not.toBe(true);
    const jumped = JSON.parse(jumpRes.content[0]!.text) as Record<string, any>;
    expect(jumped.window.text).toContain('item-42');

    // Bare return_unit: chunk omits line_start/line_end
    const chunkRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'search', { query: 'item-42', return_unit: 'chunk' }, opts));
    expect(chunkRes.isError).not.toBe(true);
    const chunkRows = JSON.parse(chunkRes.content[0]!.text) as Array<Record<string, any>>;
    const chunkTarget = chunkRows.find(r => r.slug === 'docs/auth-spec');
    expect(chunkTarget).toBeDefined();
    expect(chunkTarget!.line_start).toBeUndefined();
    expect(chunkTarget!.line_end).toBeUndefined();
    expect(typeof chunkTarget!.chunk_id).toBe('number');
  });

  test('capDeliveredSnippets tightens line_end when clipped and drops lines when verified match is cut away', async () => {
    const hit = await chunkHit('docs/disjoint-inline', 'zzinlinesecondhit');
    const delivered = await deliverEvidence(engine, [hit], windowPlan('window'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    const row = delivered.results[0]!;
    expect(row.line_start).toBeDefined();
    expect(row.line_end).toBeDefined();
    const matchStart = row.delivered.match_spans[0]!.start;
    expect(matchStart).toBeGreaterThan(20);

    // Clip AFTER the match starts but BEFORE the full block ends -> line_end tightens
    const midCap = Math.min(row.chunk_text.length - 40, matchStart + 80);
    if (midCap > matchStart + 10) {
      const clipped = capDeliveredSnippets([row], midCap, { ...delivered.delivery, fallbacks: [...delivered.delivery.fallbacks] });
      expect(clipped[0]!.line_start).toBe(row.line_start);
      expect(clipped[0]!.line_end!).toBeLessThanOrEqual(row.line_end!);
      expect(clipped[0]!.line_end!).toBeGreaterThanOrEqual(row.line_start!);
    }

    // Clip BEFORE the match starts -> match_spans becomes empty, so line_start/line_end MUST be omitted
    const earlyClipped = capDeliveredSnippets([row], Math.max(1, matchStart - 5), { ...delivered.delivery, fallbacks: [...delivered.delivery.fallbacks] });
    expect(earlyClipped[0]!.delivered?.match_spans).toEqual([]);
    expect(earlyClipped[0]!.line_start).toBeUndefined();
    expect(earlyClipped[0]!.line_end).toBeUndefined();
  });

  // A page stored in segments is read only by the brain owner: the remote reader of one is the owner's own credential.
  test('segmented page with active withdrawal/purge/hold ledger computes exact post-overlay line_start/line_end', () => withCallerAccess({ owner: true }, async () => {
    await engine.setConfig('pages.segmented_storage', 'on');
    const rng = mulberry32(909);
    const slug = 'chat/seg-ledger-lines';
    const content = pageContent(`${privacyText(rng, 650_000)}\nzzsegledgerneedle verified line anchor\n${privacyText(rng, 650_000)}`);
    const pageId = await importSegmented(engine, slug, content);
    await seedLedger(engine, slug);
    await engine.executeRaw('UPDATE pages SET knowledge_revision=gen_random_uuid(), text_projection_revision=NULL WHERE id=$1', [pageId]);
    await engine.executeRaw('DELETE FROM content_chunks WHERE page_id=$1', [pageId]);
    expect((await buildSegmentedProjection(engine, { sourceId: 'default', slug })).sealed).toBe(true);

    const [hitRow] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM content_chunks WHERE page_id = $1 AND strpos(chunk_text, 'zzsegledgerneedle') > 0 ORDER BY chunk_index LIMIT 1`,
      [pageId],
    );
    expect(hitRow).toBeDefined();
    const out = await assembleOp.handler(makeCtx(true), {
      hits: [{ source_id: 'default', slug, chunk_id: Number(hitRow!.id) }],
      return_unit: 'window',
      return_window: 1,
      token_budget: 20_000,
    }) as { results: Array<Record<string, any>> };
    const block = out.results[0]!;
    expect(privateTokensIn(block.chunk_text, { ledger: true })).toEqual([]);
    expect(typeof block.line_start).toBe('number');
    expect(typeof block.line_end).toBe('number');

    const proj = (await inlineProjection(engine, slug, pageId)).toString('utf8');
    const projLines = ['', ...proj.split('\n')];
    const needleLine = projLines.findIndex(l => l.includes('zzsegledgerneedle'));
    expect(needleLine).toBeGreaterThanOrEqual(block.line_start);
    expect(needleLine).toBeLessThanOrEqual(block.line_end);

    const jumped = await get({ slug: `${slug}#line=${block.line_start}-${block.line_end}` }, true);
    expect(privateTokensIn(jumped.window.text, { ledger: true })).toEqual([]);
    expect(jumped.window.text).toContain('zzsegledgerneedle');
  }));

  test('deliveredBlockLineRange omits line_start/line_end when a segmented run lacks a verified lineStart', () => {
    const singleRun = deliveredBlockLineRange(
      {
        unit: 'window',
        doc: {
          text: 'alpha line\nbeta line\n',
          pieces: [{ run: 0, start: 0, end: 21 }],
          runs: [{ baseOffset: 0, lineStart: undefined }],
        },
        anchors: [{ chunk_id: 1, mapped: true, pieces: [0], start: 0, end: 21 }],
        selected: new Set([0]),
      },
      [0],
      0,
    );
    expect(singleRun).toBeUndefined();

    const disjointRun = deliveredBlockLineRange(
      {
        unit: 'window',
        doc: {
          text: 'first hit line\nsecond hit line\n',
          pieces: [
            { run: 0, start: 0, end: 15 },
            { run: 1, start: 15, end: 31 },
          ],
          runs: [
            { baseOffset: 0, lineStart: undefined },
            { baseOffset: 15, lineStart: 400 },
          ],
        },
        anchors: [
          { chunk_id: 1, mapped: true, pieces: [0], start: 0, end: 15 },
          { chunk_id: 2, mapped: true, pieces: [1], start: 15, end: 31 },
        ],
        selected: new Set([0, 1]),
      },
      [0, 1],
      0,
    );
    expect(disjointRun).toBeUndefined();
  });

  test('remote world-only hideHeld parity: held facts rows never shift search line_start/line_end relative to get_page', async () => {
    const world1 = { rowNum: 1, claim: 'Alice example lives in Turin', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true };
    const held2 = { rowNum: 2, claim: 'Alice example keeps bees zzheldcanary', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true };
    const held3 = { rowNum: 3, claim: 'Alice example gardens zzheldcanarytwo', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true };
    const filler = Array.from({ length: 45 }, (_, i) => `Background line ${i + 1}: neutral filler text to ensure the Notes section sits in its own chunk.`).join('\n');
    const tail = `\n\n## Background\n\n${filler}\n\n## Notes\n\nTarget paragraph zzheldafterline verifying zero line shift.\n`;
    const cleanMd = serializeMarkdown(
      { title: 'Held Clean', type: 'note' },
      `# Held Clean\n\n## Facts\n\n${renderFactsTable([world1] as never)}${tail}`,
      '',
      { type: 'note', title: 'Held Clean', tags: [] },
    );
    const heldMd = serializeMarkdown(
      { title: 'Held Clean', type: 'note' },
      `# Held Clean\n\n## Facts\n\n${renderFactsTable([world1, held2, held3] as never)}${tail}`,
      '',
      { type: 'note', title: 'Held Clean', tags: [] },
    );
    await importFromContent(engine, 'notes/held-facts-clean', cleanMd, { sourceId: 'default', noEmbed: true });
    await importFromContent(engine, 'notes/held-facts-rows', heldMd, { sourceId: 'default', noEmbed: true });
    // Store rows 2 and 3 narrower (private) in facts table so world-only callers hold them (GST-2891)
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
       VALUES
         ('default', 'notes/held-facts-rows', $1, 'fact', 'private', 'fixture', 'notes/held-facts-rows', 2),
         ('default', 'notes/held-facts-rows', $2, 'fact', 'private', 'fixture', 'notes/held-facts-rows', 3)`,
      [held2.claim, held3.claim],
    );

    const cleanHit = await chunkHit('notes/held-facts-clean', 'zzheldafterline');
    const heldHit = await chunkHit('notes/held-facts-rows', 'zzheldafterline');

    const cleanRemote = await deliverEvidence(engine, [cleanHit], windowPlan('section'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    const heldRemote = await deliverEvidence(engine, [heldHit], windowPlan('section'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    const cRow = cleanRemote.results[0]!;
    const hRow = heldRemote.results[0]!;
    expect(hRow.chunk_text).not.toContain('zzheldcanary');
    expect(hRow.line_start).toBeDefined();
    expect(hRow.line_end).toBeDefined();
    // Exact parity with clean page (zero held-row shift, zero count leak)
    expect(hRow.line_start).toBe(cRow.line_start);
    expect(hRow.line_end).toBe(cRow.line_end);

    // Round-trip into get_page slug#line=N-M for the same remote caller
    const jumped = await get({ slug: `notes/held-facts-rows#line=${hRow.line_start}-${hRow.line_end}` }, true);
    expect(jumped.window.text).toContain('zzheldafterline');
    expect(jumped.window.text).not.toContain('zzheldcanary');
    expect(jumped.line_start).toBe(hRow.line_start);
    expect(jumped.line_end).toBe(hRow.line_end);

    // Trusted local CLI sees the held rows (requireSafeChunks: false), so local line_start is +2 higher
    const heldLocal = await deliverEvidence(engine, [heldHit], windowPlan('section'), { sourceId: 'default', excludePrivate: false, requireSafeChunks: false }, { liveHits: true });
    expect(heldLocal.results[0]!.line_start).toBe(hRow.line_start! + 2);

    // Short page where held rows share the hit's single chunk: assemble_evidence strips held rows and fails closed (omits line_start/line_end)
    const shortHeldMd = serializeMarkdown(
      { title: 'Short Held', type: 'note' },
      `# Short Held\n\n## Facts\n\n${renderFactsTable([world1, held2] as never)}\n\n## Notes\n\nzzshortheldhit\n`,
      '',
      { type: 'note', title: 'Short Held', tags: [] },
    );
    await importFromContent(engine, 'notes/held-facts-short', shortHeldMd, { sourceId: 'default', noEmbed: true });
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
       VALUES ('default', 'notes/held-facts-short', $1, 'fact', 'private', 'fixture', 'notes/held-facts-short', 2)`,
      [held2.claim],
    );
    const shortHit = await chunkHit('notes/held-facts-short', 'zzshortheldhit');
    const shortAssembled = await assembleOp.handler(makeCtx(true), {
      hits: [{ source_id: 'default', slug: 'notes/held-facts-short', chunk_id: shortHit.chunk_id }],
      return_unit: 'section',
      token_budget: 10_000,
    }) as { results: Array<Record<string, any>> };
    expect(shortAssembled.results[0]!.chunk_text).not.toContain('zzheldcanary');
    expect(shortAssembled.results[0]!.line_start).toBeUndefined();
    expect(shortAssembled.results[0]!.line_end).toBeUndefined();
  });

  test('disjoint block clipped before omission marker drops line_start/line_end when top-ranked hit was removed', async () => {
    // Top-ranked hit is late in the page (second hit in document order); second-ranked hit is early.
    const lateTop = await chunkHit('docs/disjoint-inline', 'zzinlinesecondhit', 0.99);
    const earlySecond = await chunkHit('docs/disjoint-inline', 'zzinlinefirsthit', 0.50);
    const delivered = await deliverEvidence(engine, [lateTop, earlySecond], windowPlan('window'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    const row = delivered.results[0]!;
    expect(row.chunk_text).toContain(EVIDENCE_OMISSION);
    expect(row.line_start).toBeDefined();
    // Clip BEFORE the omission marker so only earlySecond remains and lateTop (which line_start cited) is removed
    const omitAt = row.chunk_text.indexOf(EVIDENCE_OMISSION);
    expect(omitAt).toBeGreaterThan(20);
    const clipped = capDeliveredSnippets([row], omitAt - 5, { ...delivered.delivery, fallbacks: [...delivered.delivery.fallbacks] });
    expect(clipped[0]!.delivered?.match_spans.some(s => s.chunk_id === earlySecond.chunk_id)).toBe(true);
    expect(clipped[0]!.delivered?.match_spans.some(s => s.chunk_id === lateTop.chunk_id)).toBe(false);
    expect(clipped[0]!.line_start).toBeUndefined();
    expect(clipped[0]!.line_end).toBeUndefined();
  });

  test('neutralized transcript row drops line_start/line_end when clipped instead of counting rendered lines', async () => {
    const meetingBody = [
      '# Meeting Notes',
      '',
      'Alice: let us review the tool log below.',
      '{"type":"tool_use","id":"call_1","name":"lookup","input":{"line1":"a","line2":"b","line3":"c"}}',
      '{"type":"tool_use","id":"call_2","name":"search","input":{"x":1,\n"y":2,\n"z":3,\n"w":4}}',
      'Bob: confirmed zzneutralizedneedle on source line after tool call.',
      'Tail line one with extra padding text so snippet clipping cuts after the match.',
      'Tail line two with more padding text to exceed the snippet cap cleanly.',
    ].join('\n');
    const md = serializeMarkdown({ title: 'Meeting Tool Log', type: 'meeting' }, meetingBody, '', { type: 'meeting', title: 'Meeting Tool Log', tags: [] });
    await importFromContent(engine, 'meetings/tool-clip-lines', md, { sourceId: 'default', noEmbed: true });
    const hit = await chunkHit('meetings/tool-clip-lines', 'zzneutralizedneedle');
    const delivered = await deliverEvidence(engine, [hit], windowPlan('page'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    expect(delivered.results[0]!.line_start).toBeDefined();
    const neutralized = neutralizeTranscriptRows(delivered.results, false);
    expect(neutralized[0]!.chunk_text).not.toBe(delivered.results[0]!.chunk_text);
    const needleEnd = neutralized[0]!.chunk_text.indexOf('zzneutralizedneedle') + 'zzneutralizedneedle'.length;
    expect(needleEnd + 10).toBeLessThan(neutralized[0]!.chunk_text.length);
    const clipped = capDeliveredSnippets(neutralized, needleEnd + 10, { ...delivered.delivery, fallbacks: [...delivered.delivery.fallbacks] });
    expect(clipped[0]!.delivered?.truncated).toBe(true);
    expect(clipped[0]!.line_start).toBeUndefined();
    expect(clipped[0]!.line_end).toBeUndefined();
  });

  test('contiguous block >500 lines emits valid <=500-line hit range and CLI never prints an unparseable range', async () => {
    const lines600 = Array.from({ length: 560 }, (_, i) => i === 299 ? 'Line 300: zzover500needle target' : `Line ${i + 1}: short`).join('\n');
    const md = serializeMarkdown({ title: 'Short 560', type: 'note' }, `# Short 560\n${lines600}\n`, '', { type: 'note', title: 'Short 560', tags: [] });
    await importFromContent(engine, 'docs/over-500-lines', md, { sourceId: 'default', noEmbed: true });
    const hit = await chunkHit('docs/over-500-lines', 'zzover500needle');
    const delivered = await deliverEvidence(engine, [hit], windowPlan('page'), { sourceId: 'default', excludePrivate: true, requireSafeChunks: true }, { liveHits: true });
    const row = delivered.results[0]!;
    expect(row.line_start).toBeDefined();
    expect(row.line_end).toBeDefined();
    expect(row.line_end! - row.line_start! + 1).toBeLessThanOrEqual(MAX_LINE_ANCHOR_SPAN);
    const roundTrip = await get({ slug: `docs/over-500-lines#line=${row.line_start}-${row.line_end}` }, true);
    expect(roundTrip.window.text).toContain('zzover500needle');

    // CLI formatter defense-in-depth: even if given a >500-line span, it renders bare #line=<start>
    const formatted = formatSearchRow({ ...row, line_start: 1, line_end: 600 });
    expect(formatted).toContain('docs/over-500-lines#line=1 ');
    expect(formatted).not.toContain('#line=1-600');
  });

  test('bare #line=N on long-line page shifts start to focus line so focus_line is always inside returned window', async () => {
    const giantLine1 = 'A'.repeat(45_000);
    const filler = Array.from({ length: 19 }, (_, i) => `Line ${i + 2}: medium`);
    const body = [giantLine1, ...filler, 'Line 21: zzfocuslinemarker exact focus target', 'Line 22: after focus'].join('\n');
    const md = serializeMarkdown({ title: 'Long Lines', type: 'note' }, body, '', { type: 'note', title: 'Long Lines', tags: [] });
    await importFromContent(engine, 'docs/long-lines-focus', md, { sourceId: 'default', noEmbed: true });
    const res = await get({ slug: 'docs/long-lines-focus#line=21' }, true);
    expect(res.focus_line).toBe(21);
    expect(res.line_start).toBeLessThanOrEqual(21);
    expect(res.line_end).toBeGreaterThanOrEqual(21);
    expect(res.window.text).toContain('zzfocuslinemarker');
  });

  test('wantsWholePage honors exact literal #line= slug refusal while staying false for anchored slugs', () => {
    const literalErr = { fix: { mcp: { arguments: { slug: 'notes/literal#line=10', source_id: 'default' } } } };
    expect(wantsWholePage({ slug: 'notes/literal#line=10' })).toBe(false);
    expect(wantsWholePage({ slug: 'notes/literal#line=10' }, literalErr)).toBe(true);
    expect(wantsWholePage({ slug: 'docs/auth-spec#line=10' }, { fix: { mcp: { arguments: { slug: 'docs/auth-spec' } } } })).toBe(false);
  });

  test('refuses #line= with around_chunk_id or bytes and resolves soft-deleted literal #line= under known_as_of', async () => {
    const errChunk = await refusal(get({ slug: 'docs/auth-spec#line=42', around_chunk_id: 1 }, true));
    expect(errChunk.code).toBe('invalid_params');
    const errBytes = await refusal(get({ slug: 'docs/auth-spec#line=42', bytes: { offset: 0, length: 100 } }, true));
    expect(errBytes.code).toBe('invalid_params');

    // Soft-deleted literal #line= slug resolves from the belief ledger under local known_as_of
    const litSlug = 'notes/hist-lit#line=7';
    const litMd = serializeMarkdown({ title: 'Hist Literal', type: 'note' }, '# Hist Literal\n\nHistorical literal body zzhistlit.', '', { type: 'note', title: 'Hist Literal', tags: [] });
    await importFromContent(engine, litSlug, litMd, { sourceId: 'default', noEmbed: true });
    await enableBeliefLedger(engine, 'default');
    const [{ ts: t1 }] = await engine.executeRaw<{ ts: string }>(`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts`);
    await new Promise(r => setTimeout(r, 25));
    await engine.executeRaw(`UPDATE pages SET deleted_at = NOW() WHERE source_id = 'default' AND slug = $1`, [litSlug]);
    const histRes = await get({ slug: litSlug, known_as_of: t1, source_id: 'default' }, false);
    expect(histRes.slug).toBe(litSlug);
    expect(histRes.deleted).toBe(false);
    expect(histRes.event).toBe('baseline');

    const badAsOf = await refusal(get({ slug: 'docs/auth-spec#line=42', as_of: '2025-06-01' }, true));
    expect(badAsOf.code).toBe('invalid_params');
    expect(badAsOf.message).toContain('cannot be combined with as_of');
    const badKnownAsOf = await refusal(get({ slug: 'docs/auth-spec#line=42', known_as_of: t1, source_id: 'default' }, true));
    expect(badKnownAsOf.code).toBe('invalid_params');
    expect(badKnownAsOf.message).toContain('cannot be combined with known_as_of');
  });

  test('NFD/NFC exact-spelling resolution on anchored slugs opens the same page as unanchored get_page', async () => {
    const nfdSlug = 'notes/cafe\u0301-anchor';
    const nfcSlug = 'notes/caf\u00e9-anchor';
    const nfdMd = serializeMarkdown({ title: 'Decomposed page', type: 'note' }, '# Decomposed page\n\nLine 2 decomposed marker.\nLine 3 decomposed.', '', { type: 'note', title: 'Decomposed page', tags: [] });
    const nfcMd = serializeMarkdown({ title: 'Composed page', type: 'note' }, '# Composed page\n\nLine 2 composed marker.\nLine 3 composed.', '', { type: 'note', title: 'Composed page', tags: [] });
    await withStoredSlug(nfdSlug, () => importFromContent(engine, nfdSlug, nfdMd, { sourceId: 'default', noEmbed: true }));
    await importFromContent(engine, nfcSlug, nfcMd, { sourceId: 'default', noEmbed: true });

    const plain = await get({ slug: nfdSlug, source_id: 'default' }, true);
    const anchored = await get({ slug: `${nfdSlug}#line=1-3`, source_id: 'default' }, true);
    expect(plain.slug).toBe(nfdSlug);
    expect(anchored.slug).toBe(nfdSlug);
    expect(anchored.window.text).toContain('Decomposed page');
    expect(anchored.window.text).not.toContain('Composed page');

    // A soft-deleted NFC literal tombstone must not hijack an active NFD anchored read
    const tombSlug = `${nfcSlug}#line=1-3`;
    const tombMd = serializeMarkdown({ title: 'Deleted Literal', type: 'note' }, '# Deleted Literal\n\nTombstone.', '', { type: 'note', title: 'Deleted Literal', tags: [] });
    await importFromContent(engine, tombSlug, tombMd, { sourceId: 'default', noEmbed: true });
    await engine.executeRaw(`UPDATE pages SET deleted_at = NOW() WHERE source_id = 'default' AND slug = $1`, [tombSlug]);
    const anchoredAfterTomb = await get({ slug: `${nfdSlug}#line=1-3`, source_id: 'default' }, true);
    expect(anchoredAfterTomb.slug).toBe(nfdSlug);
    expect(anchoredAfterTomb.window.text).toContain('Decomposed page');
    expect(anchoredAfterTomb.window.text).not.toContain('Composed page');
  });

  test('neutralizeTranscriptRows -> redactRetrievalOutput -> capDeliveredSnippets/capEvidenceToBudget drops stale line coordinates', async () => {
    const bodyLines = [
      '# Third-Party Call',
      '',
      'Alice: opening context line.',
      '{"type":"tool_use","id":"call_r1","name":"search","input":{"a":1,\n"b":2,\n"c":3,\n"d":4}}',
      'Bob: confirmed zzredactneutralize on source line after tool call.',
      ...Array.from({ length: 10 }, (_, i) => `Speaker: extra padding line ${i + 6} to trigger snippet and budget clipping cleanly.`),
    ];
    const slug = 'meetings/redact-neutralize-clip';
    const md = serializeMarkdown({ title: 'Third-Party Call', type: 'meeting' }, bodyLines.join('\n'), '', { type: 'meeting', title: 'Third-Party Call', tags: [] });
    await importFromContent(engine, slug, md, { sourceId: 'default', noEmbed: true });
    const seed = await chunkHit(slug, 'zzredactneutralize');
    const delivered = await deliverEvidence(engine, [seed], windowPlan('window'), { sourceId: 'default', excludePrivate: false, requireSafeChunks: false }, { liveHits: true });
    expect(delivered.results[0]!.line_start).toBeGreaterThanOrEqual(1);

    const neutralized = neutralizeTranscriptRows(delivered.results, false);
    expect(neutralized[0]!.chunk_text).not.toBe(delivered.results[0]!.chunk_text);
    // Real production path: redactRetrievalOutput deep-copies every result including delivered
    const redacted = redactRetrievalOutput(neutralized, { delivery: { ...delivered.delivery } });
    expect(redacted.results[0]!.delivered).not.toBe(neutralized[0]!.delivered);

    const clippedSnippet = capDeliveredSnippets(redacted.results, 180, { ...redacted.meta.delivery, fallbacks: [...redacted.meta.delivery.fallbacks] });
    expect(clippedSnippet[0]!.line_start).toBeUndefined();
    expect(clippedSnippet[0]!.line_end).toBeUndefined();

    const budgetMeta = { ...redacted.meta.delivery, auto_packing: 'cap_only' as const, budget_tokens: 45, fallbacks: [...redacted.meta.delivery.fallbacks] };
    const clippedBudget = capEvidenceToBudget(redacted.results, budgetMeta, false, false);
    expect(clippedBudget[0]!.line_start).toBeUndefined();
    expect(clippedBudget[0]!.line_end).toBeUndefined();
  });

  // A page stored in segments is read only by the brain owner: the remote reader of one is the owner's own credential.
  test('failed confirmed(out) suppresses line_anchor_past_eof notice; NOTICE_CODES registers it and formatGetPage avoids duplicate stderr', () => withCallerAccess({ owner: true }, async () => {
    expect((NOTICE_CODES as Record<string, { kind: string }> ).line_anchor_past_eof?.kind).toBe('info');

    // Local CLI formatGetPage should not duplicate [gbrain] notice on stderr (applyCliOpNotices emits it)
    const stderrWrites: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: typeof process.stderr.write }).write = ((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      formatGetPage({ slug: 'docs/auth-spec', body: 'window', window: { text: 'hello' }, notice: 'Line 999 is past end of page' });
    } finally {
      process.stderr.write = origWrite;
    }
    expect(stderrWrites.join('')).not.toContain('Line 999 is past end of page');

    // Segmented past-EOF read whose pin fails confirmation must NOT emit line_anchor_past_eof
    const notices: Array<{ code: string; why: string }> = [];
    let pinQueries = 0;
    const mutatedEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async (sql: string, params?: unknown[]) => {
            const rows = await target.executeRaw(sql, params);
            if (typeof sql === 'string' && sql.startsWith('SELECT slug, body_generation, knowledge_revision')) {
              pinQueries++;
              if (Array.isArray(rows) && rows.length > 0) {
                return rows.map((r: Record<string, unknown>) => ({ ...r, revision: '00000000-0000-0000-0000-000000000000' }));
              }
            }
            return rows;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const ctx: OperationContext = {
      ...makeCtx(true, notices),
      engine: mutatedEngine,
    };
    const err = await refusal(getPageOp.handler(ctx, { slug: 'logs/days-segmented#line=999999', source_id: 'default' }));
    expect(pinQueries).toBeGreaterThanOrEqual(1);
    expect(err.canonical ?? err.code).toBe('revision_changed');
    expect(notices.some(n => n.code === 'line_anchor_past_eof')).toBe(false);
  }));

  test('preserves authorized exact rename alias containing #line= before stripping anchor', async () => {
    const baseSlug = 'notes/alias-base';
    const targetSlug = 'notes/renamed-literal-target';
    const aliasSlug = 'notes/alias-base#line=2';
    const baseMd = serializeMarkdown({ title: 'Unrelated Base', type: 'note' }, 'base line 1\nbase line 2\nbase line 3', '', { type: 'note', title: 'Unrelated Base', tags: [] });
    const targetMd = serializeMarkdown({ title: 'Renamed Target', type: 'note' }, '# Renamed Target\n\nMoved literal body zzrenamedtarget.', '', { type: 'note', title: 'Renamed Target', tags: [] });
    await importFromContent(engine, baseSlug, baseMd, { sourceId: 'default', noEmbed: true });
    await importFromContent(engine, targetSlug, targetMd, { sourceId: 'default', noEmbed: true });
    await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', $1, $2) ON CONFLICT DO NOTHING`, [aliasSlug, targetSlug]);

    const res = await get({ slug: aliasSlug, source_id: 'default' }, true);
    expect(res.slug).toBe(targetSlug);
    expect(res.compiled_truth).toContain('zzrenamedtarget');
  });

  test('known_as_of preserves coverage_from for authorized literal #line= slug while refusing anchored slug', async () => {
    const litSlug = 'notes/cov-lit#line=9';
    const litMd = serializeMarkdown({ title: 'Cov Literal', type: 'note' }, '# Cov Literal\n\nCoverage test body.', '', { type: 'note', title: 'Cov Literal', tags: [] });
    await importFromContent(engine, litSlug, litMd, { sourceId: 'default', noEmbed: true });
    await enableBeliefLedger(engine, 'default');

    const localLitErr = await refusal(get({ slug: litSlug, known_as_of: '2020-01-01T00:00:00Z', source_id: 'default' }, false));
    expect(localLitErr.code).toBe('coverage_from');
    const remoteLitErr = await refusal(get({ slug: litSlug, known_as_of: '2020-01-01T00:00:00Z', source_id: 'default' }, true));
    expect(remoteLitErr.code).toBe('coverage_from');

    const localAnchorErr = await refusal(get({ slug: 'docs/auth-spec#line=42', known_as_of: '2020-01-01T00:00:00Z', source_id: 'default' }, false));
    expect(localAnchorErr.code).toBe('invalid_params');
    const remoteAnchorErr = await refusal(get({ slug: 'docs/auth-spec#line=42', known_as_of: '2020-01-01T00:00:00Z', source_id: 'default' }, true));
    expect(remoteAnchorErr.code).toBe('invalid_params');
  });

  test('stale explicit range ending past EOF emits past-EOF notice', async () => {
    const shortSlug = 'notes/short-range-eof';
    const shortMd = serializeMarkdown({ title: 'Short Page', type: 'note' }, Array.from({ length: 10 }, (_, i) => `Short line ${i + 1}`).join('\n'), '', { type: 'note', title: 'Short Page', tags: [] });
    await importFromContent(engine, shortSlug, shortMd, { sourceId: 'default', noEmbed: true });

    const notices: Array<{ code: string; why: string }> = [];
    const res = await get({ slug: `${shortSlug}#line=1-20`, source_id: 'default' }, true, notices);
    expect(res.line_start).toBe(1);
    expect(res.line_end).toBe(10);
    expect(res.notice).toContain('extend past end of page');
    expect(res.notice).toContain(res.revision);
    expect(notices.some(n => n.code === 'line_anchor_past_eof')).toBe(true);
  });
});
