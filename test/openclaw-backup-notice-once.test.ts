/**
 * The backup line comes once per OpenClaw chat.
 *
 * Protects: OpenClaw builds a new context engine for every question, and with Claude on
 * its own runner every line GBrain adds stays in the chat. So what the line already said
 * must outlive the engine object, and only a changed state may bring it back.
 * Regression it catches: the line was remembered in the engine object and came with every question.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKUP_STATUS_SCHEMA_VERSION, invalidateBackupStatus, saveBackupStatus, type BackupStatus } from '../src/core/backup/status-file.ts';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { KeptTurnStore } from '../src/core/context/kept-turns.ts';
import { createOpenClawCoreLane } from '../src/core/context/openclaw-core.ts';
import { withEnv } from './helpers/with-env.ts';

type Msg = { role: string; content: unknown };
const UNVERIFIED = 'Current backup recovery is not verified';
let home = '', ws = '';

function status(unbacked: string[], overall: 'warn' | 'ok' = 'warn'): BackupStatus {
  const assets = ['notes-example', 'work-example'].map((id) => ({ kind: 'source_repo' as const, id, state: unbacked.includes(id) ? 'no_remote' as const : 'ok' as const }));
  return {
    schema_version: BACKUP_STATUS_SCHEMA_VERSION, checked_at: new Date().toISOString(), gbrain_version: '0.0.0-test', interval_days: 30, computed_by: 'cli', overall, assets,
    totals: { assets: 2, no_remote: unbacked.length, unpushed: 0, failing: 0, recoverable_repos: 2 - unbacked.length, pages_at_risk: 0 },
  } as BackupStatus;
}

class Chat {
  history: Msg[] = [];
  private kept = new KeptTurnStore();
  constructor(private sessionId: string, private model = 'claude-opus-5-6', private provider = 'anthropic') {}
  /** What the model gets for one question, from an engine made for this question alone. */
  async send(prompt: string): Promise<string> {
    const engine = createGBrainContextEngine({
      workspaceDir: ws, promptCacheMode: 'tail_ephemeral', keptTurns: this.kept, resolveEntities: async () => null,
      coreLane: createOpenClawCoreLane({ timeoutMs: 1000, fetcher: async () => ({ kind: 'fresh', value: { text: 'Core.', pressure: null }, identity: 'v2/gen=1' }) }),
    });
    const r = await engine.assemble({
      sessionId: this.sessionId, sessionKey: 'agent:main:main', messages: structuredClone(this.history), prompt, tokenBudget: 180_000, model: this.model,
      runtimeSettings: { executionHost: { id: 'openclaw-embedded' }, model: { requested: this.model, resolved: this.model, provider: this.provider } },
      runtimeContext: { transcriptStorage: { kind: 'sqlite' } },
    } as never);
    return JSON.stringify([r.systemPromptAddition ?? '', r.messages]);
  }
  async ask(prompt: string): Promise<string> {
    const sent = await this.send(prompt);
    this.history.push({ role: 'user', content: prompt }, { role: 'assistant', content: [{ type: 'text', text: 'Answered.' }] });
    return sent;
  }
}
const count = (sent: string, text = UNVERIFIED) => sent.split(text).length - 1;
const inHome = (fn: () => Promise<void>) => () => withEnv({ GBRAIN_HOME: home, GBRAIN_BACKUP_CHECK: undefined }, fn);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-backup-once-')); ws = join(home, 'ws');
  mkdirSync(join(home, '.gbrain')); mkdirSync(join(ws, 'memory'), { recursive: true });
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe('the backup line on OpenClaw', () => {
  test('with Claude it stays where it was first added and is never added again', inHome(async () => {
    saveBackupStatus(status([]));
    const chat = new Chat('kept-1');
    const sent = [await chat.ask('One?'), await chat.ask('Two?'), await chat.ask('Three?')];
    expect(sent.map((s) => count(s))).toEqual([1, 1, 1]);
    expect(sent[2]!.indexOf(UNVERIFIED)).toBeLessThan(sent[2]!.indexOf('One?'));
  }));

  test('with another model it is sent with the first question only', inHome(async () => {
    saveBackupStatus(status([]));
    const chat = new Chat('other-1', 'gpt-6.3-astra', 'openai');
    expect([await chat.ask('One?'), await chat.ask('Two?'), await chat.ask('Three?')].map((s) => count(s))).toEqual([1, 0, 0]);
  }));

  test('another chat gets its own', inHome(async () => {
    saveBackupStatus(status([]));
    expect(count(await new Chat('first').ask('One?'))).toBe(1);
    expect(count(await new Chat('second').ask('One?'))).toBe(1);
  }));

  test('it comes back when the state changes, and only then', inHome(async () => {
    const chat = new Chat('changes', 'gpt-6.3-astra', 'openai');
    const line = 'any git remote';
    saveBackupStatus(status(['notes-example']));
    expect(count(await chat.ask('One?'), line)).toBe(1);
    saveBackupStatus({ ...status(['notes-example']), checked_at: new Date(Date.now() + 1000).toISOString() });
    expect(count(await chat.ask('Checked again, nothing new?'), line)).toBe(0);
    saveBackupStatus(status(['notes-example', 'work-example']));
    expect(count(await chat.ask('One more without a backup?'), line)).toBe(1);
    invalidateBackupStatus();
    expect(count(await chat.ask('No status at all?'), line)).toBe(0);
    saveBackupStatus(status(['notes-example', 'work-example']));
    expect(count(await chat.ask('Same state as before?'), line)).toBe(0);
    saveBackupStatus(status([], 'ok'));
    expect(count(await chat.ask('All saved?'), line)).toBe(0);
    saveBackupStatus(status(['notes-example', 'work-example']));
    expect(count(await chat.ask('Broken again?'), line)).toBe(1);
  }));

  test('a question asked again after an error keeps its line', inHome(async () => {
    saveBackupStatus(status([]));
    const chat = new Chat('retry');
    expect(count(await chat.send('One?'))).toBe(1);
    expect(count(await chat.ask('One?'))).toBe(1);
    expect(count(await chat.ask('Two?'))).toBe(1);
  }));
});
