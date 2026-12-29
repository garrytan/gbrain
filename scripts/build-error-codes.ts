#!/usr/bin/env bun
/**
 * Generate docs/guides/error-codes.md (short user guide) and
 * docs/reference/error-codes-catalog.md (full reference catalog) from the error
 * code registry (src/core/error-registry.ts) — agent contract v1, A2.
 *   bun run build:error-codes          write both docs
 *   bun run build:error-codes --check  exit 1 when either committed doc is stale
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renderErrorCodesCatalogMarkdown, renderErrorCodesMarkdown } from '../src/core/error-docs.ts';
import { shownLine } from './lib/check-shown.ts';

const ROOT = join(import.meta.dir, '..');
const OUTPUTS: Array<{ rel: string; render: () => string }> = [
  { rel: 'docs/guides/error-codes.md', render: renderErrorCodesMarkdown },
  { rel: 'docs/reference/error-codes-catalog.md', render: renderErrorCodesCatalogMarkdown },
];

if (process.argv.includes('--check')) {
  const stale: string[] = [];
  for (const { rel, render } of OUTPUTS) {
    let current = '';
    try { current = readFileSync(join(ROOT, rel), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (current !== render()) stale.push(rel);
  }
  if (stale.length) {
    console.error(`${stale.join(', ')} is stale. Run: bun run build:error-codes`);
    console.error(shownLine('bun run build:error-codes'));
    process.exit(1);
  }
  console.log('error-codes docs: up to date');
} else {
  for (const { rel, render } of OUTPUTS) {
    const abs = join(ROOT, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, render());
    console.log(`wrote ${abs}`);
  }
}
