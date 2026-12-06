/**
 * The Rust engine status page generator (scripts/build-rust-engine-status.ts).
 *
 * 1. Protects: the page's served share, per-capability counts and watched-member verdicts match the member table.
 * 2. Fails if the generator counts a refusing member or an undefined optional member as served, drops lifecycle members
 *    from the share, or disagrees with what RustEngine.prototype actually holds.
 * 3. check:rust-engine-status only proves the committed page equals the generator's output, not that the output is right.
 * 4. No production seam: the generator takes plain data.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  currentFacts, OPTIONAL_ENGINE_MEMBERS, renderStatus, undefinedImplementedMembers, validateInputs, type EngineFacts, type StatusInputs,
} from '../scripts/build-rust-engine-status.ts';
import { RustEngine } from '../src/core/rust-engine.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';

const ROOT = join(import.meta.dir, '..');

const facts: EngineFacts = {
  members: { connect: 'implemented', holdLock: 'implemented', getPage: 'pages', putPage: 'pages', executeRaw: 'raw_sql' },
  storeMembers: new Set(['getPage']),
  undefinedOnEngine: new Set(['holdLock']),
  ownerSocketRefuses: new Set(['holdLock']),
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
    { member: 'holdLock', blocks: 'migrations' },
  ],
  parts: [{ part: '1 of 9', title: 'core', pr: 1, state: 'merged', date: '2026-12-02', commit: 'abc' }],
  latest_gate: { repo: 'r', path: 'p.json', status: 'FINAL', build: 'b', generated_at: '2026-11-27', verdicts: 'E1 FAIL', headline: 'h' },
  must_fix: [],
  open_findings: [{ source: 'PR 1', summary: 's', count: 2 }],
};

describe('renderStatus', () => {
  test('counts lifecycle and store-served members, and only those, as served', () => {
    const page = renderStatus(facts, inputs);
    expect(page).toContain('**2 of 5 members (40.0%)**');
    expect(page).toContain('1 lifecycle members the engine class handles itself and 1 served by the store. 2 refuse');
    expect(page).toContain('1 optional member is left undefined on purpose, so callers in the owner process take their own fallback: `holdLock`.');
    expect(page).toContain('over the owner socket refuses `holdLock` instead, so the fallback does not run there.');
    expect(page).toContain('| pages | 1 | 2 | no |');
    expect(page).toContain('| raw_sql | 0 | 1 | no |');
    expect(page).toContain('never reported: `telemetry`.');
  });

  test('keeps a multi-line hand-kept cell inside its table row', () => {
    const page = renderStatus(facts, { ...inputs, must_fix: [{ item: 'first\n\nsecond', source: 'PR 2', gate: 'g', state: 'open' }] });
    expect(page).toContain('| first second | PR 2 | g | open |');
  });

  test('keeps a part row whole when its state, commit or date holds a pipe', () => {
    const page = renderStatus(facts, { ...inputs, parts: [{ part: '2', title: 'store', pr: 2, state: 'merged | under review', date: '2026|12', commit: 'a|b' }] });
    expect(page).toContain('| 2 | #2 | merged \\| under review (a\\|b) | 2026\\|12 | store |');
  });

  test('marks a watched capability the engine does not know as unknown, not no', () => {
    const page = renderStatus(facts, { ...inputs, watched: [{ capability: 'pagez', blocks: 'list' }] });
    expect(page).toContain('| capability `pagez` | - | unknown | list |');
  });

  test('keeps a cell with a backslash before a pipe or a bare carriage return inside its row', () => {
    const page = renderStatus(facts, { ...inputs, must_fix: [{ item: 'one\\|two\rthree', source: 'PR 2', gate: 'g', state: 'open' }] });
    expect(page).toContain('| one\\\\\\|two three | PR 2 | g | open |');
  });

  test('sorts capability rows by code point, not by locale', () => {
    const page = renderStatus({ ...facts, members: { connect: 'implemented', a: 'apple', b: 'Banana' }, allCapabilities: ['apple', 'Banana'] }, inputs);
    expect(page.indexOf('| Banana |')).toBeLessThan(page.indexOf('| apple |'));
  });

  test('marks each watched member and capability by what the tree serves', () => {
    const page = renderStatus(facts, inputs);
    expect(page).toContain('| `executeRaw` | raw_sql | no | remember |');
    expect(page).toContain('| `getPage` | pages | yes | get |');
    expect(page).toContain('| capability `pages` | - | no | list |');
    expect(page).toContain('| `holdLock` | implemented | undefined | migrations |');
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

  test('refuses a gate file with no verdicts', () => {
    const { verdicts: _dropped, ...gate } = inputs.latest_gate;
    expect(() => validateInputs({ ...inputs, latest_gate: gate })).toThrow('non-empty verdicts');
  });

  test('refuses a gate verdict that is only spaces', () => {
    expect(() => validateInputs({ ...inputs, latest_gate: { ...inputs.latest_gate, verdicts: '   ' } })).toThrow('non-empty verdicts');
  });

  test('refuses a blank must-fix source, a part with no state and a negative finding count', () => {
    expect(() => validateInputs({ ...inputs, must_fix: [{ item: 'x', source: '  ', gate: 'g', state: 'open' }] })).toThrow('needs a source');
    const { state: _s, ...part } = inputs.parts[0];
    expect(() => validateInputs({ ...inputs, parts: [part] })).toThrow('needs a part, a title and a state');
    expect(() => validateInputs({ ...inputs, open_findings: [{ source: 'PR 1', summary: 's', count: -1 }] })).toThrow('count of 0 or more');
  });

  test('accepts the committed internal/docs/designs/rust-engine/status-inputs.json', () => {
    const raw = JSON.parse(readFileSync(join(ROOT, 'internal/docs/designs/rust-engine/status-inputs.json'), 'utf8'));
    const parsed = validateInputs(raw);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.watched.length).toBeGreaterThan(0);
  });
});

describe('currentFacts', () => {
  test('matches what RustEngine.prototype holds for every member', () => {
    const facts = currentFacts();
    const proto = RustEngine.prototype as unknown as Record<string, unknown>;
    const fields = new Set(['kind', 'capabilities']);
    for (const [member, cls] of Object.entries(facts.members)) {
      const value = proto[member];
      if (facts.undefinedOnEngine.has(member)) {
        expect(cls).toBe('implemented');
        expect(member in proto).toBe(false);
      } else if (cls === 'implemented') {
        expect(fields.has(member) || typeof value === 'function').toBe(true);
      } else {
        expect((value as { name?: string }).name).toBe(facts.storeMembers.has(member) ? 'served' : 'refuse');
      }
    }
  });

  test('throws when a required member is missing from the prototype', () => {
    const bare = Object.fromEntries(Object.keys(RUST_ENGINE_MEMBERS).filter((m) => m !== 'reconnect' && !OPTIONAL_ENGINE_MEMBERS.has(m)).map((m) => [m, () => undefined]));
    expect(() => undefinedImplementedMembers(bare)).toThrow('lacks required BrainEngine member(s): reconnect');
    expect(() => undefinedImplementedMembers({ ...bare, reconnect: undefined })).toThrow('lacks required BrainEngine member(s): reconnect');
    expect(undefinedImplementedMembers({ ...bare, reconnect: () => undefined })).toEqual(new Set(OPTIONAL_ENGINE_MEMBERS));
  });

  test('lists only members BrainEngine declares optional', () => {
    // test-reads-source-ok[structural]: optional members exist only as `name?` in the BrainEngine type, which has no runtime form.
    const engineSource = readFileSync(join(ROOT, 'src/core/engine.ts'), 'utf8');
    for (const m of OPTIONAL_ENGINE_MEMBERS) expect(engineSource).toMatch(new RegExp(`\\b${m}\\?[<(:]`));
  });
});
