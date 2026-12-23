/** Runs a test under a chosen `secrets.on_write` value, in a scratch GBRAIN_HOME that holds nothing else. */
import { afterAll, beforeAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './with-env.ts';

/** A GBRAIN_HOME whose config sets `secrets.on_write` (undefined: no config file) and whose pattern file holds `patterns`. */
export function onWriteHome(mode: string | undefined, patterns: string[] = []): string {
  const home = mkdtempSync(join(tmpdir(), 'on-write-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  if (mode !== undefined) writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: mode } }));
  if (patterns.length) writeFileSync(join(home, '.gbrain', 'harvest-private-patterns.txt'), patterns.join('\n') + '\n');
  return home;
}

export async function withOnWrite<T>(mode: string | undefined, fn: () => T | Promise<T>, patterns: string[] = []): Promise<T> {
  const home = onWriteHome(mode, patterns);
  try {
    return await withEnv({ GBRAIN_HOME: home }, fn);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Every test of the enclosing describe (or file) runs with `secrets.on_write redact`; tests that set their own GBRAIN_HOME don't. */
export function redactWhileSaving(): void {
  let home: string;
  let prior: string | undefined;
  beforeAll(() => {
    home = onWriteHome('redact');
    prior = process.env.GBRAIN_HOME;
    process.env.GBRAIN_HOME = home;
  });
  afterAll(() => {
    if (prior === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
}
