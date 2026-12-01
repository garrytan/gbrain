import { afterAll, beforeAll } from 'bun:test';
import { SUSPENDED_EXCEPTION_ENV } from '../../eval/runner/suspended-models.ts';

/**
 * Names DEFAULT_MODEL_EXCEPTIONS entries for one test file, as an approved frozen-protocol run does, so a fake upstream
 * on the real host can answer a suspended model the protocol names. The variable is restored when the file ends.
 */
export function allowSuspendedExceptions(...names: string[]): void {
  const saved = process.env[SUSPENDED_EXCEPTION_ENV];
  beforeAll(() => { process.env[SUSPENDED_EXCEPTION_ENV] = names.join(','); });
  afterAll(() => {
    if (saved === undefined) delete process.env[SUSPENDED_EXCEPTION_ENV];
    else process.env[SUSPENDED_EXCEPTION_ENV] = saved;
  });
}
