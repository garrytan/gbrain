import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { opaqueId } from '../src/core/episodes/identity.ts';
import { loadFixture } from '../src/core/episodes/portable.ts';
import type { EpisodeEvent, EpisodeInput, EpisodeRead } from '../src/core/episodes/types.ts';
import { sanitizeEvent } from '../src/core/episodes/validate.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');
const SCHEMA_PATH = resolve(REPO_ROOT, 'docs', 'reference', 'engineering-event-v1.schema.json');
const GUIDE_PATH = resolve(REPO_ROOT, 'docs', 'guides', 'episodes-portable.md');
const FIXTURE_PATH = resolve(TEST_DIR, 'fixtures', 'episodes', 'fixture.json');
const EVENTS_PATH = resolve(TEST_DIR, 'fixtures', 'episodes', 'events.jsonl');

function makeRead(input: EpisodeInput, dictionary: string[]): EpisodeRead {
  return {
    scope: { source_id: 'build', tenant: 'lab', project: 'demo', room: 'dev' },
    input,
    cursor: {},
    dictionary,
    maxBytes: 1048576,
    maxEvents: 100,
    deadline: Date.now() + 5000,
    since: '2026-01-01T00:00:00Z',
    until: '2026-01-03T00:00:00Z',
    live: false,
  };
}

function baseEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 'engineering-event/v1',
    source_id: 'build',
    tenant: 'lab',
    project: 'demo',
    room: 'dev',
    event_id: 'e1',
    producer_stream: 'main',
    seq: 1,
    occurred_at: '2026-01-01T00:00:00Z',
    kind: 'run',
    status: 'running',
    provenance: 'observed',
    run_id: 'r1',
    cited_event_ids: [],
    unknown_fields: [],
    ...overrides,
  };
}

describe('engineering-event/v1 JSON Schema and portable guide', () => {
  test('compiles strictly under JSON Schema Draft 2020-12 and validates bundled fixture with sanitizeEvent parity', async () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>;
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.additionalProperties).toBe(false);

    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(schema);

    const fx = await loadFixture(FIXTURE_PATH, 'build', 'demo', '2026-01-05T00:00:00Z');
    const byStream = new Map(fx.policy.inputs.map((i) => [i.id, i]));
    const rawLines = readFileSync(EVENTS_PATH, 'utf8').trim().split('\n');
    expect(rawLines.length).toBe(21);

    for (const line of rawLines) {
      const ev = JSON.parse(line) as EpisodeEvent;
      const ok = validate(ev);
      expect(ok, `schema errors for ${ev.event_id}: ${JSON.stringify(validate.errors)}`).toBe(true);
      const input = byStream.get(ev.producer_stream)!;
      const sanitized = sanitizeEvent(ev, makeRead(input, fx.policy.dictionary));
      expect(sanitized, `sanitizeEvent rejected ${ev.event_id}`).not.toBeNull();
      expect(sanitized!.redacted, `sanitizeEvent redacted ${ev.event_id}`).toBe(false);
    }

    const opaqueEvent = baseEvent({
      event_id: opaqueId('event', 'build', 'lab', 'demo', 'dev', 'main', 'n1', 'run'),
      run_id: opaqueId('run', 'main', 'r-native'),
      session_id: opaqueId('session', 'main', 's-native'),
      call_id: opaqueId('call', 'main', 'c-native'),
    });
    expect(validate(opaqueEvent)).toBe(true);
    const opaqueSanitized = sanitizeEvent(opaqueEvent, makeRead(byStream.get('main')!, fx.policy.dictionary));
    expect(opaqueSanitized).not.toBeNull();
    expect(opaqueSanitized!.redacted).toBe(false);

    const contentBlocksEvent = baseEvent({
      kind: 'tool_result',
      status: 'error',
      tool: 'test-runner',
      result: { exit_code: 1, content_blocks: 2 },
    });
    expect(validate(contentBlocksEvent), JSON.stringify(validate.errors)).toBe(true);
    const cbSan = sanitizeEvent(contentBlocksEvent, makeRead(byStream.get('main')!, fx.policy.dictionary));
    expect(cbSan?.redacted).toBe(false);
    expect(cbSan?.result).toEqual({ exit_code: 1, content_blocks: 2 });

    const compactionEvent = baseEvent({
      kind: 'compaction',
      status: 'ok',
      result: { tokens_before: 12000 },
    });
    expect(validate(compactionEvent), JSON.stringify(validate.errors)).toBe(true);
    const cpSan = sanitizeEvent(compactionEvent, makeRead(byStream.get('main')!, fx.policy.dictionary));
    expect(cpSan?.redacted).toBe(false);
    expect(cpSan?.result).toEqual({ tokens_before: 12000 });
  });

  test('rejects forbidden authority fields, free text, invalid enums, and contract violations', async () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>;
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(schema);

    const fx = await loadFixture(FIXTURE_PATH, 'build', 'demo', '2026-01-03T00:00:00Z');
    const mainInput = fx.policy.inputs.find((i) => i.id === 'main')!;
    const req = makeRead(mainInput, fx.policy.dictionary);

    const invalidCases: Array<{ name: string; doc: Record<string, unknown>; mustRejectOrRedact: 'reject' | 'redact' }> = [
      { name: 'visibility field', doc: baseEvent({ visibility: 'public' }), mustRejectOrRedact: 'reject' },
      { name: 'visibility_acl field', doc: baseEvent({ visibility_acl: ['all'] }), mustRejectOrRedact: 'reject' },
      { name: 'classification field', doc: baseEvent({ classification: 'internal' }), mustRejectOrRedact: 'reject' },
      { name: 'authority principal field', doc: baseEvent({ principal: 'admin' }), mustRejectOrRedact: 'redact' },
      { name: 'authority verifier field', doc: baseEvent({ verifier: true }), mustRejectOrRedact: 'redact' },
      { name: 'trusted first_available_at field', doc: baseEvent({ first_available_at: '2026-01-01T00:00:05Z' }), mustRejectOrRedact: 'redact' },
      { name: 'arbitrary extra property', doc: baseEvent({ raw_prompt: 'secret text' }), mustRejectOrRedact: 'redact' },
      { name: 'free-text reason', doc: baseEvent({ reason: 'failed because cache was cold' }), mustRejectOrRedact: 'redact' },
      { name: 'path in tool', doc: baseEvent({ tool: '/usr/bin/bun' }), mustRejectOrRedact: 'redact' },
      { name: 'prototype key in term', doc: baseEvent({ tool: '__proto__' }), mustRejectOrRedact: 'redact' },
      { name: 'invalid kind', doc: baseEvent({ kind: 'chat_message' }), mustRejectOrRedact: 'reject' },
      { name: 'invalid status', doc: baseEvent({ status: 'succeeded' }), mustRejectOrRedact: 'reject' },
      { name: 'derived without citations', doc: baseEvent({ provenance: 'derived', cited_event_ids: [] }), mustRejectOrRedact: 'reject' },
      { name: 'over 32 citations', doc: baseEvent({ cited_event_ids: Array.from({ length: 33 }, (_, i) => `e${i + 1}`) }), mustRejectOrRedact: 'reject' },
      { name: 'applied skill without step_id', doc: baseEvent({ kind: 'skill_event', skill_id: 'skill-cache-fix', revision: 'a'.repeat(64), stage: 'applied' }), mustRejectOrRedact: 'redact' },
      { name: 'non-UTC occurred_at', doc: baseEvent({ occurred_at: '2026-01-01T00:00:00+00:00' }), mustRejectOrRedact: 'reject' },
      { name: 'invalid artifact_hash', doc: baseEvent({ artifact_hash: 'not-a-sha256' }), mustRejectOrRedact: 'redact' },
      { name: 'args without tool', doc: baseEvent({ args: { retries: 1 } }), mustRejectOrRedact: 'redact' },
      { name: 'args with string value', doc: baseEvent({ tool: 'test-runner', args: { count: 'one' } }), mustRejectOrRedact: 'redact' },
      { name: 'args with unallowlisted key', doc: baseEvent({ tool: 'test-runner', args: { command: 1 } }), mustRejectOrRedact: 'redact' },
      { name: 'negative seq', doc: baseEvent({ seq: -1 }), mustRejectOrRedact: 'reject' },
      { name: 'unknown field name not in schema', doc: baseEvent({ unknown_fields: ['not_a_field'] }), mustRejectOrRedact: 'redact' },
    ];

    for (const tc of invalidCases) {
      expect(validate(tc.doc), `schema should reject ${tc.name}`).toBe(false);
      const sanitized = sanitizeEvent(tc.doc, req);
      if (tc.mustRejectOrRedact === 'reject') {
        expect(sanitized, `sanitizeEvent should reject ${tc.name}`).toBeNull();
      } else {
        expect(sanitized === null || sanitized.redacted === true, `sanitizeEvent should reject or redact ${tc.name}`).toBe(true);
      }
    }
  });

  test('portable guide covers core contract points and every JSON example conforms to the schema', () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>;
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(schema);

    const guide = readFileSync(GUIDE_PATH, 'utf8');
    expect(guide).toContain('docs/reference/engineering-event-v1.schema.json');
    expect(guide).toContain('engineering-event/v1');
    expect(guide).toContain('dictionary');
    expect(guide).toContain('first_available_at');
    expect(guide).toContain('generation_changed');
    expect(guide).toContain('64 KiB');
    expect(guide).toContain('4 KiB');

    const jsonBlocks = [...guide.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
    expect(jsonBlocks.length).toBeGreaterThanOrEqual(1);
    for (const block of jsonBlocks) {
      for (const line of block.trim().split('\n')) {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (obj.schema_version === 'engineering-event/v1') {
          expect(validate(obj), `guide example invalid: ${JSON.stringify(validate.errors)}`).toBe(true);
        }
      }
    }
  });
});
