import { describe, expect, test } from 'bun:test';
import { __testing } from '../src/commands/apply-migrations.ts';

describe('apply-migrations --skip-verify (#10997)', () => {
  test('is refused rather than silently ignored', () => {
    const realExit = process.exit;
    const realErr = console.error;
    const realWrite = process.stderr.write.bind(process.stderr);
    let exitCode: number | undefined;
    let parsed: unknown;
    let threw = false;
    (process as any).exit = (code?: number) => { exitCode = code; throw new Error('exit'); };
    console.error = () => {};
    (process.stderr as any).write = () => true;
    try {
      parsed = __testing.parseArgs(['--skip-verify', '--yes']);
    } catch { threw = true; } finally {
      process.exit = realExit;
      console.error = realErr;
      (process.stderr as any).write = realWrite;
    }
    expect(parsed).toBeUndefined();
    expect(threw).toBe(true);
    expect(exitCode).not.toBe(0);
  });

  test('no-flag parse is unaffected', () => {
    expect(__testing.parseArgs(['--yes']).yes).toBe(true);
  });
});
