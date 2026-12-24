#!/usr/bin/env bun
/**
 * The text about GBrain's one privacy mark, copied from src/core/private-mark.ts into the files an agent reads.
 *
 *   bun scripts/build-private-mark.ts          rewrite the copies
 *   bun scripts/build-private-mark.ts --check  exit 1 when a copy is stale
 *
 * Each copy sits between `<!-- BEGIN GENERATED private-mark ... -->` and `<!-- END GENERATED private-mark -->`.
 * Wired into regen:all and check:regen-all.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PRIVATE_MARK_PROMPT } from '../src/core/private-mark.ts';

const ROOT = join(import.meta.dir, '..');
const COPIES = ['AGENTS.md', 'INSTALL_FOR_AGENTS.md', 'templates/bootstrap/AGENTS.md.template', 'skills/conventions/page-privacy.md', 'docs/guides/privacy.md'];
const REGION = /(<!-- BEGIN GENERATED private-mark[^>]*-->\n)[\s\S]*?(<!-- END GENERATED private-mark -->)/;

const check = process.argv.includes('--check');
const stale: string[] = [];
for (const file of COPIES) {
  const path = join(ROOT, file);
  const text = readFileSync(path, 'utf8');
  if (!REGION.test(text)) throw new Error(`${file}: no <!-- BEGIN GENERATED private-mark --> region`);
  const next = text.replace(REGION, (_m, begin: string, end: string) => `${begin}${PRIVATE_MARK_PROMPT}\n${end}`);
  if (next === text) continue;
  stale.push(file);
  if (!check) writeFileSync(path, next);
}
if (check && stale.length > 0) {
  console.error(`FAIL: the private-mark text is stale in ${stale.join(', ')}\nWhy: every copy must match PRIVATE_MARK_PROMPT in src/core/private-mark.ts.\nFix: bun scripts/build-private-mark.ts (or bun run regen:all)`);
  process.exit(1);
}
console.log(check ? 'private-mark copies are current' : `private-mark: ${stale.length} file(s) rewritten`);
