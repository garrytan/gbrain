import { afterEach, describe, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider';
import {
  ClaudeCliLanguageModel,
  claudeCliSpawnRetry,
} from '../src/core/ai/providers/claude-cli-language-model.ts';
import {
  IPC_UNAVAILABLE,
  resolveSocketPath,
  resolveViaIpc,
} from '../src/core/context/resolve-ipc.ts';
import type { PointerBlock } from '../src/core/context/retrieval-reflex.ts';
import { withEnv } from './helpers/with-env.ts';

describe('multi-byte UTF-8 split across stream chunks (#13394)', () => {
  const SAMPLE = 'Reunión con Íñigo en Málaga — 東京 🧠';
  const originalSpawn = claudeCliSpawnRetry.spawn;
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    claudeCliSpawnRetry.spawn = originalSpawn;
    for (const s of servers.splice(0)) {
      try { s.close(); } catch { /* noop */ }
    }
  });

  test('ClaudeCliLanguageModel preserves multi-byte UTF-8 split mid-character across stdout chunks', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'claude-utf8-13394-'));
    const stubBin = join(binDir, 'claude');
    writeFileSync(stubBin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.334 (Claude Code)"; exit 0; fi\nexit 0\n');
    chmodSync(stubBin, 0o755);
    try {
      await withEnv({ GBRAIN_CLAUDE_CLI_BIN: stubBin }, async () => {
        const envelopeJson = JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: SAMPLE,
          stop_reason: 'end_turn',
          session_id: 'utf8-split-session',
          num_turns: 1,
          usage: { input_tokens: 10, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        });
        const rawBytes = Buffer.from(envelopeJson, 'utf8');
        // Split directly inside 2-byte ñ, 3-byte —, and 4-byte 🧠
        const cuts = [
          rawBytes.indexOf(Buffer.from('ñ', 'utf8')) + 1,
          rawBytes.indexOf(Buffer.from('—', 'utf8')) + 2,
          rawBytes.indexOf(Buffer.from('🧠', 'utf8')) + 2,
        ].sort((a, b) => a - b);

        claudeCliSpawnRetry.spawn = (() => {
          const child = new EventEmitter() as EventEmitter & {
            stdout: EventEmitter;
            stderr: EventEmitter;
            stdin: EventEmitter & { write: () => boolean; end: () => void };
            kill: () => boolean;
          };
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = Object.assign(new EventEmitter(), {
            write: () => true,
            end: () => {
              queueMicrotask(() => {
                let offset = 0;
                for (const cut of cuts) {
                  child.stdout.emit('data', rawBytes.subarray(offset, cut));
                  offset = cut;
                }
                child.stdout.emit('data', rawBytes.subarray(offset));
                child.emit('close', 0);
              });
            },
          });
          child.kill = () => true;
          return child as unknown as ChildProcess;
        }) as typeof claudeCliSpawnRetry.spawn;

        const model = new ClaudeCliLanguageModel('sonnet');
        const res = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'echo sample' }] }],
        } as LanguageModelV2CallOptions);
        const text = res.content.map(c => (c.type === 'text' ? c.text : '')).join('');
        expect(text).toBe(SAMPLE);
        expect(text).not.toContain('\uFFFD');
      });
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('ClaudeCliLanguageModel preserves multi-byte UTF-8 split mid-character across stderr chunks', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'claude-utf8-err-13394-'));
    const stubBin = join(binDir, 'claude');
    writeFileSync(stubBin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.334 (Claude Code)"; exit 0; fi\nexit 0\n');
    chmodSync(stubBin, 0o755);
    try {
      await withEnv({ GBRAIN_CLAUDE_CLI_BIN: stubBin }, async () => {
        const errBytes = Buffer.from(`error: ${SAMPLE}`, 'utf8');
        const splitAt = errBytes.indexOf(Buffer.from('ñ', 'utf8')) + 1;
        claudeCliSpawnRetry.spawn = (() => {
          const child = new EventEmitter() as EventEmitter & {
            stdout: EventEmitter;
            stderr: EventEmitter;
            stdin: EventEmitter & { write: () => boolean; end: () => void };
            kill: () => boolean;
          };
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = Object.assign(new EventEmitter(), {
            write: () => true,
            end: () => {
              queueMicrotask(() => {
                child.stderr.emit('data', errBytes.subarray(0, splitAt));
                child.stderr.emit('data', errBytes.subarray(splitAt));
                child.emit('close', 1);
              });
            },
          });
          child.kill = () => true;
          return child as unknown as ChildProcess;
        }) as typeof claudeCliSpawnRetry.spawn;

        const model = new ClaudeCliLanguageModel('sonnet');
        await expect(
          model.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'fail' }] }],
          } as LanguageModelV2CallOptions),
        ).rejects.toThrow(SAMPLE);
      });
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('resolveViaIpc preserves multi-byte UTF-8 split mid-character across socket writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rr-ipc-utf8-13394-'));
    try {
      const sockPath = resolveSocketPath(dir);
      const block: PointerBlock = {
        pointers: [{ display: 'Íñigo', slug: 'people/inigo-example', source_id: 'default', synopsis: SAMPLE, arm: 'alias', confidence: 0.9 }],
        text: SAMPLE,
      };
      const payload = Buffer.from(JSON.stringify({ ok: true, block }) + '\n', 'utf8');
      const splitAt = payload.indexOf(Buffer.from('ñ', 'utf8')) + 1;

      const server = net.createServer((conn) => {
        conn.once('data', () => {
          conn.write(payload.subarray(0, splitAt));
          setTimeout(() => {
            conn.write(payload.subarray(splitAt));
          }, 15);
        });
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      servers.push(server);

      const got = await resolveViaIpc(sockPath, { candidates: [{ display: 'Íñigo', query: 'Íñigo' }] }, { timeoutMs: 2000 });
      expect(got).not.toBe(IPC_UNAVAILABLE);
      expect(got).toEqual(block);
      expect(JSON.stringify(got)).not.toContain('\uFFFD');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
