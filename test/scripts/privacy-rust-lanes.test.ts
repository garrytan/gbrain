/**
 * The hidden-citation privacy files that carry a Rust arm outside test/engine-parity run it in the
 * rust-addon-required workflow, with GBRAIN_TEST_RUST_ARM=1 and a proof that the Rust cases ran.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/rust-addon-required.yml', import.meta.url), 'utf8');

test('hidden-citation privacy files run their Rust arm in the addon workflow', () => {
  const want: Array<[string, string]> = [
    ['test/hidden-citation-review-tail.test.ts', '"suite:rust"'],
    ['test/hidden-citation-allowed-writer.test.ts', '"suite:an allowed writer saves what it read (rust)"'],
    ['test/hidden-citation-review-timeline.test.ts', '"test:1:native store filters an aliased source mention before every timeline limit"'],
    ['test/chronicle-last-seen-source-mention.test.ts', 'all:2'],
    ['test/hidden-citation-alias-written.test.ts', '"suite:a citation is judged as written, before its alias resolves (rust)"'],
    ['test/hidden-citation-chronicle-lineage.test.ts', '"suite:the Rust copy refuses each read by name (rust)"'],
    ['test/member-preview-citation-gates.test.ts', '"suite:member preview citation gates (rust)"'],
  ];
  for (const [file, proof] of want) {
    const at = workflow.indexOf(` ${file} "`);
    expect(at, file).toBeGreaterThan(-1);
    const start = workflow.lastIndexOf('lane ', at);
    const entry = workflow.slice(start, workflow.indexOf('\n', at));
    expect(entry, file).toContain(proof);
    expect(entry.trimEnd().endsWith('$r"'), file).toBe(true);
  }
  expect(workflow).toContain('r="env GBRAIN_TEST_RUST_ARM=1 ');
});
