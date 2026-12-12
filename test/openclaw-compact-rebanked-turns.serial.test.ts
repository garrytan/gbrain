/**
 * OpenClaw compaction must not re-bank turns an earlier segment of the same
 * session already holds (failed-then-retried compaction, overlapping window):
 * Dream would synthesize them twice. SERIAL: GBRAIN_HOME + transcript runtime fake.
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
import { withEnv } from './helpers/with-env.ts';

const event = (type: string, extra: Record<string, unknown> = {}) => ({ type, timestamp: '2026-10-01T10:00:00Z', ...extra });
const message = (text: string) => event('message', { id: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'text', text }] } });
const target = { agentId: 'main', sessionId: 'oc-rebank', sessionKey: 'agent:main:one', storePath: '/x/agents/main/sessions/sessions.json' };

describe('compact() skips turns already banked for the session', () => {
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
  const segments = () => (existsSync(spool()) ? readdirSync(spool()).filter((n) => n.includes('.seg-') && n.endsWith('.txt')) : []);
  const compactWith = async (events: unknown[]) => {
    __setTranscriptRuntimeLoaderForTests(async () => ({ readSessionTranscriptEvents: async () => events }));
    const engine = createGBrainContextEngine({ workspaceDir: workspace });
    return (await engine.compact({ sessionId: 'oc-rebank', sessionTarget: target } as never)).result as { gbrain_checkpoint?: { status: string; reason?: string } };
  };

  it('writes only the new turns of an overlapping window and nothing for a pure repeat', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const head = [event('session', { id: 'oc-rebank' }), message('ALPHA turn one'), message('BRAVO turn two')];
    const first = await compactWith(head);
    expect(first.gbrain_checkpoint?.status).toBe('banked');
    expect(segments().length).toBe(1);

    // Retry covering the same turns plus one more: only the new turn is written.
    const second = await compactWith([...head, message('CHARLIE turn three')]);
    const bodies = segments().map((n) => readFileSync(join(spool(), n), 'utf8'));
    const charlie = bodies.filter((b) => b.includes('CHARLIE'));
    expect(charlie.length).toBe(1);
    expect(charlie[0]).not.toContain('ALPHA');
    expect(charlie[0]).not.toContain('BRAVO');
    expect(second.gbrain_checkpoint?.status).toBe('banked');

    // A pure repeat of already banked turns writes no segment.
    const before = segments().length;
    const third = await compactWith([...head, message('CHARLIE turn three')]);
    expect(segments().length).toBe(before);
    expect(third.gbrain_checkpoint?.status).toBe('skipped');
  }));
});
