import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { FILE, record } from '../rust-next/stage1-integrated/crates/gbrain-pages/tests/record-today.ts';

// The Rust store reads the same page files. If this fails, GBrain now reads one in another way: record that again with
// record-today.ts, and let the Rust reader (crates/gbrain-pages) follow.
test('GBrain reads the recorded pages as recorded', async () => {
  const recorded = JSON.parse(readFileSync(FILE, 'utf8'));
  expect(recorded.length).toBeGreaterThan(25);
  expect(await record(recorded)).toEqual(recorded);
});
