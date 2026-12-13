import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkResolvable } from '../src/core/check-resolvable.ts';
import { indexResolverTriggers, lintRoutingFixtures, runRoutingEval } from '../src/core/routing-eval.ts';

const row = '| "verify snapshot checksums" | `skills/archive/references/inspection.md` |';
const intent = 'Please verify snapshot checksums today';

test('a reference target is not a structural trigger or an alias for its hub or leaf', () => {
  const cases = [
    { intent, expected_skill: 'archive' },
    { intent, expected_skill: 'inspection' },
    { intent: 'Please draw a flower', expected_skill: null },
  ];
  const issues = lintRoutingFixtures(cases, indexResolverTriggers(row));
  expect(issues.map(i => i.reason)).toEqual(['unknown_expected_skill', 'unknown_expected_skill']);
  expect(issues[0].detail).toContain('structural trigger index');
  expect(issues[0].detail).toContain('references/*.md');
  const report = runRoutingEval(row, cases);
  expect(report.details.map(d => d.outcome)).toEqual(['missed', 'missed', 'pass']);
  expect(report.details[0].note).toContain('no structural trigger matched');
});

test('doctor points to the structural index rather than prescribing a fixture edit for an installed hub', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-routing-'));
  try {
    const dir = join(root, 'skills');
    const hub = join(dir, 'archive');
    mkdirSync(join(hub, 'references'), { recursive: true });
    writeFileSync(join(dir, 'RESOLVER.md'), row);
    writeFileSync(join(hub, 'SKILL.md'), '---\nname: archive\n---\n# Archive\n');
    writeFileSync(join(hub, 'references/inspection.md'), '---\ntriggers:\n  - verify snapshot checksums\n---\n');
    writeFileSync(join(hub, 'routing-eval.jsonl'), JSON.stringify({ intent, expected_skill: 'archive' }));
    const { warnings } = checkResolvable(dir, { resolverHome: root });
    const action = warnings.find(i => i.type === 'routing_fixture_lint')?.action;
    expect(action).toContain('structural trigger index');
    expect(action).not.toContain('Edit skills/');
    expect(warnings.find(i => i.type === 'routing_miss')?.action).toContain('no structural trigger matched');

    writeFileSync(join(hub, 'routing-eval.jsonl'), JSON.stringify({ intent: '', expected_skill: 'archive' }));
    const invalid = checkResolvable(dir, { resolverHome: root }).warnings.find(i => i.type === 'routing_fixture_lint');
    expect(invalid?.message).toContain('invalid_shape');
    expect(invalid?.action).toContain('Edit skills/<skill>/routing-eval.jsonl');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
