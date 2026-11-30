/**
 * Most shadow tests write an evidence epoch with made-up inputs and then read it back through the checked readers (evidence-epoch.ts
 * `readEpoch`, `readEpochState`), which only trust a manifest whose inputs equal the running build's. These tests are not about that
 * comparison, so for the file that calls this the running build is whatever build the manifest on disk names: the checked read then
 * returns the manifest as the file has it. test/shadow-epoch-running-build.test.ts is the file that pins the comparison itself.
 */
import { afterAll, beforeAll } from 'bun:test';
import { readEpochRaw } from '../../src/shadow/evidence-epoch.ts';
import { setRunningInputsForTests } from '../../src/shadow/epoch-inputs.ts';

export function manifestIsRunningBuild(): void {
  beforeAll(() => setRunningInputsForTests(dir => readEpochRaw(dir)?.inputs ?? null));
  afterAll(() => setRunningInputsForTests(null));
}
