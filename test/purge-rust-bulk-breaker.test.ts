import { describe, test } from 'bun:test';

describe('Rust bulk page purge breaker', () => {
  test.skip('refuses a purge that removes more than half of a source pages (needs master 1480a76101 (re-cut))', () => {});
});
