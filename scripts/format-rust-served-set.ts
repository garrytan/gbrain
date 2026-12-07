/** Canonical formatting for the served-set inventory; membership remains review-owned. */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../test/engine-parity/rust-served-set.tsv', import.meta.url));
const text = readFileSync(path, 'utf8');
const formatted = text.split('\n').map(line => line.replace(/[ \t]+$/, '')).join('\n');
if (process.argv.includes('--check')) {
  if (formatted !== text) throw new Error('Run bun scripts/format-rust-served-set.ts');
} else if (formatted !== text) {
  writeFileSync(path, formatted);
}
