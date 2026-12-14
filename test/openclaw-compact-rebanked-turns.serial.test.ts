/**
 * #10883 / #10884: OpenClaw compaction must not re-bank turns an earlier
 * segment of the same session already holds (failed-then-retried compaction,
 * capped overlapping windows, or multi-segment daily overlaps), so Dream
 * synthesizes each turn once.
 *
 * SERIAL: mutates GBRAIN_HOME via withEnv and swaps module-level transcript
 * runtime loader + SDK load state.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __resetSdkLoadStateForTests,
  __setTranscriptRuntimeLoaderForTests,
  createGBrainContextEngine,
} from '../src/core/context-engine.ts';
import { readSegmentLedger } from '../src/core/context/corpus-segments.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import { withEnv } from './helpers/with-env.ts';

const event = (type: string, extra: Record<string, unknown> = {}) => ({ type, timestamp: '2026-10-01T10:00:00Z', ...extra });
const message = (text: string, role: 'user' | 'assistant' = 'user') =>
  event('message', { id: crypto.randomUUID(), message: { role, content: [{ type: 'text', text }] } });
const target = { agentId: 'main', sessionId: 'oc-rebank', sessionKey: 'agent:main:one', storePath: '/x/agents/main/sessions/sessions.json' };

describe('OpenClaw compact() skips turns already banked for the session (#10883)', () => {
  let home: string;
  let workspace: string;

  beforeEach(() => {
    __resetSdkLoadStateForTests();
    home = mkdtempSync(join(tmpdir(), 'gb-oc-rebank-'));
    workspace = join(home, 'ws');
    mkdirSync(workspace, { recursive: true });
  });

  afterEach(() => {
    __setTranscriptRuntimeLoaderForTests(undefined);
    rmSync(home, { recursive: true, force: true });
  });

  const spool = () => join(home, '.gbrain', 'transcripts', 'corpus', 'sourced');
  const segments = () => (existsSync(spool()) ? readdirSync(spool()).filter((n) => n.includes('.seg-') && n.endsWith('.txt')).sort() : []);
  const compactWith = async (events: unknown[]) => {
    __setTranscriptRuntimeLoaderForTests(async () => ({ readSessionTranscriptEvents: async () => events }));
    const engine = createGBrainContextEngine({ workspaceDir: workspace });
    return (await engine.compact({ sessionId: 'oc-rebank', sessionTarget: target } as never)).result as {
      gbrain_checkpoint?: { status: string; reason?: string };
    };
  };

  it('writes only new trailing turns on overlapping retries, skips pure repeats, and keeps later repeated text after a fresh turn', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const head = [event('session', { id: 'oc-rebank' }), message('ALPHA turn one'), message('BRAVO turn two', 'assistant')];
    const first = await compactWith(head);
    expect(first.gbrain_checkpoint?.status).toBe('banked');
    expect(segments().length).toBe(1);

    // Retry covering the same turns plus one new turn: only CHARLIE is written.
    const second = await compactWith([...head, message('CHARLIE turn three')]);
    expect(second.gbrain_checkpoint?.status).toBe('banked');
    expect(segments().length).toBe(2);
    const bodies = segments().map((n) => readFileSync(join(spool(), n), 'utf8'));
    const charlie = bodies.filter((b) => b.includes('CHARLIE'));
    expect(charlie.length).toBe(1);
    expect(charlie[0]).not.toContain('ALPHA');
    expect(charlie[0]).not.toContain('BRAVO');

    // Pure repeat of already-banked turns across multiple prior segments: skipped, no new file or ledger entry.
    const segCountBefore = segments().length;
    const ledgerCountBefore = readSegmentLedger(spool(), 'oc-rebank').length;
    const third = await compactWith([...head, message('CHARLIE turn three')]);
    expect(third.gbrain_checkpoint).toMatchObject({ status: 'skipped', reason: 'already_banked' });
    expect(segments().length).toBe(segCountBefore);
    expect(readSegmentLedger(spool(), 'oc-rebank').length).toBe(ledgerCountBefore);
    const hb = await readHeartbeatTail(20);
    expect(hb.at(-1)).toMatchObject({ outcome: 'ok', reason: 'already_banked', segment: 'already_banked' });

    // Multi-segment overlap + new turn: drops all leading turns banked across seg 1 and seg 2, writes only DELTA.
    const fourth = await compactWith([...head, message('CHARLIE turn three'), message('DELTA turn four')]);
    expect(fourth.gbrain_checkpoint?.status).toBe('banked');
    const bodies4 = segments().map((n) => readFileSync(join(spool(), n), 'utf8'));
    const delta = bodies4.filter((b) => b.includes('DELTA'));
    expect(delta.length).toBe(1);
    expect(delta[0]).not.toContain('ALPHA');
    expect(delta[0]).not.toContain('BRAVO');
    expect(delta[0]).not.toContain('CHARLIE');

    // After a real compaction boundary, leading recurring text that appeared earlier (not at the tail) is kept intact.
    const fifth = await compactWith([
      ...head,
      message('CHARLIE turn three'),
      message('DELTA turn four'),
      event('compaction'),
      message('ALPHA turn one'),
      message('ECHO fresh post-boundary turn'),
    ]);
    expect(fifth.gbrain_checkpoint?.status).toBe('banked');
    const bodies5 = segments().map((n) => readFileSync(join(spool(), n), 'utf8'));
    const echo = bodies5.filter((b) => b.includes('ECHO'));
    expect(echo.length).toBe(1);
    expect(echo[0]).toContain('ALPHA turn one');
  }));
});
