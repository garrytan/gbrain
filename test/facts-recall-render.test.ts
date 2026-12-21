/**
 * v0.31 Phase 6 — `gbrain recall --today` markdown render shape.
 *
 * Pins kind icons present in the output, entity grouping, and the empty
 * state. Captures stdout via process.stdout.write override.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runRecall } from '../src/commands/recall.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const origWrite = process.stdout.write.bind(process.stdout);
let captured = '';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  process.stdout.write = origWrite;
});

beforeEach(() => {
  captured = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stdout.write;
});

describe('gbrain recall --today', () => {
  test('empty state prints "No facts captured today yet."', async () => {
    await runRecall(engine, ['--today', '--source', 'empty-source-x']);
    expect(captured).toContain('Hot memory — ');
    expect(captured).toContain('No facts captured today yet.');
    process.stdout.write = origWrite;
  });

  test('kind icons appear in the rendered output', async () => {
    // Reset capture
    captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;

    await engine.insertFact(
      { fact: 'event-fact', kind: 'event', entity_slug: 'render-test-e', source: 'test' },
      { source_id: 'default' },
    );
    await engine.insertFact(
      { fact: 'pref-fact', kind: 'preference', entity_slug: 'render-test-p', source: 'test' },
      { source_id: 'default' },
    );
    await engine.insertFact(
      { fact: 'commit-fact', kind: 'commitment', entity_slug: 'render-test-c', source: 'test' },
      { source_id: 'default' },
    );
    await engine.insertFact(
      { fact: 'belief-fact', kind: 'belief', entity_slug: 'render-test-b', source: 'test' },
      { source_id: 'default' },
    );
    await engine.insertFact(
      { fact: 'fact-fact', kind: 'fact', entity_slug: 'render-test-f', source: 'test' },
      { source_id: 'default' },
    );
    await engine.insertFact(
      { fact: 'idea-fact', kind: 'idea', entity_slug: 'render-test-i', source: 'test' },
      { source_id: 'default' },
    );

    await runRecall(engine, ['--today']);
    process.stdout.write = origWrite;

    expect(captured).toContain('📅');  // event
    expect(captured).toContain('🎯');  // preference
    expect(captured).toContain('🤝');  // commitment
    expect(captured).toContain('💭');  // belief
    expect(captured).toContain('📌');  // fact
    expect(captured).toContain('💡');  // idea
  });

  // The --today window starts at local midnight, so its heading must name the local day, not the UTC day.
  test('the heading names the local day the --today window covers', async () => {
    const timeZone = new Date().getUTCHours() < 12 ? 'Etc/GMT+12' : 'Pacific/Kiritimati';
    const localDay = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    expect(localDay).not.toBe(new Date().toISOString().slice(0, 10));
    await engine.insertFact(
      { fact: 'local-day-fact', kind: 'event', entity_slug: 'render-test-day', source: 'test' },
      { source_id: 'default' },
    );

    await withEnv({ TZ: timeZone }, () => runRecall(engine, ['--today']));
    process.stdout.write = origWrite;

    expect(captured).toContain('local-day-fact');
    expect(captured).toContain(`# Hot memory — ${localDay}`);
  });

  // The heading follows the window, not the render-time clock: a --watch run past midnight keeps its window's day.
  test('the heading names the day the window starts on, read in local time', async () => {
    await engine.insertFact(
      { fact: 'window-day-fact', kind: 'event', entity_slug: 'render-test-window', source: 'test' },
      { source_id: 'default' },
    );
    await withEnv({ TZ: 'Pacific/Kiritimati' }, () => runRecall(engine, ['--today', '--since', '2026-01-05T00:30:00']));
    process.stdout.write = origWrite;

    expect(captured).toContain('window-day-fact');
    expect(captured).toContain('# Hot memory — 2026-01-05\n');
  });

  // #11792: a day-only date is stored as UTC midnight of that day, which west of UTC falls before local midnight.
  test('west of UTC, a fact dated today shows while last evening and yesterday stay out (#11792)', async () => {
    const timeZone = 'America/Los_Angeles';
    const localDay = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const dayStart = new Date(`${localDay}T00:00:00Z`);
    const add = (fact: string, valid_from: Date) => engine.insertFact(
      { fact, kind: 'event', entity_slug: 'render-test-west', source: 'test', valid_from },
      { source_id: 'default' },
    );
    await add('west-dated-today', dayStart);
    await add('west-last-evening', new Date(dayStart.getTime() + 60_000));
    await add('west-dated-yesterday', new Date(dayStart.getTime() - 86_400_000));

    await withEnv({ TZ: timeZone }, () => runRecall(engine, ['--today']));
    process.stdout.write = origWrite;

    expect(captured).toContain(`# Hot memory — ${localDay}\n`);
    expect(captured).toContain('west-dated-today');
    expect(captured).not.toContain('west-last-evening');
    expect(captured).not.toContain('west-dated-yesterday');
  });

  test('west of UTC, --today --limit N does not evict today day-only facts behind yesterday evening facts, and explicit --since is not widened (#11792)', async () => {
    const timeZone = 'America/Los_Angeles';
    const src = 'limit-west-src';
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [src]);
    const localDay = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const dayStart = new Date(`${localDay}T00:00:00Z`);
    const add = (fact: string, valid_from: Date, entity = 'limit-west') => engine.insertFact(
      { fact, kind: 'event', entity_slug: entity, source: 'test', valid_from },
      { source_id: src },
    );
    await add('limit-west-today-dayonly', dayStart);
    for (let i = 1; i <= 5; i++) {
      await add(`limit-west-evening-${i}`, new Date(dayStart.getTime() + i * 60_000));
    }
    // 1 yesterday-evening entity hit + 1 today timed text hit to verify entity-text fallback fires after today filtering
    await add('evening-entity-only', new Date(dayStart.getTime() + 120_000), 'west-fallback-target');
    await add('west-fallback-target timed today text hit', new Date(dayStart.getTime() + 12 * 3_600_000), 'other-entity');

    // --today --limit 2 must still return today's day-only fact despite 5 newer-in-UTC yesterday-evening facts
    await withEnv({ TZ: timeZone }, () => runRecall(engine, ['--today', '--source', src, '--limit', '2', '--json']));
    process.stdout.write = origWrite;
    const limOut = JSON.parse(captured.trim()) as { facts: Array<{ fact: string }>; total: number };
    expect(limOut.facts.some(f => f.fact === 'limit-west-today-dayonly')).toBe(true);
    expect(limOut.facts.some(f => f.fact.startsWith('limit-west-evening-'))).toBe(false);

    // Explicit --since overrides --today without widening back to UTC midnight
    captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;
    const explicitSince = new Date(dayStart.getTime() + 11 * 3_600_000).toISOString();
    await withEnv({ TZ: timeZone }, () => runRecall(engine, ['--today', '--source', src, '--since', explicitSince, '--json']));
    process.stdout.write = origWrite;
    const expOut = JSON.parse(captured.trim()) as { facts: Array<{ fact: string }> };
    expect(expOut.facts.some(f => f.fact === 'limit-west-today-dayonly')).toBe(false);
    expect(expOut.facts.some(f => f.fact.includes('timed today text hit'))).toBe(true);

    // Positional entity with only a yesterday-evening fact falls back to today's text match
    captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;
    await withEnv({ TZ: timeZone }, () => runRecall(engine, ['--today', '--source', src, 'west-fallback-target', '--json']));
    process.stdout.write = origWrite;
    const fbOut = JSON.parse(captured.trim()) as { facts: Array<{ fact: string }> };
    expect(fbOut.facts.some(f => f.fact.includes('timed today text hit'))).toBe(true);
    expect(fbOut.facts.some(f => f.fact === 'evening-entity-only')).toBe(false);

    // Verb form (--today --query) also includes today's day-only fact and excludes yesterday evening
    captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;
    await withEnv({ TZ: timeZone }, () => runRecall(engine, ['--today', '--source', src, '--query', 'limit-west-today-dayonly', '--json']));
    process.stdout.write = origWrite;
    const verbOut = JSON.parse(captured.trim()) as { facts: Array<{ fact: string }> };
    expect(verbOut.facts.some(f => f.fact === 'limit-west-today-dayonly')).toBe(true);
    expect(verbOut.facts.some(f => f.fact.startsWith('limit-west-evening-'))).toBe(false);
  });
});

describe('gbrain recall --json', () => {
  test('emits valid JSON with effective_confidence per row', async () => {
    captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;

    await runRecall(engine, ['--json', '--limit', '20']);
    process.stdout.write = origWrite;

    const parsed = JSON.parse(captured.trim());
    expect(parsed.facts).toBeDefined();
    expect(Array.isArray(parsed.facts)).toBe(true);
    expect(typeof parsed.total).toBe('number');
    if (parsed.facts.length > 0) {
      const f = parsed.facts[0];
      expect(typeof f.id).toBe('number');
      expect(typeof f.fact).toBe('string');
      expect(typeof f.kind).toBe('string');
      expect(typeof f.confidence).toBe('number');
      expect(typeof f.effective_confidence).toBe('number');
    }
  });
});

describe('gbrain recall --as-context', () => {
  test('emits markdown comment-wrapped block', async () => {
    captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write;

    await runRecall(engine, ['--as-context', '--limit', '5']);
    process.stdout.write = origWrite;

    expect(captured.startsWith('<!-- gbrain hot memory') || captured.includes('gbrain hot memory')).toBe(true);
  });
});
