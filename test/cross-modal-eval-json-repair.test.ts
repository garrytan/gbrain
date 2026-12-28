import { describe, expect, test } from 'bun:test';

import { parseModelJSON } from '../src/core/cross-modal-eval/json-repair.ts';
import { aggregate } from '../src/core/cross-modal-eval/aggregate.ts';

describe('cross-modal-eval/json-repair', () => {
  test('parses clean JSON', () => {
    const raw = JSON.stringify({
      scores: {
        goal: { score: 9, feedback: 'on point' },
        depth: { score: 8 },
      },
      overall: 8.5,
      improvements: ['1. tighten the intro'],
    });
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(9);
    expect(out.scores.depth!.score).toBe(8);
    expect(out.overall).toBe(8.5);
    expect(out.improvements).toEqual(['1. tighten the intro']);
  });

  test('strips ```json markdown fences', () => {
    const raw = '```json\n{"scores": {"goal": {"score": 7}}, "improvements": []}\n```';
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(7);
  });

  test('strips bare ``` fences too', () => {
    const raw = '```\n{"scores": {"goal": {"score": 7}}, "improvements": []}\n```';
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(7);
  });

  test('repairs trailing commas before } and ]', () => {
    const raw = '{"scores": {"goal": {"score": 7,},}, "improvements": ["1. tighten",],}';
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(7);
    expect(out.improvements).toEqual(['1. tighten']);
  });

  test('repairs single-quote string delimiters', () => {
    const raw = "{'scores': {'goal': {'score': 7}}, 'improvements': ['1. tighten']}";
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(7);
  });

  test('repairs embedded newlines inside strings', () => {
    const raw = '{"scores": {"goal": {"score": 7, "feedback": "line one\nline two"}}, "improvements": []}';
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(7);
    expect(out.scores.goal!.feedback).toContain('line one');
  });

  test('nuclear option: reconstructs scores from mismatched-brace input', () => {
    // Outer object intentionally unclosed; strategies 1-3 fail, nuclear regex
    // walks the dim:{score:N} pattern at the top level.
    const raw =
      '{ "goal": { "score": 8, "feedback": "good" }, "depth": { "score": 7 }, ' +
      '"overall": 7.5, ' +
      '"improvements": ["1. add concrete examples", "2. tighten the intro"] ';
    const out = parseModelJSON(raw);
    expect(out._repaired).toBe(true);
    expect(out.scores.goal!.score).toBe(8);
    expect(out.scores.depth!.score).toBe(7);
    expect(out.improvements.length).toBeGreaterThan(0);
  });

  test('nuclear option: throws when zero scores recoverable (no fabrication)', () => {
    const raw = 'this is not even close to JSON, just prose with random {"wonky" } shapes';
    expect(() => parseModelJSON(raw)).toThrow();
  });

  test('throws on empty input', () => {
    expect(() => parseModelJSON('')).toThrow();
    expect(() => parseModelJSON('   ')).toThrow();
  });

  test('throws when no { ... } object substring exists', () => {
    expect(() => parseModelJSON('just a plain string with no braces at all')).toThrow();
  });

  test('numeric-shorthand scores are accepted ({"dim": 7})', () => {
    const raw = '{"scores": {"goal": 7, "depth": 8}, "improvements": ["1. x"]}';
    const out = parseModelJSON(raw);
    expect(out.scores.goal!.score).toBe(7);
    expect(out.scores.depth!.score).toBe(8);
  });

  test('multiline JSON with trailing comma preserves all dimensions and never collapses CORRECTNESS into "scores"', () => {
    const raw = [
      '{',
      '  "scores": {',
      '    "CORRECTNESS": { "score": 10, "feedback": "Matches the expected answer." },',
      '    "DIRECTNESS": { "score": 8, "feedback": "Concise factual reply." },',
      '  },',
      '  "overall": 9,',
      '  "improvements": ["1. Keep answers concise and direct.",]',
      '}',
    ].join('\n');
    const out = parseModelJSON(raw, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(out._repaired).toBeUndefined();
    expect(Object.keys(out.scores).sort()).toEqual(['CORRECTNESS', 'DIRECTNESS']);
    expect(out.scores.CORRECTNESS!.score).toBe(10);
    expect(out.scores.DIRECTNESS!.score).toBe(8);
    expect(out.scores.scores).toBeUndefined();
    expect(out.overall).toBe(9);
    expect(out.improvements).toEqual(['1. Keep answers concise and direct.']);
  });

  test('nuclear option on truncated/malformed wrapped JSON never crosses "scores": { into the first dimension', () => {
    const raw = [
      '{',
      '  "scores": {',
      '    "CORRECTNESS": { "score": 10, "feedback": "States "mint tea" accurately." },',
      '    "DIRECTNESS": { "score": 8, "feedback": "No preamble." }',
      '  },',
      '  "overall": 9,',
      '  "improvements": ["1. Keep replies direct and factual."',
    ].join('\n');
    const out = parseModelJSON(raw, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(out._repaired).toBe(true);
    expect(out.scores.scores).toBeUndefined();
    expect(out.scores.CORRECTNESS!.score).toBe(10);
    expect(out.scores.DIRECTNESS!.score).toBe(8);
  });

  test('repairs multiple embedded newlines inside a feedback string without mangling multiline JSON', () => {
    const raw = [
      '{',
      '  "scores": {',
      '    "CORRECTNESS": { "score": 9, "feedback": "line one\nline two\nline three" },',
      '    "DIRECTNESS": { "score": 8, "feedback": "ok, } inside string" }',
      '  },',
      '  "improvements": []',
      '}',
    ].join('\n');
    const out = parseModelJSON(raw, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(out.scores.CORRECTNESS!.score).toBe(9);
    expect(out.scores.CORRECTNESS!.feedback).toBe('line one\nline two\nline three');
    expect(out.scores.DIRECTNESS!.feedback).toBe('ok, } inside string');
  });

  test('rejects primitive or null "scores" key drift ({"scores": 10, ...}) instead of silently producing partial scores', () => {
    expect(() => parseModelJSON('{"scores": 10, "DIRECTNESS": 8, "improvements": []}')).toThrow(/scores/i);
    expect(() => parseModelJSON('{"scores": 10}')).toThrow(/scores/i);
    expect(() => parseModelJSON('{"scores": null, "improvements": []}')).toThrow(/scores/i);
    expect(() => parseModelJSON('{"scores": [10, 8], "improvements": []}')).toThrow(/scores/i);
  });

  test('rejects reserved "scores" key inside "scores" object (key-name drift instead of dimension name)', () => {
    const nestedDrift = JSON.stringify({
      scores: { scores: 10, DIRECTNESS: 8 },
      overall: 9,
      improvements: [],
    });
    expect(() => parseModelJSON(nestedDrift)).toThrow(/scores/i);

    const objectDrift = JSON.stringify({
      scores: { scores: { score: 10, feedback: 'drifted' }, DIRECTNESS: { score: 8 } },
      overall: 9,
      improvements: [],
    });
    expect(() => parseModelJSON(objectDrift)).toThrow(/scores/i);
  });

  test('unwraps unambiguous double-nested scores: { scores: { ... } }', () => {
    const raw = JSON.stringify({
      scores: {
        scores: {
          CORRECTNESS: { score: 10, feedback: 'exact' },
          DIRECTNESS: { score: 8, feedback: 'direct' },
        },
      },
      overall: 9,
      improvements: ['1. none'],
    });
    const out = parseModelJSON(raw, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(out.scores.CORRECTNESS!.score).toBe(10);
    expect(out.scores.DIRECTNESS!.score).toBe(8);
    expect(out.scores.scores).toBeUndefined();
  });

  test('accepts unambiguous top-level dimension objects when outer "scores" wrapper is omitted', () => {
    const raw = JSON.stringify({
      CORRECTNESS: { score: 10, feedback: 'exact' },
      DIRECTNESS: { score: 8, feedback: 'direct' },
      overall: 9,
      improvements: ['1. keep concise'],
    });
    const out = parseModelJSON(raw, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(Object.keys(out.scores).sort()).toEqual(['CORRECTNESS', 'DIRECTNESS']);
    expect(out.scores.CORRECTNESS!.score).toBe(10);
    expect(out.scores.DIRECTNESS!.score).toBe(8);
    expect(out.overall).toBe(9);
  });

  test('does not coerce null, empty string, or boolean scores to 0 and flags missing expected dimensions', () => {
    const nullScore = JSON.stringify({
      scores: {
        CORRECTNESS: { score: null, feedback: 'missing' },
        DIRECTNESS: { score: 8, feedback: 'ok' },
      },
      improvements: [],
    });
    const parsedWithoutExpected = parseModelJSON(nullScore);
    expect(parsedWithoutExpected.scores.CORRECTNESS).toBeUndefined();
    expect(parsedWithoutExpected.scores.DIRECTNESS!.score).toBe(8);

    expect(() =>
      parseModelJSON(nullScore, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const emptyStrScore = JSON.stringify({
      scores: {
        CORRECTNESS: { score: '' },
        DIRECTNESS: { score: false },
      },
      improvements: [],
    });
    expect(() => parseModelJSON(emptyStrScore)).toThrow(/no usable scores/i);
  });

  test('rejects scores outside the 1-10 rubric scale (percentages, zero, negatives) across all repair paths', () => {
    const pctNested = JSON.stringify({
      scores: { CORRECTNESS: { score: 85 }, DIRECTNESS: { score: 8 } },
      improvements: [],
    });
    expect(() =>
      parseModelJSON(pctNested, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const pctFlat = JSON.stringify({
      CORRECTNESS: 95,
      DIRECTNESS: 8,
      improvements: [],
    });
    expect(() =>
      parseModelJSON(pctFlat, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const zeroAndNeg = JSON.stringify({
      scores: { CORRECTNESS: { score: 0 }, DIRECTNESS: { score: -2 } },
      improvements: [],
    });
    expect(() => parseModelJSON(zeroAndNeg)).toThrow(/no usable scores/i);

    const nuclearOutOfRange = '{ "scores": { "CORRECTNESS": { "score": 100 }, "DIRECTNESS": { "score": 8 } ';
    expect(() =>
      parseModelJSON(nuclearOutOfRange, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const nuclearSciNotation = '{ "scores": { "CORRECTNESS": { "score": 1e5, "feedback": "bad" }, "DIRECTNESS": { "score": 8 } ';
    expect(() =>
      parseModelJSON(nuclearSciNotation, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const nuclearSciSmall = '{ "scores": { "CORRECTNESS": { "score": 5e-2 }, "DIRECTNESS": { "score": 8 } ';
    expect(() =>
      parseModelJSON(nuclearSciSmall, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const nuclearSuffixNoBacktrack = '{ "scores": { "CORRECTNESS": { "score": 8foo, "feedback": "score: 9," }, "DIRECTNESS": { "score": 8 } ';
    expect(() =>
      parseModelJSON(nuclearSuffixNoBacktrack, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const nuclearOverallSci = '{ "scores": { "CORRECTNESS": { "score": 10 }, "DIRECTNESS": { "score": 8 } }, "overall": 1e5, "improvements": ["1. keep it concise" ';
    const parsedOverallSci = parseModelJSON(nuclearOverallSci, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(parsedOverallSci._repaired).toBe(true);
    expect(parsedOverallSci.overall).toBeUndefined();

    // Property-name boundary: "max_score" / "subscore" / prose "my score:" must never match "score".
    const nuclearSuffixKey = '{ "scores": { "CORRECTNESS": { "max_score": 10, "feedback": "no real score" }, "DIRECTNESS": { "score": 8 } ';
    expect(() =>
      parseModelJSON(nuclearSuffixKey, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const nuclearSubscoreKey = '{ "scores": { "CORRECTNESS": { "subscore": 9 }, "DIRECTNESS": { "score": 8 } ';
    expect(() =>
      parseModelJSON(nuclearSubscoreKey, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);

    const nuclearTightAfterBrace = '{ "scores": { "CORRECTNESS":{"score":10,"feedback":"ok"}, "DIRECTNESS": { "feedback": "ok","score":8 } ';
    const parsedTight = parseModelJSON(nuclearTightAfterBrace, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    expect(parsedTight._repaired).toBe(true);
    expect(parsedTight.scores.CORRECTNESS!.score).toBe(10);
    expect(parsedTight.scores.DIRECTNESS!.score).toBe(8);
  });

  test('missing-dimension errors never echo raw judge-supplied dimension keys', () => {
    const privateKey = 'PRIVATE_RECORD_ALPHA_9942';
    const drifted = JSON.stringify({
      scores: { [privateKey]: { score: 10 }, DIRECTNESS: { score: 8 } },
      improvements: [],
    });
    let caught = '';
    try {
      parseModelJSON(drifted, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain('CORRECTNESS');
    expect(caught).not.toContain(privateKey);
  });

  test('rejects empty or whitespace-only entries in expectedDimensions', () => {
    const valid = JSON.stringify({
      scores: { CORRECTNESS: { score: 10 } },
      improvements: [],
    });
    expect(() => parseModelJSON(valid, { expectedDimensions: ['   '] })).toThrow(/empty dimension key/i);
  });

  test('rejects missing or renamed dimension keys when expectedDimensions are supplied', () => {
    const drifted = JSON.stringify({
      scores: {
        ACCURACY: { score: 10 },
        DIRECTNESS: { score: 8 },
      },
      improvements: [],
    });
    expect(() =>
      parseModelJSON(drifted, { expectedDimensions: ['CORRECTNESS', 'DIRECTNESS'] }),
    ).toThrow(/CORRECTNESS/);
  });

  test('3-judge aggregation with clean, trailing-comma multiline, and nested-scores replies yields complete [10, 10, 10]', () => {
    const expected = ['CORRECTNESS', 'DIRECTNESS'];
    const slotA = parseModelJSON(
      JSON.stringify({
        scores: { CORRECTNESS: { score: 10 }, DIRECTNESS: { score: 8 } },
        overall: 9,
        improvements: [],
      }),
      { expectedDimensions: expected },
    );
    const slotB = parseModelJSON(
      '{\n  "scores": {\n    "CORRECTNESS": { "score": 10, "feedback": "exact" },\n    "DIRECTNESS": { "score": 9, "feedback": "concise" },\n  },\n  "overall": 9.5,\n  "improvements": []\n}',
      { expectedDimensions: expected },
    );
    const slotC = parseModelJSON(
      JSON.stringify({
        scores: { scores: { correctness: { score: 10 }, directness: { score: 8 } } },
        overall: 9,
        improvements: [],
      }),
      { expectedDimensions: expected },
    );
    const agg = aggregate({
      slots: [
        { ok: true, modelId: 'google:model-a', parsed: slotA },
        { ok: true, modelId: 'anthropic:model-b', parsed: slotB },
        { ok: true, modelId: 'deepseek:model-c', parsed: slotC },
      ],
    });
    expect(agg.verdict).toBe('pass');
    expect(agg.successes).toBe(3);
    expect(agg.failures).toBe(0);
    expect(Object.keys(agg.dimensions).sort()).toEqual(['correctness', 'directness']);
    expect(agg.dimensions.correctness!.scores).toEqual([10, 10, 10]);
    expect(agg.dimensions.directness!.scores).toEqual([8, 9, 8]);
  });

  test('accepts 0, 1, and several unnumbered improvements while preserving blocking feedback', () => {
    const zeroRaw = JSON.stringify({
      scores: {
        CORRECTNESS: { score: 10, feedback: 'Exact match with zero defects.' },
        SOURCING: { score: 9, feedback: 'Every claim cites file and line.' },
      },
      overall: 9.5,
      improvements: [],
    });
    const zero = parseModelJSON(zeroRaw, { expectedDimensions: ['CORRECTNESS', 'SOURCING'] });
    expect(zero.improvements).toEqual([]);
    expect(zero.scores.CORRECTNESS!.feedback).toBe('Exact match with zero defects.');

    const oneRaw = JSON.stringify({
      scores: {
        CORRECTNESS: { score: 3, feedback: 'BLOCKING: pg_restore --clean without --if-exists aborts on fresh DB.' },
        SOURCING: { score: 8, feedback: 'Command matches runbook line 14.' },
      },
      overall: 5.5,
      improvements: ['Add --if-exists alongside --clean in the pg_restore command on line 14.'],
    });
    const one = parseModelJSON(oneRaw, { expectedDimensions: ['CORRECTNESS', 'SOURCING'] });
    expect(one.improvements).toEqual(['Add --if-exists alongside --clean in the pg_restore command on line 14.']);
    expect(one.scores.CORRECTNESS!.score).toBe(3);
    expect(one.scores.CORRECTNESS!.feedback).toContain('BLOCKING:');

    const severalRaw = JSON.stringify({
      scores: {
        CORRECTNESS: { score: 2, feedback: 'BLOCKING: SQL injection via string interpolation and unguarded DELETE.' },
        SOURCING: { score: 6, feedback: 'Missing migration rollback evidence.' },
      },
      overall: 4,
      improvements: [
        'Use parameterized SQL placeholders instead of interpolating userId into WHERE clause.',
        'Validate input rows before running DELETE so empty payload does not wipe the table.',
        'Document the rollback procedure for failed imports.',
      ],
    });
    const several = parseModelJSON(severalRaw, { expectedDimensions: ['CORRECTNESS', 'SOURCING'] });
    expect(several.improvements).toHaveLength(3);
    expect(several.improvements[0]).toContain('parameterized SQL');
    expect(several.scores.CORRECTNESS!.feedback).toContain('SQL injection');
  });

  test('nuclear fallback preserves explicit empty [] and unnumbered improvements on truncated JSON', () => {
    const truncatedEmpty =
      '{ "scores": { "CORRECTNESS": { "score": 10, "feedback": "Exact." } }, "overall": 10, "improvements": [] ';
    const emptyOut = parseModelJSON(truncatedEmpty, { expectedDimensions: ['CORRECTNESS'] });
    expect(emptyOut._repaired).toBe(true);
    expect(emptyOut.improvements).toEqual([]);

    const truncatedOne =
      '{ "scores": { "CORRECTNESS": { "score": 3, "feedback": "Missing guard." } }, "overall": 3, ' +
      '"improvements": ["Validate payload before DELETE on line 22." ';
    const oneOut = parseModelJSON(truncatedOne, { expectedDimensions: ['CORRECTNESS'] });
    expect(oneOut._repaired).toBe(true);
    expect(oneOut.improvements).toEqual(['Validate payload before DELETE on line 22.']);

    const truncatedSeveral =
      '{ "scores": { "CORRECTNESS": { "score": 2, "feedback": "Two blockers." } }, "overall": 2, ' +
      '"improvements": ["Validate rows[0] bounds before DELETE.", "Add --if-exists to pg_restore.", "Verify row count before commit."] ';
    const sevOut = parseModelJSON(truncatedSeveral, { expectedDimensions: ['CORRECTNESS'] });
    expect(sevOut._repaired).toBe(true);
    expect(sevOut.improvements).toEqual([
      'Validate rows[0] bounds before DELETE.',
      'Add --if-exists to pg_restore.',
      'Verify row count before commit.',
    ]);
  });

  test('nuclear fallback handles empty items, truncated apostrophes, missing ], unclosed [, escapes, and earlier feedback mentions', () => {
    // Empty "" element before real findings must not invert quote parity.
    const withEmpty =
      '{ "scores": { "CORRECTNESS": { "score": 3 } }, "improvements": ["", "Fix SQL injection.", "Add rollback."] ';
    const withEmptyOut = parseModelJSON(withEmpty, { expectedDimensions: ['CORRECTNESS'] });
    expect(withEmptyOut._repaired).toBe(true);
    expect(withEmptyOut.improvements).toEqual(['Fix SQL injection.', 'Add rollback.']);

    // Truncation mid-string with inner apostrophes must not fabricate substring items.
    const truncApostrophe =
      '{ "scores": { "CORRECTNESS": { "score": 3 } }, "improvements": ["Fix A", "Don\'t break user\'s code';
    const truncOut = parseModelJSON(truncApostrophe, { expectedDimensions: ['CORRECTNESS'] });
    expect(truncOut._repaired).toBe(true);
    expect(truncOut.improvements).toEqual(['Fix A']);

    // Missing ] before outer } must not leak subsequent JSON keys into improvements.
    const missingBracket =
      '{ "scores": { "CORRECTNESS": { "score": 3 } }, "improvements": ["Fix line 14"}, "overall": 3 }';
    const bracketOut = parseModelJSON(missingBracket, { expectedDimensions: ['CORRECTNESS'] });
    expect(bracketOut._repaired).toBe(true);
    expect(bracketOut.improvements).toEqual(['Fix line 14']);

    // Unclosed empty array must not be treated as explicit empty [].
    const unclosedEmpty = '{ "scores": { "CORRECTNESS": { "score": 3 } }, "improvements": [';
    const unclosedOut = parseModelJSON(unclosedEmpty, { expectedDimensions: ['CORRECTNESS'] });
    expect(unclosedOut._repaired).toBe(true);
    expect(unclosedOut.improvements).toEqual(['(could not parse improvements from malformed JSON)']);

    // Escaped quotes, single-quoted items, raw newlines, and earlier feedback mentioning "improvements": [.
    const complexTrunc =
      '{ "scores": { "CORRECTNESS": { "score": 4, "feedback": "Saw \\"improvements\\": [ in output" } }, ' +
      '"improvements": ["Pass \\"--if-exists\\" to pg_restore.", ' +
      "'Keep \\\'rollback\\\' safe.', " +
      '"Line 1\nLine 2" ';
    const complexOut = parseModelJSON(complexTrunc, { expectedDimensions: ['CORRECTNESS'] });
    expect(complexOut._repaired).toBe(true);
    expect(complexOut.improvements).toEqual([
      'Pass "--if-exists" to pg_restore.',
      "Keep 'rollback' safe.",
      'Line 1\nLine 2',
    ]);
  });
});
