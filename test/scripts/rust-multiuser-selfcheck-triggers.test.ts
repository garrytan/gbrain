/**
 * The multi-user self-check workflow must run on the events a reviewer sees, not only on pushes to its trunk branch: a
 * change to multi-user access or transactions is judged on a pull request, so the lane has to run there (and by hand).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';

const ROOT = join(import.meta.dir, '..', '..');
type On = { push?: { branches?: string[]; paths?: unknown; 'paths-ignore'?: unknown }; pull_request?: { branches?: unknown; paths?: unknown; 'paths-ignore'?: string[] }; workflow_dispatch?: unknown };
const wf = yaml.load(readFileSync(join(ROOT, '.github/workflows/rust-multiuser-selfcheck.yml'), 'utf8')) as { on: On; concurrency: { group: string } };

describe('rust-multiuser-selfcheck.yml triggers', () => {
  test('runs on pull requests, whatever branch they target', () => {
    expect(wf.on.pull_request).toBeDefined();
    expect(wf.on.pull_request?.branches).toBeUndefined();
    expect(wf.on.pull_request?.paths).toBeUndefined();
  });

  test('a pull request skips only documentation-only changes', () => {
    expect(wf.on.pull_request?.['paths-ignore']).toEqual(['**/*.md', 'docs/**']);
  });

  test('can be run by hand on any ref', () => {
    expect('workflow_dispatch' in wf.on).toBe(true);
  });

  test('still runs on every push to the multi-user trunk, unfiltered', () => {
    expect(wf.on.push?.branches).toEqual(['rust-engine/multiuser']);
    expect(wf.on.push?.paths).toBeUndefined();
    expect(wf.on.push?.['paths-ignore']).toBeUndefined();
  });

  test('a run on one ref never cancels the run of another', () => {
    expect(wf.concurrency.group).toContain('github.ref');
  });
});
