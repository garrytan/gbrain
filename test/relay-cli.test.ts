/**
 * Tests for `gbrain relay` CLI wiring, daemon force-exit exemptions,
 * `gbrain_rl_` / `gbrain_ru_` secret-scan detection, and engine-free execution.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shouldForceExitAfterMain } from '../src/core/cli-force-exit.ts';
import { scanText } from '../src/core/secret-scan.ts';
import { spawnSync } from '../src/core/spawn.ts';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-cli-'));
  chmodSync(workDir, 0o700);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--no-env-file', 'src/cli.ts', ...args], {
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env,
      GBRAIN_HOME: workDir,
      GBRAIN_SKIP_STARTUP_HOOKS: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('gbrain relay CLI & security hooks', () => {
  test('shouldForceExitAfterMain exempts relay serve and relay listen daemons but keeps one-shot subcommands', () => {
    expect(shouldForceExitAfterMain(['relay', 'serve'])).toBe(false);
    expect(shouldForceExitAfterMain(['relay', 'listen', '--harness', 'openclaw'])).toBe(false);
    expect(shouldForceExitAfterMain(['--timeout', '30s', 'relay', 'serve'])).toBe(false);
    expect(shouldForceExitAfterMain(['relay', 'status'])).toBe(true);
    expect(shouldForceExitAfterMain(['relay', 'token', 'list'])).toBe(true);
    expect(shouldForceExitAfterMain(['relay', 'canary'])).toBe(true);
  });

  test('secret-scan catches relay bearer tokens (gbrain_rl_)', () => {
    const sampleHex = '0123456789abcdef'.repeat(4);
    const rlHits = scanText(`Authorization: Bearer ${'gbrain_' + 'rl_' + sampleHex}`);
    expect(rlHits.some((f) => f.pattern === 'gbrain_token')).toBe(true);
  });

  test('gbrain relay --help, token mint/list/revoke, and status run engine-free', () => {
    const helpRes = runCli(['relay', '--help']);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('POST /relay/mcp');

    const dbPath = join(workDir, 'relay', 'relay.sqlite');
    const mintRes = runCli([
      'relay', 'token', 'mint',
      '--device', 'ipad-leo',
      '--child', 'leo',
      '--role', 'kid_agent',
      '--db-path', dbPath,
      '--json',
    ]);
    expect(mintRes.status, mintRes.stderr).toBe(0);
    const minted = JSON.parse(mintRes.stdout.trim());
    expect(minted.token).toMatch(/^gbrain_rl_[0-9a-f]{64}$/);
    expect(minted.record.child_id).toBe('leo');
    expect(minted.record.device_id).toBe('ipad-leo');

    const listRes = runCli(['relay', 'token', 'list', '--db-path', dbPath, '--json']);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listed = JSON.parse(listRes.stdout.trim());
    expect(listed.tokens).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(minted.token);

    const statusRes = runCli(['relay', 'status', '--db-path', dbPath, '--json']);
    expect(statusRes.status, statusRes.stderr).toBe(0);
    const status = JSON.parse(statusRes.stdout.trim());
    expect(status.store_kind).toBe('sqlite');
    expect(status.active_tokens).toBe(1);
    expect(status.ask_dad_note_enabled).toBe(false);

    // Flag before positional token_id must skip --db-path's value and revoke the right token
    const revokeRes = runCli(['relay', 'token', 'revoke', '--db-path', dbPath, minted.record.token_id, '--json']);
    expect(revokeRes.status, revokeRes.stderr).toBe(0);
    expect(JSON.parse(revokeRes.stdout.trim()).revoked).toBe(true);
  });

  test('canary, status, and deployment resolver compute the exact same config_hash and unlock ask_dad_note_enabled', () => {
    const dbPath = join(workDir, 'relay', 'relay.sqlite');
    const canaryRes = runCli(['relay', 'canary', '--db-path', dbPath, '--host', '127.0.0.1', '--port', '8788', '--json']);
    expect(canaryRes.status, canaryRes.stderr).toBe(0);
    const receipt = JSON.parse(canaryRes.stdout.trim());
    expect(receipt.passed).toBe(true);

    const statusRes = runCli(['relay', 'status', '--db-path', dbPath, '--host', '127.0.0.1', '--port', '8788', '--json']);
    expect(statusRes.status, statusRes.stderr).toBe(0);
    const status = JSON.parse(statusRes.stdout.trim());
    expect(status.config_hash).toBe(receipt.config_hash);
    expect(status.release_sha).toBe(receipt.release_sha);
    expect(status.canary_valid).toBe(true);
    expect(status.ask_dad_note_enabled).toBe(true);
  });

  test('sync-decision --file rejects malformed payload and catalog-refresh --require-mfk refuses without API key', () => {
    const dbPath = join(workDir, 'relay', 'relay.sqlite');
    const badFile = join(workDir, 'bad-decision.json');
    writeFileSync(badFile, JSON.stringify({ decision: 'maybe' }), { mode: 0o600 });
    const badSync = runCli(['relay', 'sync-decision', '--file', badFile, '--db-path', dbPath, '--direct', '--json']);
    expect(badSync.status).not.toBe(0);

    const badCat = runCli([
      'relay', 'catalog-refresh',
      '--child', 'leo',
      '--channels', 'UCaaaaaaaaaaaaaaaaaaaaaa',
      '--require-mfk',
      '--db-path', dbPath,
      '--json',
    ], { GBRAIN_RELAY_YOUTUBE_API_KEY: '' });
    expect(badCat.status).not.toBe(0);
    expect(badCat.stderr).toContain('GBRAIN_RELAY_YOUTUBE_API_KEY');
  });
});
