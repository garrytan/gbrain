import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #15068: the PreCompact hook (`gbrain hook compact`) must clear the Claude Code pressure state, because the
// user-prompt lane reads only the newest 256 KB of the transcript and so loses sight of a compact boundary once
// enough is written after it, carrying warned: true across the compaction and never warning the new segment.

const CLI = ['bun', 'run', join(import.meta.dir, '..', 'src', 'cli.ts')];
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('#15068: the PreCompact hook re-enables the save-before-compaction notice', () => {
  test('gbrain hook compact drops the session pressure state so the next segment can warn again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-compact-reset-'));
    dirs.push(home);
    const sessionId = 's-15068-hook';
    // GBRAIN_HOME is the parent; the resolved home (where the pressure lane keeps its state) is its .gbrain dir.
    const pressureDir = join(home, '.gbrain', 'hooks', 'pressure');
    mkdirSync(pressureDir, { recursive: true });
    const stateFile = join(pressureDir, `claude-${sessionId}.json`);
    writeFileSync(stateFile, JSON.stringify({ segment: 'seg-1', warned: true, maxSeen: 400_000, lastUsed: 330_000 }));
    expect(existsSync(stateFile)).toBe(true);

    const env: Record<string, string | undefined> = { ...process.env, GBRAIN_HOME: home };
    delete env.DATABASE_URL;
    delete env.GBRAIN_DATABASE_URL;
    const proc = Bun.spawn([...CLI, 'hook', 'compact'], {
      cwd: home, env, stdin: new Blob([JSON.stringify({ session_id: sessionId, cwd: home })]), stdout: 'ignore', stderr: 'ignore',
    });
    await proc.exited;

    // The compaction has begun, so the warned state for this session is gone and the next user prompt warns once.
    expect(existsSync(stateFile)).toBe(false);
  }, 60000);
});
