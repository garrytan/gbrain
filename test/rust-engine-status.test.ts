/**
 * The Rust engine status page generator (scripts/build-rust-engine-status.ts).
 *
 * 1. Protects: the page's served share, per-capability counts and watched-member verdicts match the member table.
 * 2. Fails if the generator counts a refusing member as served, or drops lifecycle members from the share.
 * 3. check:rust-engine-status only proves the committed page equals the generator's output, not that the output is right.
 * 4. No production seam: the generator takes plain data.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { renderStatus, validateInputs, type EngineFacts, type StatusInputs } from '../scripts/build-rust-engine-status.ts';

const facts: EngineFacts = {
  members: { connect: 'implemented', getPage: 'pages', putPage: 'pages', executeRaw: 'raw_sql' },
  storeMembers: new Set(['getPage']),
  reported: new Set<string>(),
  allCapabilities: ['raw_sql', 'pages', 'telemetry'],
};

const inputs: StatusInputs = {
  schema_version: 1,
  as_of: '2026-12-03',
  watched: [
    { member: 'executeRaw', blocks: 'remember' },
    { member: 'getPage', blocks: 'get' },
    { capability: 'pages', blocks: 'list' },
  ],
  parts: [{ part: '1 of 9', title: 'core', pr: 1, state: 'merged', date: '2026-12-02', commit: 'abc' }],
  latest_gate: { repo: 'r', path: 'p.json', status: 'FINAL', build: 'b', generated_at: '2026-11-27', verdicts: 'E1 FAIL', headline: 'h' },
  must_fix: [],
  open_findings: [{ source: 'PR 1', summary: 's', count: 2 }],
};

describe('renderStatus', () => {
  test('counts lifecycle and store-served members, and only those, as served', () => {
    const page = renderStatus(facts, inputs);
    expect(page).toContain('**2 of 4 members (50.0%)**');
    expect(page).toContain('| pages | 1 | 2 | no |');
    expect(page).toContain('| raw_sql | 0 | 1 | no |');
    expect(page).toContain('never reported: `telemetry`.');
  });

  test('marks each watched member and capability by what the tree serves', () => {
    const page = renderStatus(facts, inputs);
    expect(page).toContain('| `executeRaw` | raw_sql | no | remember |');
    expect(page).toContain('| `getPage` | pages | yes | get |');
    expect(page).toContain('| capability `pages` | - | no | list |');
  });
});

describe('validateInputs', () => {
  test('refuses a must-fix item with no source', () => {
    const bad = { ...inputs, must_fix: [{ item: 'x', source: '', gate: 'g', state: 'open' }] };
    expect(() => validateInputs(bad)).toThrow('needs a source');
  });

  test('refuses a watched entry naming both a member and a capability', () => {
    const bad = { ...inputs, watched: [{ member: 'a', capability: 'b', blocks: 'c' }] };
    expect(() => validateInputs(bad)).toThrow('exactly one');
  });

  test('accepts the committed docs/designs/rust-engine/status-inputs.json', () => {
    const raw = JSON.parse(readFileSync('docs/designs/rust-engine/status-inputs.json', 'utf8'));
    const parsed = validateInputs(raw);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.watched.length).toBeGreaterThan(0);
  });
});
