import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeSendGuardStatus, sendGuardStatus, SEND_GUARD_OPTIN_FILE } from '../src/core/setup/openclaw-send-guard.ts';

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'guard-status-')); });
afterAll(() => rmSync(home, { recursive: true, force: true }));

const read = () => sendGuardStatus({ home, statePath: join(home, 'missing-state.json'), registered: true, codeVersion: 14, loader: 14, running: 14 });

test('status text separates an unreadable opt-in record from an empty one', () => {
  const file = join(home, SEND_GUARD_OPTIN_FILE);
  writeFileSync(file, JSON.stringify({ v: 1, agents: {} }));
  expect(describeSendGuardStatus(read()).join('\n')).toContain('every agent is off');
  writeFileSync(file, '{');
  const status = read();
  const text = describeSendGuardStatus(status).join('\n');
  expect(status.optin).toBe('unreadable');
  expect(text).toContain('fallback is ask for every agent');
  expect(text).not.toContain('every agent is off');
});
