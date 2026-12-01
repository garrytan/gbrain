import { describe, expect, test } from 'bun:test';
import {
  buildTurn0Checklist,
  directionalRegret,
  guardNonRegression,
  guardVerdict,
  malformedIffScopes,
  missingPinnedRules,
  removedIffScopes,
} from '../../src/core/skillopt/guard.ts';

const pt = (...medians: number[]) => medians.map((median, i) => ({ task_id: `t${i}`, median }));
const TEXT = '# Skill\n\nAlways list people. [pinned]\n[iff the input is a meeting note] add an attendees section.\n';

describe('directional regret', () => {
  test('separates gains from losses and names fixed, broken and hurt mastered cases', () => {
    const r = directionalRegret(pt(1, 0, 0, 0.6), pt(0.3, 1, 1, 0.4));
    expect(r.delta_gap).toBeCloseTo(0.5);
    expect(r.delta_hurt).toBeCloseTo(0.225);
    expect(r.net).toBeCloseTo(0.05);
    expect(r.fixed).toEqual(['t1', 't2']);
    expect(r.broken).toEqual(['t0', 't3']);
    expect(r.mastered).toBe(1);
    expect(r.hurt_mastered).toEqual(['t0']);
  });

  test('a mean gain bought by breaking a mastered case is refused (Soft-HURT)', () => {
    const v = guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(1, 0, 0, 0, 0), candidatePerTask: pt(0, 1, 1, 1, 1), epsilon: 0.05, scalarAccepted: true });
    expect(v).toMatchObject({ accepted: false, reason: 'soft_hurt_mastered' });
  });

  test('judge jitter on a mastered case inside the soft tolerance is allowed', () => {
    const v = guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(1, 0, 0, 0, 0), candidatePerTask: pt(0.95, 1, 1, 0, 0), epsilon: 0.05, scalarAccepted: true });
    expect(v.accepted).toBe(true);
  });

  test('spread losses past the budget are refused even with no mastered case', () => {
    const v = guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(0.6, 0.6, 0.6, 0, 0), candidatePerTask: pt(0.4, 0.4, 0.4, 1, 1), epsilon: 0.05, scalarAccepted: true });
    expect(v).toMatchObject({ accepted: false, reason: 'soft_hurt_budget' });
  });

  test('losses count double: a small net mean gain with losses is refused where the scalar rule accepted it', () => {
    const v = guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(0.5, 0.5, 0.5, 0.5, 0.2), candidatePerTask: pt(0.5, 0.5, 0.5, 0.4, 0.6), epsilon: 0.05, scalarAccepted: true });
    expect(v).toMatchObject({ accepted: false, reason: 'directional_regret' });
  });

  test('a clean gain clears the margin', () => {
    expect(guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(1, 0, 0), candidatePerTask: pt(1, 1, 0), epsilon: 0.05, scalarAccepted: false }).accepted).toBe(true);
  });

  test('a re-measured incumbent keeps the scalar verdict in force', () => {
    expect(guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(1, 0, 0), candidatePerTask: pt(1, 1, 0), epsilon: 0.05, scalarAccepted: false, requireScalar: true })).toMatchObject({ accepted: false, reason: 'directional_regret' });
    expect(guardVerdict({ incumbentText: TEXT, candidateText: TEXT, incumbentPerTask: pt(1, 0, 0), candidatePerTask: pt(1, 1, 0), epsilon: 0.05, scalarAccepted: true, requireScalar: true }).accepted).toBe(true);
  });

  test('without incumbent medians it falls back to the scalar verdict but keeps the text rules', () => {
    expect(guardVerdict({ incumbentText: TEXT, candidateText: TEXT, candidatePerTask: pt(1), epsilon: 0.05, scalarAccepted: true }).accepted).toBe(true);
    expect(guardVerdict({ incumbentText: TEXT, candidateText: TEXT, candidatePerTask: pt(1), epsilon: 0.05, scalarAccepted: false }).reason).toBe('directional_regret');
    expect(guardVerdict({ incumbentText: TEXT, candidateText: '# Skill\n', candidatePerTask: pt(1), epsilon: 0.05, scalarAccepted: true }).reason).toBe('pinned_rule_removed');
  });
});

describe('pinned rules and [iff] scopes', () => {
  test('a dropped or reworded [pinned] line is missing; reflowed whitespace is not', () => {
    expect(missingPinnedRules(TEXT, '# Skill\n  Always   list people. [pinned]\n')).toEqual([]);
    expect(missingPinnedRules(TEXT, '# Skill\nAlways list the people. [pinned]\n')).toEqual(['Always list people. [pinned]']);
  });

  test('scopes need a condition and a closing bracket', () => {
    expect(malformedIffScopes('[iff] do x\n[iff  ] do y\n[iff no close do z\n[iff ab] short\n[iff the user asks] fine')).toHaveLength(4);
    expect(malformedIffScopes('[iff the user asks for a summary] keep it short')).toEqual([]);
  });

  test('a conditional fix whose rule survives without its scope is caught', () => {
    expect(removedIffScopes(TEXT, '# Skill\nadd an attendees section.\n')).toEqual(['[iff the input is a meeting note] add an attendees section.']);
    expect(removedIffScopes(TEXT, '# Skill\n[iff a meeting note is given] add an attendees section.\n')).toEqual([]);
    expect(removedIffScopes(TEXT, '# Skill\n')).toEqual([]);
  });

  test('guardNonRegression reports the first failing rule', () => {
    const base = { incumbentText: TEXT, candidatePerTask: pt(1) };
    expect(guardNonRegression({ ...base, candidateText: TEXT + '[iff] x\n' }).reason).toBe('iff_scope_malformed');
    expect(guardNonRegression({ ...base, candidateText: 'Always list people. [pinned]\nadd an attendees section.\n' }).reason).toBe('iff_scope_removed');
    expect(guardNonRegression({ ...base, candidateText: TEXT }).accepted).toBe(true);
  });
});

test('Turn-0 checklist lists the structural items plus each pinned rule and scoped fix', () => {
  const items = buildTurn0Checklist(TEXT);
  expect(items.some((i) => i.includes('[iff <condition>]'))).toBe(true);
  expect(items).toContain('Pinned rule kept verbatim: Always list people. [pinned]');
  expect(items).toContain('Conditional fix keeps its scope: [iff the input is a meeting note] add an attendees section.');
});
