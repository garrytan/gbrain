/**
 * #13394 Postgres arm: prove extract_atoms and chronicle persist atoms/events
 * on real Postgres when a model reply quotes a code block containing `[]`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runPhaseExtractAtoms } from '../../src/core/cycle/extract-atoms.ts';
import { parseJudgeJson, runChronicleExtract } from '../../src/core/chronicle/extract-events.ts';
import type { ChatResult } from '../../src/core/ai/gateway.ts';

const TICKS = '```';
const describeDb = hasDatabase() ? describe : describe.skip;

describeDb('Postgres #13394 quoted code blocks in atoms and chronicle', () => {
  let engine: PostgresEngine;
  const atomPayload = {
    title: 'Reset traversal list per run',
    atom_type: 'insight' as const,
    body: 'Creating a fresh array each run avoids stale skips.',
    source_quote: `Snippet:\n${TICKS}ts\nconst seen = [];\n${TICKS}`,
    lesson: 'Avoid shared mutable traversal state.',
  };
  const eventPayload = {
    when: '2026-12-10T16:00:00Z',
    who: ['people/alice-example'],
    what: `Alice merged parser guard for ${TICKS}ts\nconst seen = [];\n${TICKS}`,
    kind: 'milestone' as const,
  };

  beforeAll(async () => { engine = await setupDB(); }, 60000);
  afterAll(async () => { await teardownDB(); });
  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('TRUNCATE pages CASCADE');
  });

  test('extract_atoms saves atom and does not tombstone page when reply quotes []', async () => {
    const slug = 'meetings/coding-note-13394';
    const body = 'Synthetic engineering session discussing traversal state resets. '.repeat(12);
    await engine.putPage(slug, { title: 'Coding session', type: 'meeting', compiled_truth: body, timeline: '' });

    const text = JSON.stringify([atomPayload]);
    const chat = async (): Promise<ChatResult> => ({
      text,
      blocks: [{ type: 'text', text }],
      stopReason: 'end',
      usage: { input_tokens: 100, output_tokens: 60, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5',
      providerId: 'anthropic',
    } as ChatResult);

    const res = await runPhaseExtractAtoms(engine, { _transcripts: [], _chat: chat });
    expect(res.details.atoms_extracted).toBe(1);
    const states = await engine.executeRaw<{ tombstoned: boolean; fail_count: number }>('SELECT tombstoned, fail_count FROM extract_atoms_page_state');
    expect(states).toEqual([{ tombstoned: true, fail_count: 0 }]);
    const atoms = await engine.executeRaw<{ title: string }>("SELECT title FROM pages WHERE type='atom' AND deleted_at IS NULL");
    expect(atoms.map(a => a.title)).toContain(atomPayload.title);
  });

  test('runChronicleExtract saves event when reply quotes []', async () => {
    const slug = 'meetings/2026-12-10-parser-pg';
    const body = 'Synthetic meeting notes covering the parser release and test run. '.repeat(8);
    await engine.putPage(slug, {
      type: 'meeting',
      title: 'Parser review',
      compiled_truth: body,
      frontmatter: { attendees: ['people/alice-example'] },
      effective_date: new Date('2026-12-10T16:00:00Z'),
    });

    const parsed = parseJudgeJson(JSON.stringify([eventPayload]));
    const out = await runChronicleExtract(engine, {
      slug,
      judge: async () => (parsed === null ? { events: [], failure: 'parse_failed' } : { events: parsed }),
    });
    expect(out.status).toBe('extracted');
    expect(out.events_written).toBe(1);
  });
});
