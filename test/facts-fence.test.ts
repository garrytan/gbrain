/**
 * v0.32.2 — facts-fence parser/renderer tests.
 *
 * Mirrors test/takes-fence.test.ts coverage: canonical happy path, lenient
 * hand-edits, malformed-row recovery, strikethrough semantics (superseded
 * vs forgotten — the Codex R2-#3 contract), pipe-escape round-trip, and
 * the privacy-aware stripFactsFence contract that the chunker (Layer A)
 * and get_page (Layer B) both consume.
 */

import { describe, test, expect } from 'bun:test';

import {
  parseFactsFence,
  renderFactsTable,
  upsertFactRow,
  stripFactsFence,
  FACTS_FENCE_BEGIN,
  FACTS_FENCE_END,
  type ParsedFact,
  type FactKind,
  type FactNotability,
} from '../src/core/facts-fence.ts';
import { splitBody } from '../src/core/markdown.ts';
import { strikeFenceRow } from '../src/core/facts/forget.ts';

// ─────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────

const minimalFact = (rowNum: number, overrides: Partial<ParsedFact> = {}): ParsedFact => ({
  rowNum,
  claim: 'A claim about something',
  kind: 'fact',
  confidence: 1.0,
  visibility: 'world',
  notability: 'medium',
  validFrom: '2026-01-01',
  active: true,
  ...overrides,
});

const wrapFenceBody = (rows: string): string => `# Page

Some preamble.

## Facts

${FACTS_FENCE_BEGIN}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows}
${FACTS_FENCE_END}
`;

// ─────────────────────────────────────────────────────────────────
// parseFactsFence
// ─────────────────────────────────────────────────────────────────

describe('parseFactsFence — canonical happy path', () => {
  test('returns empty + empty warnings when no fence is present', () => {
    const r = parseFactsFence('# Some page\n\nJust prose, no fence.');
    expect(r.facts).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  test('parses a clean single-row fence', () => {
    const body = wrapFenceBody(
      `| 1 | Founded Acme in 2017 | fact | 1.0 | world | high | 2017-01-01 |  | linkedin |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.warnings).toEqual([]);
    expect(r.facts).toHaveLength(1);
    expect(r.facts[0]).toMatchObject({
      rowNum: 1,
      claim: 'Founded Acme in 2017',
      kind: 'fact',
      confidence: 1.0,
      visibility: 'world',
      notability: 'high',
      validFrom: '2017-01-01',
      validUntil: undefined,
      source: 'linkedin',
      active: true,
    });
  });

  test('parses multi-row fence preserving row order', () => {
    const body = wrapFenceBody(
      `| 1 | First claim | fact | 1.0 | world | high | 2026-01-01 |  | src1 |  |
| 2 | Second claim | preference | 0.85 | private | medium | 2026-01-02 |  | src2 |  |
| 3 | Third claim | commitment | 0.5 | world | low | 2026-01-03 | 2026-12-31 | src3 |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(3);
    expect(r.facts.map(f => f.rowNum)).toEqual([1, 2, 3]);
    expect(r.facts[2]).toMatchObject({
      kind: 'commitment',
      validUntil: '2026-12-31',
    });
  });

  test('all six kinds parse', () => {
    const kinds: FactKind[] = ['event', 'preference', 'commitment', 'belief', 'fact', 'idea'];
    const body = wrapFenceBody(
      kinds.map((k, i) =>
        `| ${i + 1} | claim${i} | ${k} | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
      ).join('\n'),
    );
    const r = parseFactsFence(body);
    expect(r.facts.map(f => f.kind)).toEqual(kinds);
    expect(r.warnings).toEqual([]);
  });

  test('both visibility values parse', () => {
    const body = wrapFenceBody(
      `| 1 | private one | fact | 1.0 | private | medium | 2026-01-01 |  | src |  |
| 2 | world one | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts.map(f => f.visibility)).toEqual(['private', 'world']);
  });

  test('all three notability values parse', () => {
    const tiers: FactNotability[] = ['high', 'medium', 'low'];
    const body = wrapFenceBody(
      tiers.map((n, i) =>
        `| ${i + 1} | claim | fact | 1.0 | world | ${n} | 2026-01-01 |  | src |  |`,
      ).join('\n'),
    );
    const r = parseFactsFence(body);
    expect(r.facts.map(f => f.notability)).toEqual(tiers);
  });
});

describe('parseFactsFence — strikethrough semantics (Codex R2-#3 contract)', () => {
  test('strikethrough + "superseded by #N" context → supersededBy populated', () => {
    const body = wrapFenceBody(
      `| 1 | ~~Old claim~~ | fact | 0.8 | world | medium | 2026-01-01 |  | src | superseded by #2 |
| 2 | New claim | fact | 0.9 | world | medium | 2026-06-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts[0]).toMatchObject({
      claim: 'Old claim',  // strikethrough markers stripped
      active: false,
      supersededBy: 2,
      forgotten: false,
    });
    expect(r.facts[1].active).toBe(true);
  });

  test('struck multiline rows stay inactive after a render/parse round trip', () => {
    const rendered = renderFactsTable([
      minimalFact(1, { claim: 'Old\n- a\n- b', active: false, supersededBy: 2, context: 'superseded by #2' }),
      minimalFact(2, { claim: 'New claim' }),
      minimalFact(3, { claim: 'Gone\nline', active: false, forgotten: true, context: 'forgotten: user asked' }),
    ]);
    const r = parseFactsFence(rendered);
    expect(r.warnings).toEqual([]);
    expect(r.facts[0]).toMatchObject({ claim: 'Old\n- a\n- b', active: false, supersededBy: 2 });
    expect(r.facts[1].active).toBe(true);
    expect(r.facts[2]).toMatchObject({ claim: 'Gone\nline', active: false, forgotten: true });
  });

  test('strikethrough + "forgotten: <reason>" context → forgotten=true', () => {
    const body = wrapFenceBody(
      `| 1 | ~~Stale fact~~ | fact | 1.0 | private | low | 2018-01-01 | 2026-05-10 | inferred | forgotten: user asked to remove |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts[0]).toMatchObject({
      claim: 'Stale fact',
      active: false,
      forgotten: true,
      supersededBy: undefined,
      context: 'forgotten: user asked to remove',
      validUntil: '2026-05-10',
    });
  });

  test('strikethrough with unrecognized context → inactive but no superseded/forgotten flag', () => {
    const body = wrapFenceBody(
      `| 1 | ~~Something~~ | fact | 1.0 | world | medium | 2026-01-01 |  | src | random note |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts[0]).toMatchObject({
      claim: 'Something',
      active: false,
      supersededBy: undefined,
      forgotten: false,
    });
  });

  test('NO strikethrough but context contains "superseded by #N" → active stays true, supersededBy NOT populated', () => {
    // The strikethrough is the trigger. A row whose claim text mentions
    // superseded but isn't struck-through stays active. Prevents a stray
    // mention in `context` from inadvertently marking a row inactive.
    const body = wrapFenceBody(
      `| 1 | Talked about the superseded by #3 issue | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts[0].active).toBe(true);
    expect(r.facts[0].supersededBy).toBeUndefined();
  });

  test('#9069: an unstruck row whose context cell says "superseded by #N" stays live with no supersededBy', () => {
    const body = wrapFenceBody(
      `| 1 | Renewal is due in March | fact | 0.9 | world | medium | 2026-01-01 |  | src | superseded by #2 |
| 2 | Renewal moved to April | fact | 0.9 | world | medium | 2026-02-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.warnings).toEqual([]);
    expect(r.facts[0]).toMatchObject({ active: true, forgotten: false, context: 'superseded by #2' });
    expect(r.facts[0].supersededBy).toBeUndefined();
  });

  test('case-insensitive "Superseded By #N" still parses', () => {
    const body = wrapFenceBody(
      `| 1 | ~~Old~~ | fact | 0.8 | world | medium | 2026-01-01 |  | src | Superseded By #42 |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts[0].supersededBy).toBe(42);
  });
});

describe('parseFactsFence — lenient hand-edits', () => {
  test('decodes hand-written br variants inside cells', () => {
    const body = wrapFenceBody('| 1 | first<br/>second | fact | 1.0 | world | medium | 2026-01-01 |  | src<BR />note |  |');
    const { facts, warnings } = parseFactsFence(body);
    expect(warnings).toEqual([]);
    expect(facts[0].claim).toBe('first\nsecond');
    expect(facts[0].source).toBe('src\nnote');
  });

  test('skips separator row (just dashes)', () => {
    const body = wrapFenceBody(
      `| 1 | claim | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(1);
  });

  test('tolerates extra whitespace inside cells', () => {
    const body = wrapFenceBody(
      `|   1   |   claim   |   fact   |   1.0   |   world   |   medium   |   2026-01-01   |    |   src   |    |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts[0]).toMatchObject({
      claim: 'claim',
      source: 'src',
    });
  });

  test('missing trailing context cell (9 cells instead of 10) still parses', () => {
    // Markdown editors often drop empty trailing pipes. The parser tolerates
    // this by treating context as defaulted-empty.
    const inner = `| 1 | claim | fact | 1.0 | world | medium | 2026-01-01 |  | src |`;
    const body = `${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n${inner}\n${FACTS_FENCE_END}`;
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(1);
    expect(r.facts[0].context).toBeUndefined();
  });
});

describe('parseFactsFence — malformed rows surface warnings', () => {
  test('unknown kind → warning, row skipped', () => {
    const body = wrapFenceBody(
      `| 1 | claim | bogus | 1.0 | world | medium | 2026-01-01 |  | src |  |
| 2 | ok | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(1);
    expect(r.facts[0].rowNum).toBe(2);
    expect(r.warnings.some(w => w.includes('unknown kind "bogus"'))).toBe(true);
  });

  test('unknown visibility → warning, row skipped', () => {
    const body = wrapFenceBody(
      `| 1 | claim | fact | 1.0 | restricted | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(0);
    expect(r.warnings.some(w => w.includes('unknown visibility "restricted"'))).toBe(true);
  });

  test('unknown notability → warning, row skipped', () => {
    const body = wrapFenceBody(
      `| 1 | claim | fact | 1.0 | world | critical | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(0);
    expect(r.warnings.some(w => w.includes('unknown notability "critical"'))).toBe(true);
  });

  test('non-numeric confidence → warning, row skipped', () => {
    const body = wrapFenceBody(
      `| 1 | claim | fact | high | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(0);
    expect(r.warnings.some(w => w.includes('non-numeric confidence "high"'))).toBe(true);
  });

  test('duplicate row_num → warning, second occurrence skipped', () => {
    const body = wrapFenceBody(
      `| 1 | first | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |
| 1 | second | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(1);
    expect(r.facts[0].claim).toBe('first');
    expect(r.warnings.some(w => w.includes('FACTS_ROW_NUM_COLLISION'))).toBe(true);
  });

  test('invalid row_num (zero) → warning, row skipped', () => {
    const body = wrapFenceBody(
      `| 0 | claim | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const r = parseFactsFence(body);
    expect(r.facts).toHaveLength(0);
    expect(r.warnings.some(w => w.includes('invalid row_num'))).toBe(true);
  });

  test('unbalanced fence (begin without end) → warning, empty facts', () => {
    const body = `# Page\n\n${FACTS_FENCE_BEGIN}\n| 1 | claim | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |\n`;
    const r = parseFactsFence(body);
    expect(r.facts).toEqual([]);
    expect(r.warnings.some(w => w.includes('FACTS_FENCE_UNBALANCED'))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────
// renderFactsTable
// ─────────────────────────────────────────────────────────────────

describe('renderFactsTable', () => {
  test('keeps multiline claim, source, and context in one physical row', () => {
    const out = renderFactsTable([minimalFact(1, {
      claim: 'first\nsecond',
      source: 'src\r\nline',
      context: 'context\rline',
    })]);
    const rows = out.split('\n').filter(line => line.startsWith('| 1 |'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('first<br>second');
    expect(rows[0]).toContain('src<br>line');
    expect(rows[0]).toContain('context<br>line');
  });

  test('produces a canonical-shape fence with header + separator + rows', () => {
    const out = renderFactsTable([
      minimalFact(1, { claim: 'C1', source: 's1' }),
      minimalFact(2, { claim: 'C2', kind: 'preference', confidence: 0.85, visibility: 'private' }),
    ]);
    expect(out).toContain(FACTS_FENCE_BEGIN);
    expect(out).toContain(FACTS_FENCE_END);
    expect(out).toContain('| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |');
    expect(out).toContain('| 1 | C1 | fact | 1.0 | world | medium | 2026-01-01 |');
    expect(out).toContain('| 2 | C2 | preference | 0.85 | private | medium |');
  });

  test('inactive rows render with strikethrough on claim', () => {
    const out = renderFactsTable([
      minimalFact(1, { claim: 'Old', active: false, context: 'superseded by #2' }),
      minimalFact(2, { claim: 'New' }),
    ]);
    expect(out).toContain('~~Old~~');
    expect(out).toContain('superseded by #2');
  });

  test('escapes literal pipes in claim/source/context cells', () => {
    const out = renderFactsTable([
      minimalFact(1, {
        claim: 'Has | a | pipe',
        source: 'src | with pipes',
        context: 'context | with pipes',
      }),
    ]);
    expect(out).toContain('Has \\| a \\| pipe');
    expect(out).toContain('src \\| with pipes');
    expect(out).toContain('context \\| with pipes');
  });

  test('confidence formatting: integer .0, fractional trim trailing zeros', () => {
    const out = renderFactsTable([
      minimalFact(1, { confidence: 1.0 }),
      minimalFact(2, { confidence: 0.85 }),
      minimalFact(3, { confidence: 0.5 }),
    ]);
    expect(out).toContain('| 1.0 |');
    expect(out).toContain('| 0.85 |');
    expect(out).toContain('| 0.5 |');
  });

  test('emits a blank line between the begin marker and the header — GFM/Obsidian need it to render a table (#4615)', () => {
    // The begin marker is an HTML block; with only ONE newline after it, GFM
    // parsers (Obsidian 1.3.2+, GitHub, VS Code) treat the pipe rows as a
    // paragraph continuation and show raw pipes instead of a table. The
    // parser skips blank lines, so the extra newline is parse-safe.
    const out = renderFactsTable([minimalFact(1)]);
    expect(out).toMatch(/facts:begin -->\n\n\|/);
    // Round-trip stays clean.
    const reparsed = parseFactsFence(out);
    expect(reparsed.warnings).toEqual([]);
    expect(reparsed.facts).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────
// Round-trip: render → parse → identical (modulo escape decoding)
// ─────────────────────────────────────────────────────────────────

describe('round-trip: render then parse returns equivalent rows', () => {
  test('round-trips markdown lists, blank lines, and CRLF in claims', () => {
    const claims = ['Key:\n- a\n- b', 'x\n\ny', 'one\r\ntwo'];
    const rendered = renderFactsTable(claims.map((claim, i) => minimalFact(i + 1, { claim })));
    const { facts, warnings } = parseFactsFence(rendered);
    expect(warnings).toEqual([]);
    expect(facts.map(f => f.claim)).toEqual(['Key:\n- a\n- b', 'x\n\ny', 'one\ntwo']);
  });

  test('preserves escaped pipes, backslashes, empty cells, and adjacent ordinary rows', () => {
    const originals: ParsedFact[] = [
      minimalFact(1, {
        claim: 'scores correct|incorrect|partial',
        validFrom: '2026-07-10',
        validUntil: undefined,
        source: String.raw`consumer\facts|review`,
        context: String.raw`left|right\tail`,
      }),
      minimalFact(2, {
        claim: 'ordinary adjacent fact',
        validFrom: undefined,
        validUntil: undefined,
        source: undefined,
        context: undefined,
      }),
    ];

    const rendered = renderFactsTable(originals);
    expect(rendered).toContain(String.raw`scores correct\|incorrect\|partial`);
    expect(rendered).toContain(String.raw`consumer\facts\|review`);

    const reparsed = parseFactsFence(rendered);
    expect(reparsed.warnings).toEqual([]);
    expect(reparsed.facts).toHaveLength(2);
    expect(reparsed.facts[0]).toMatchObject({
      claim: originals[0].claim,
      validFrom: originals[0].validFrom,
      validUntil: undefined,
      source: originals[0].source,
      context: originals[0].context,
    });
    expect(reparsed.facts[1]).toMatchObject({
      claim: originals[1].claim,
      validFrom: undefined,
      validUntil: undefined,
      source: undefined,
      context: undefined,
    });
  });

  test('canonical row survives render+parse with all fields intact', () => {
    const original: ParsedFact = minimalFact(1, {
      claim: 'Founded Acme in 2017',
      kind: 'event',
      confidence: 0.95,
      visibility: 'world',
      notability: 'high',
      validFrom: '2017-01-01',
      validUntil: undefined,
      source: 'linkedin',
      context: 'Founder bio',
      active: true,
    });
    const rendered = renderFactsTable([original]);
    const reparsed = parseFactsFence(rendered);
    expect(reparsed.warnings).toEqual([]);
    expect(reparsed.facts).toHaveLength(1);
    expect(reparsed.facts[0]).toMatchObject({
      rowNum: original.rowNum,
      claim: original.claim,
      kind: original.kind,
      confidence: original.confidence,
      visibility: original.visibility,
      notability: original.notability,
      validFrom: original.validFrom,
      source: original.source,
      context: original.context,
      active: true,
    });
  });

  test('strikethrough-superseded row round-trips with supersededBy preserved', () => {
    const original: ParsedFact = minimalFact(1, {
      claim: 'Old',
      active: false,
      context: 'superseded by #2',
    });
    const rendered = renderFactsTable([original]);
    const reparsed = parseFactsFence(rendered);
    expect(reparsed.facts[0]).toMatchObject({
      claim: 'Old',
      active: false,
      supersededBy: 2,
    });
  });

  test('strikethrough-forgotten row round-trips with forgotten flag', () => {
    const original: ParsedFact = minimalFact(1, {
      claim: 'Stale',
      active: false,
      context: 'forgotten: user removed',
    });
    const rendered = renderFactsTable([original]);
    const reparsed = parseFactsFence(rendered);
    expect(reparsed.facts[0]).toMatchObject({
      claim: 'Stale',
      active: false,
      forgotten: true,
    });
  });
});

// ─────────────────────────────────────────────────────────────────
// upsertFactRow
// ─────────────────────────────────────────────────────────────────

describe('upsertFactRow', () => {
  test('a multiline fact leaves the fence writable for a second upsert', () => {
    const first = upsertFactRow('# Entity\n', {
      claim: 'Key:\n- a\n- b',
      kind: 'fact',
      confidence: 1.0,
      visibility: 'world',
      notability: 'medium',
    });
    expect(parseFactsFence(first.body).warnings).toEqual([]);
    const second = upsertFactRow(first.body, {
      claim: 'Second fact',
      kind: 'fact',
      confidence: 1.0,
      visibility: 'world',
      notability: 'medium',
    });
    const parsed = parseFactsFence(second.body);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.facts.map(f => f.claim)).toEqual(['Key:\n- a\n- b', 'Second fact']);
  });

  test('appends to empty body by creating ## Facts section + fence', () => {
    const body = '# Some Entity\n\nProse here.\n';
    const { body: out, rowNum } = upsertFactRow(body, {
      claim: 'A new fact',
      kind: 'fact',
      confidence: 1.0,
      visibility: 'world',
      notability: 'medium',
    });
    expect(rowNum).toBe(1);
    expect(out).toContain('## Facts');
    expect(out).toContain(FACTS_FENCE_BEGIN);
    expect(out).toContain('| 1 | A new fact | fact');
    expect(out).toContain('Prose here.');  // preamble preserved
  });

  test('appends to existing fence with row_num = max + 1', () => {
    const body = wrapFenceBody(
      `| 1 | First | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |
| 7 | Seventh | fact | 1.0 | world | medium | 2026-01-01 |  | src |  |`,
    );
    const { body: out, rowNum } = upsertFactRow(body, {
      claim: 'New row',
      kind: 'fact',
      confidence: 1.0,
      visibility: 'world',
      notability: 'medium',
    });
    expect(rowNum).toBe(8);
    expect(out).toContain('| 8 | New row | fact');
    // Existing rows preserved
    expect(out).toContain('| 1 | First |');
    expect(out).toContain('| 7 | Seventh |');
  });

  test('round-trip-preservation: hand-edited strikethrough row survives an unrelated append', () => {
    // Regression guard for the codex F3-style silent-data-loss bug class.
    // If upsertFactRow blindly serialized fresh state without re-parsing
    // existing rows through parseFactsFence, strikethrough on row 1 would
    // disappear when we add row 2.
    const body = wrapFenceBody(
      `| 1 | ~~Old~~ | fact | 0.8 | world | medium | 2026-01-01 |  | src | superseded by #2 |`,
    );
    const { body: out } = upsertFactRow(body, {
      claim: 'Replacement',
      kind: 'fact',
      confidence: 0.9,
      visibility: 'world',
      notability: 'medium',
      context: undefined,
    });
    // The strikethrough on row 1 must still be there.
    expect(out).toContain('~~Old~~');
    expect(out).toContain('superseded by #2');
    expect(out).toContain('Replacement');
  });

  // #4756 — the FIRST fence must land in compiled_truth. splitBody() files
  // everything below the timeline sentinel into page.timeline, where
  // extract_facts refuses to reconcile it (FACTS_FENCE_BELOW_SENTINEL), so
  // a blind EOF append on any page that already had a timeline froze the
  // fence permanently.
  describe('first-fence placement vs the timeline sentinel (#4756)', () => {
    const newRow = {
      claim: 'A new fact',
      kind: 'fact' as const,
      confidence: 1.0,
      visibility: 'world' as const,
      notability: 'medium' as const,
    };

    test('inserts the first fence ABOVE the <!-- timeline --> sentinel', () => {
      const body = `# Some Entity

Prose here.

<!-- timeline -->

## Timeline
- 2024-05-01: Something happened
`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('<!-- timeline -->'));
      // The routing seam that decides FACTS_FENCE_BELOW_SENTINEL: the fence
      // must land in compiled_truth, never in the timeline column.
      const split = splitBody(out);
      expect(split.compiled_truth).toContain(FACTS_FENCE_BEGIN);
      expect(split.compiled_truth).toContain(FACTS_FENCE_END);
      expect(split.timeline).not.toContain(FACTS_FENCE_BEGIN);
      // Timeline content survives untouched below the sentinel.
      expect(split.timeline).toContain('2024-05-01: Something happened');
      // Fence still parses cleanly from the assembled body.
      const parsed = parseFactsFence(out);
      expect(parsed.warnings).toEqual([]);
      expect(parsed.facts).toHaveLength(1);
    });

    test('recognizes the compact <!--timeline--> form', () => {
      const body = `# Entity\n\nProse.\n\n<!--timeline-->\n\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('<!--timeline-->'));
      expect(splitBody(out).timeline).not.toContain(FACTS_FENCE_BEGIN);
    });

    test('recognizes the decorated --- timeline --- form', () => {
      const body = `# Entity\n\nProse.\n\n--- timeline ---\n\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('--- timeline ---'));
      expect(splitBody(out).timeline).not.toContain(FACTS_FENCE_BEGIN);
    });

    test('no sentinel: still appends at EOF (previous behavior preserved)', () => {
      const body = '# Entity\n\nProse only.\n';
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf('Prose only.')).toBeLessThan(out.indexOf(FACTS_FENCE_BEGIN));
      expect(out).toContain('## Facts');
    });

    test('existing fence above the sentinel: replaced in place, not duplicated', () => {
      const seeded = upsertFactRow(
        `# Entity\n\nProse.\n\n<!-- timeline -->\n\n## Timeline\n- 2020: Founded\n`,
        newRow,
      ).body;
      const { body: out, rowNum } = upsertFactRow(seeded, { ...newRow, claim: 'Second fact' });
      expect(rowNum).toBe(2);
      expect(out.split(FACTS_FENCE_BEGIN)).toHaveLength(2); // exactly one fence
      expect(splitBody(out).compiled_truth).toContain('Second fact');
    });

    test('sentinel inside frontmatter-free body starting at line 0 still works', () => {
      const body = `<!-- timeline -->\n\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('<!-- timeline -->'));
      const parsed = parseFactsFence(out);
      expect(parsed.warnings).toEqual([]);
      expect(parsed.facts).toHaveLength(1);
    });

    // Ship-review gaps for the sentinel detector: upsertFactRow receives RAW
    // on-disk text (frontmatter still attached, platform line endings), so
    // the detector must be strict about what counts as a sentinel and tidy
    // about the whitespace it introduces.
    test('YAML frontmatter --- delimiters are never mistaken for the timeline sentinel', () => {
      const frontmatter = '---\ntype: person\ntitle: Entity\n---\n';
      const body = `${frontmatter}\n# Entity\n\nProse.\n`;
      const { body: out } = upsertFactRow(body, newRow);
      // No sentinel → EOF append: the frontmatter block is untouched and the
      // fence lands AFTER the prose, never between/above the delimiters.
      expect(out.startsWith(frontmatter)).toBe(true);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeGreaterThan(out.indexOf('Prose.'));
      expect(out.split('---\n')).toHaveLength(3); // exactly the two delimiters, no third
    });

    test('frontmatter + a real sentinel: the fence lands between the prose and the sentinel, below the frontmatter', () => {
      const frontmatter = '---\ntype: person\ntitle: Entity\n---\n';
      const body = `${frontmatter}\n# Entity\n\nProse.\n\n<!-- timeline -->\n\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.startsWith(frontmatter)).toBe(true);
      const fenceAt = out.indexOf(FACTS_FENCE_BEGIN);
      expect(fenceAt).toBeGreaterThan(out.indexOf('Prose.'));
      expect(fenceAt).toBeLessThan(out.indexOf('<!-- timeline -->'));
    });

    // splitBody rule 3 — a bare `---` whose next non-empty line is
    // `## Timeline` / `## History` — is the shape the recommended page
    // templates emit. Left unmatched here, the fence was EOF-appended below
    // that `---` and filed into page.timeline on the next import.
    test('the legacy bare --- + ## Timeline form IS a sentinel: the fence lands above it', () => {
      const body = `# Entity\n\nProse.\n\n---\n\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeGreaterThan(out.indexOf('Prose.'));
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('\n---\n'));
      const split = splitBody(out);
      expect(split.compiled_truth).toContain(FACTS_FENCE_BEGIN);
      expect(split.timeline).not.toContain(FACTS_FENCE_BEGIN);
      expect(split.timeline).toContain('2020: Founded');
    });

    test('frontmatter + bare --- + ## Timeline: the frontmatter delimiters are skipped, the body --- is the sentinel', () => {
      const frontmatter = '---\ntype: person\ntitle: Entity\n---\n';
      const body = `${frontmatter}\n# Entity\n\nProse.\n\n---\n\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.startsWith(frontmatter)).toBe(true);
      const fenceAt = out.indexOf(FACTS_FENCE_BEGIN);
      expect(fenceAt).toBeGreaterThan(out.indexOf('Prose.'));
      expect(fenceAt).toBeLessThan(out.indexOf('\n---\n\n## Timeline'));
      expect(out.split('---\n')).toHaveLength(4); // two frontmatter delimiters + the sentinel, no extra
    });

    // The frontmatter skip itself: with NO prose between the closing YAML
    // delimiter and `## Timeline`, an unskipped closing `---` reads as the
    // legacy bare-`---` sentinel and the fence lands INSIDE the YAML block.
    test('frontmatter immediately followed by ## Timeline: the fence lands after the frontmatter, never inside the YAML', () => {
      const frontmatter = '---\ntype: person\n---\n';
      const body = `${frontmatter}\n## Timeline\n- 2020: Founded\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.startsWith(frontmatter)).toBe(true);
      expect(out.split(FACTS_FENCE_BEGIN)).toHaveLength(2); // exactly one fence
      const fenceAt = out.indexOf(FACTS_FENCE_BEGIN);
      expect(fenceAt).toBeGreaterThan(out.indexOf('\n---\n')); // below the closing delimiter
    });

    test('empty frontmatter (bare --- / ---) immediately followed by ## History: fence after the block, never between the delimiters', () => {
      const frontmatter = '---\n---\n';
      const body = `${frontmatter}\n## History\n- 1999: Started\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.startsWith(frontmatter)).toBe(true);
      expect(out.split(FACTS_FENCE_BEGIN)).toHaveLength(2); // exactly one fence
      const fenceAt = out.indexOf(FACTS_FENCE_BEGIN);
      expect(fenceAt).toBeGreaterThan(out.indexOf('\n---\n'));
    });

    test('a bare --- horizontal rule with no ## Timeline after it is NOT a sentinel', () => {
      const body = `# Entity\n\nProse.\n\n---\n\nMore prose.\n`;
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeGreaterThan(out.indexOf('More prose.'));
      expect(out.split('---\n')).toHaveLength(2);
    });

    test('CRLF body: the sentinel line is recognized and the fence lands above it, tail preserved', () => {
      const body = '# Entity\r\n\r\nProse.\r\n\r\n<!-- timeline -->\r\n\r\n## Timeline\r\n- 2020: Founded\r\n';
      const { body: out } = upsertFactRow(body, newRow);
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('<!-- timeline -->'));
      expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeGreaterThan(out.indexOf('Prose.'));
      // The CRLF timeline tail below the sentinel is byte-identical.
      expect(out.endsWith('<!-- timeline -->\r\n\r\n## Timeline\r\n- 2020: Founded\r\n')).toBe(true);
      const parsed = parseFactsFence(out);
      expect(parsed.warnings).toEqual([]);
      expect(parsed.facts).toHaveLength(1);
    });

    test("'Prose.\\n<!-- timeline -->' (no blank line before the sentinel) gets exactly one blank line on each side of the section", () => {
      const body = 'Prose.\n<!-- timeline -->\n';
      const { body: out } = upsertFactRow(body, newRow);
      // One blank line between the prose and the heading — not zero, not two.
      expect(out).toContain('Prose.\n\n## Facts\n\n');
      expect(out).not.toContain('Prose.\n\n\n');
      // One blank line between the fence end and the sentinel — not zero, not two.
      expect(out).toContain(`${FACTS_FENCE_END}\n\n<!-- timeline -->\n`);
      expect(out).not.toContain(`${FACTS_FENCE_END}\n\n\n`);
      expect(out.endsWith('<!-- timeline -->\n')).toBe(true);
    });
  });
});

// ─────────────────────────────────────────────────────────────────
// stripFactsFence — privacy boundary (Codex R2-#1 + Q5)
// ─────────────────────────────────────────────────────────────────

describe('stripFactsFence', () => {
  test('no-fence body returns unchanged', () => {
    const body = '# Page\n\nNo fence here.\n';
    expect(stripFactsFence(body)).toBe(body);
  });

  test('default (no opts) drops the entire fence block — used by the chunker', () => {
    const body = wrapFenceBody(
      `| 1 | private fact | fact | 1.0 | private | high | 2026-01-01 |  | src |  |
| 2 | world fact | fact | 1.0 | world | high | 2026-01-01 |  | src |  |`,
    );
    const stripped = stripFactsFence(body);
    expect(stripped).not.toContain(FACTS_FENCE_BEGIN);
    expect(stripped).not.toContain(FACTS_FENCE_END);
    expect(stripped).not.toContain('private fact');
    expect(stripped).not.toContain('world fact');
    // Preamble + Facts heading still present (we only stripped the fence body)
    expect(stripped).toContain('Some preamble');
  });

  test('keepVisibility:["world"] keeps world rows, drops private rows', () => {
    const body = wrapFenceBody(
      `| 1 | PRIVATE_TEXT_PROOF | fact | 1.0 | private | high | 2026-01-01 |  | src |  |
| 2 | WORLD_TEXT_PROOF | fact | 1.0 | world | high | 2026-01-01 |  | src |  |`,
    );
    const stripped = stripFactsFence(body, { keepVisibility: ['world'] });
    expect(stripped).toContain('WORLD_TEXT_PROOF');
    expect(stripped).not.toContain('PRIVATE_TEXT_PROOF');
    // Fence shape preserved so callers can still parse/round-trip
    expect(stripped).toContain(FACTS_FENCE_BEGIN);
    expect(stripped).toContain(FACTS_FENCE_END);
  });

  test('keepVisibility with NO world rows produces an empty-but-well-formed fence', () => {
    const body = wrapFenceBody(
      `| 1 | private only | fact | 1.0 | private | high | 2026-01-01 |  | src |  |`,
    );
    const stripped = stripFactsFence(body, { keepVisibility: ['world'] });
    expect(stripped).not.toContain('private only');
    expect(stripped).toContain(FACTS_FENCE_BEGIN);
    expect(stripped).toContain(FACTS_FENCE_END);
  });

  test('keepVisibility:[] (empty array) is treated as whole-fence strip — defensive at the boundary', () => {
    // If a caller accidentally passes an empty list, the safe behavior is
    // "strip everything" rather than "keep everything." Privacy boundaries
    // default to deny.
    const body = wrapFenceBody(
      `| 1 | something | fact | 1.0 | world | high | 2026-01-01 |  | src |  |`,
    );
    const stripped = stripFactsFence(body, { keepVisibility: [] });
    expect(stripped).not.toContain('something');
    expect(stripped).not.toContain(FACTS_FENCE_BEGIN);
  });
});

describe('strikeFenceRow quoted begin marker (#8059)', () => {
  test('a row strike on a page that quotes the begin marker in code above the fence keeps the prose', () => {
    const header = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |';
    const sep = '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
    const row = (n: number) => `| ${n} | Acme Example claim ${n} | fact | 0.9 | private | medium | 2024-01-01 |  | note | ctx |`;
    const prose = `I typed \`${FACTS_FENCE_BEGIN}\` into my note.\n\nA second paragraph about it.\n\n`;
    const body = `${prose}${[FACTS_FENCE_BEGIN, header, sep, row(1), row(2), FACTS_FENCE_END].join('\n')}\n`;
    const struck = strikeFenceRow(body, 2, fact => ({ ...fact, validUntil: '2026-01-01' }));
    expect(struck).not.toBeNull();
    expect(struck!.startsWith(`${prose}${FACTS_FENCE_BEGIN}`)).toBe(true);
    expect(parseFactsFence(struck!).facts.map(f => f.rowNum)).toEqual([1, 2]);
  });
});
