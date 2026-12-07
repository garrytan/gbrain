import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendOptMemory,
  buildOptMemoryRecord,
  optMemoryPath,
  readOptMemory,
  redactOptMemoryText,
  renderOptMemoryForPrompt,
  serializeOptMemoryRecord,
  validateOptMemoryRecord,
  type OptMemoryRecord,
} from '../../src/core/skillopt/opt-memory.ts';

/** A synthetic GitHub token, assembled at runtime so no credential-shaped literal is committed. */
const FAKE_PAT = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');

const SKILL = 'demo-skill';
const record = (over: Partial<OptMemoryRecord> = {}): OptMemoryRecord => ({
  schema_version: 1,
  ts: '2026-11-30T17:00:00Z',
  source: 'gbrain-skill-optimizer',
  skill: SKILL,
  root_cause: 'answers skipped the citations section',
  edit: 'one-shot rewrite sha8:0a1b2c3d',
  rationale: 'a dedicated section makes the agent cite',
  predicted_outcome: 'citation cases pass',
  observed_outcome: 'sel 0.200 -> 1.000',
  model: 'anthropic/claude-opus-5-5',
  benchmark: 'skillopt-benchmark.jsonl@deadbeef',
  ...over,
});

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-memory-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('v1 schema', () => {
  test('serializes in schema field order, optional fields only when present', () => {
    expect(serializeOptMemoryRecord(record())).toBe('{"schema_version":1,"ts":"2026-11-30T17:00:00Z","source":"gbrain-skill-optimizer","skill":"demo-skill","root_cause":"answers skipped the citations section","edit":"one-shot rewrite sha8:0a1b2c3d","rationale":"a dedicated section makes the agent cite","predicted_outcome":"citation cases pass","observed_outcome":"sel 0.200 -> 1.000","model":"anthropic/claude-opus-5-5","benchmark":"skillopt-benchmark.jsonl@deadbeef"}');
    const full = JSON.parse(serializeOptMemoryRecord(record({ outcome_status: 'improved', base_commit: null })));
    expect(Object.keys(full).slice(-2)).toEqual(['base_commit', 'outcome_status']);
  });

  test('accepts every writer source and nullable fields; rejects other versions and bad enums', () => {
    for (const source of ['gbrain-skill-optimizer', 'gskills-mine', 'gskills-follow', 'gskills-upgrade-diff'] as const) {
      expect(validateOptMemoryRecord(record({ source })).ok).toBe(true);
    }
    expect(validateOptMemoryRecord(record({ observed_outcome: null, benchmark: null, model: 'user' })).ok).toBe(true);
    expect(validateOptMemoryRecord({ ...record(), schema_version: 2 })).toEqual({ ok: false, error: 'unknown_schema_version: 2' });
    expect(validateOptMemoryRecord({ ...record(), source: 'somewhere' }).ok).toBe(false);
    expect(validateOptMemoryRecord({ ...record(), outcome_status: 'great' }).ok).toBe(false);
    expect(validateOptMemoryRecord({ ...record(), ts: '2026-11-30 17:00' }).ok).toBe(false);
    const { observed_outcome: _drop, ...missing } = record();
    expect(validateOptMemoryRecord(missing).ok).toBe(false);
  });

  test('unknown optional fields are ignored by the reader', () => {
    const v = validateOptMemoryRecord({ ...record(), parent_ts: '2026-11-30T16:00:00Z', extra: 1 });
    expect(v.ok && Object.keys(v.record)).not.toContain('extra');
  });
});

describe('redaction', () => {
  test('secrets, emails, phones and home paths are replaced', () => {
    const r = redactOptMemoryText('token ' + FAKE_PAT + ' at /Users/alice-example/x.md, ~/notes/a.md, alice@example.com, +1 415-555-0134');
    expect(r.text).not.toMatch(/ghp_|alice-example|alice@|555-0134|~\/notes/);
    expect(r.kinds).toEqual(expect.arrayContaining(['home_path', 'email', 'phone']));
    expect(r.kinds.length).toBeGreaterThanOrEqual(4);
  });

  test('scores and hashes are left alone', () => {
    expect(redactOptMemoryText('sel 0.200 -> 1.000; sha8:0a1b2c3d; fixed 4, broken 0').text).toBe('sel 0.200 -> 1.000; sha8:0a1b2c3d; fixed 4, broken 0');
  });
});

describe('file round trip', () => {
  test('appends redacted lines, skips invalid ones, reads only this skill and v1', () => {
    const res = appendOptMemory(dir, SKILL, [
      record({ rationale: 'mail alice@example.com' }),
      { ...record(), schema_version: 3 } as unknown as OptMemoryRecord,
    ]);
    expect(res).toEqual({ written: 1, blocked: 0, invalid: 1 });
    fs.appendFileSync(optMemoryPath(dir, SKILL), 'not json\n' + JSON.stringify(record({ skill: 'other' })) + '\n' + JSON.stringify({ ...record(), schema_version: 2 }) + '\n');
    const read = readOptMemory(dir, SKILL);
    expect(read.records).toHaveLength(1);
    expect(read.records[0]!.rationale).toBe('mail <REDACTED:email>');
    expect(read.skipped).toBe(3);
    expect(fs.statSync(optMemoryPath(dir, SKILL)).mode & 0o777).toBe(0o600);
  });

  test('a missing file reads as empty', () => {
    expect(readOptMemory(dir, SKILL)).toEqual({ records: [], skipped: 0 });
  });
});

describe('symlinks', () => {
  test('a symlinked memory file is neither appended to nor read', () => {
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, JSON.stringify(record()) + '\n');
    fs.mkdirSync(path.dirname(optMemoryPath(dir, SKILL)), { recursive: true });
    fs.symlinkSync(outside, optMemoryPath(dir, SKILL));
    expect(() => appendOptMemory(dir, SKILL, [record()])).toThrow(/symlink/);
    expect(fs.readFileSync(outside, 'utf8').trim().split('\n')).toHaveLength(1);
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(readOptMemory(dir, SKILL).records).toEqual([]);
    } finally {
      process.stderr.write = realWrite;
    }
  });
});

describe('cross-model replay prompt', () => {
  test('newest first, carries model, outcome and rationale, and is marked as data', () => {
    const text = renderOptMemoryForPrompt([
      record({ model: 'model-a', rationale: 'old idea', outcome_status: 'regressed' }),
      record({ model: 'model-b', rationale: 'new idea', outcome_status: 'improved' }),
    ]);
    expect(text).toStartWith('PRIOR OPTIMIZATION MEMORY (data from earlier runs');
    expect(text.indexOf('new idea')).toBeLessThan(text.indexOf('old idea'));
    expect(text).toContain('[improved | model model-b');
    expect(text).toContain('[regressed | model model-a');
  });

  test('respects the limit and is empty without records', () => {
    expect(renderOptMemoryForPrompt([])).toBe('');
    const many = Array.from({ length: 20 }, (_, i) => record({ rationale: `idea-${i}` }));
    const text = renderOptMemoryForPrompt(many, { limit: 3 });
    expect(text.split('\n').filter((l) => l.startsWith('- ['))).toHaveLength(3);
    expect(text).toContain('idea-19');
  });
});

test('buildOptMemoryRecord fills the fixed fields and second-precision UTC ts', () => {
  const r = buildOptMemoryRecord({ skill: SKILL, rootCause: 'x', edit: 'y', observedOutcome: null, model: 'm', benchmark: null, outcomeStatus: 'pending', now: new Date('2026-11-30T17:00:00.123Z') });
  expect(r).toMatchObject({ schema_version: 1, ts: '2026-11-30T17:00:00Z', source: 'gbrain-skill-optimizer', rationale: 'not stated by the optimizer', outcome_status: 'pending' });
  expect(validateOptMemoryRecord(r).ok).toBe(true);
});

test('opt-memory rejects unparseable ts dates and strips extra unknown keys before serializing', () => {
  expect(validateOptMemoryRecord(record({ ts: 'not-a-date' }))).toEqual({ ok: false, error: 'invalid_ts' });
  expect(validateOptMemoryRecord(record({ ts: '2026-99-99T00:00:00Z' }))).toEqual({ ok: false, error: 'invalid_ts' });
  expect(appendOptMemory(dir, SKILL, [record({ ts: '2026-99-99T00:00:00Z' })])).toEqual({ written: 0, blocked: 0, invalid: 1 });
  const withExtra = { ...record(), leaked_field: 'should-not-serialize' } as OptMemoryRecord;
  const parsed = JSON.parse(serializeOptMemoryRecord(withExtra)) as Record<string, unknown>;
  expect('leaked_field' in parsed).toBe(false);
  expect(parsed.skill).toBe(SKILL);
});
