/**
 * #10892: Claude Code installed through npm rewrites its binary in place while
 * it updates itself. A spawn in that window fails with ENOENT (the file is
 * gone) or ENOEXEC (the file is half-written) before the child starts, so the
 * adapter retries the call after a short pause instead of failing it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider';
import * as claudeCli from '../src/core/ai/providers/claude-cli-language-model.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = join(tmpdir(), `claude-cli-spawn-retry-10892-${process.pid}`);
const bin = join(dir, 'claude');
const runsPath = join(dir, 'runs');
// Read through the namespace so a discrimination run against the pre-fix module still executes every test.
const claudeCliSpawnRetry = (claudeCli as { claudeCliSpawnRetry?: { delaysMs: number[] } }).claudeCliSpawnRetry ?? { delaysMs: [] };
const defaultDelays = [...claudeCliSpawnRetry.delaysMs];
const envelope = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'ok',
  stop_reason: 'end_turn',
  session_id: 'test-session',
  num_turns: 1,
  usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};

/** A working `claude` that records each real run, answering or exiting with `exitCode`. */
function installClaude(exitCode = 0): void {
  writeFileSync(bin, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "2.1.316 (Claude Code)"; exit 0; fi',
    `echo run >> "${runsPath}"`,
    'cat > /dev/null',
    exitCode === 0 ? `echo '${JSON.stringify(envelope)}'` : `echo boom >&2; exit ${exitCode}`,
  ].join('\n') + '\n');
  chmodSync(bin, 0o755);
}

function generate(abortSignal?: AbortSignal) {
  const prompt = [{ role: 'user', content: [{ type: 'text', text: 'x' }] }];
  return withEnv({ GBRAIN_CLAUDE_CLI_BIN: bin }, () =>
    new claudeCli.ClaudeCliLanguageModel('claude-sonnet-4-6').doGenerate({ prompt, abortSignal } as LanguageModelV2CallOptions));
}

const runs = () => (existsSync(runsPath) ? readFileSync(runsPath, 'utf8').split('\n').filter(Boolean).length : 0);

beforeAll(() => mkdirSync(dir, { recursive: true }));
afterEach(() => {
  claudeCliSpawnRetry.delaysMs = [...defaultDelays];
  rmSync(bin, { force: true });
  rmSync(runsPath, { force: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('claude-cli spawn retry (#10892)', () => {
  test('ENOENT while claude is being reinstalled: retried, the call succeeds', async () => {
    claudeCliSpawnRetry.delaysMs = [400];
    setTimeout(() => installClaude(), 100);
    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(runs()).toBe(1);
  });

  test('ENOEXEC from a half-written binary: retried, the call succeeds', async () => {
    claudeCliSpawnRetry.delaysMs = [400];
    writeFileSync(bin, 'half-written binary\n');
    chmodSync(bin, 0o755);
    setTimeout(() => installClaude(), 100);
    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(runs()).toBe(1);
  });

  test('a binary that never appears fails with the spawn error after the last pause', async () => {
    claudeCliSpawnRetry.delaysMs = [10, 10];
    await expect(generate()).rejects.toThrow(/claude-cli spawn failed/);
  });

  test('an abort during a pause ends the call at once', async () => {
    claudeCliSpawnRetry.delaysMs = [60_000];
    const started = Date.now();
    await expect(generate(AbortSignal.timeout(200))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('a claude that started and then failed is not retried', async () => {
    claudeCliSpawnRetry.delaysMs = [10, 10];
    installClaude(1);
    await expect(generate()).rejects.toThrow(/claude-cli exited 1/);
    expect(runs()).toBe(1);
  });
});
