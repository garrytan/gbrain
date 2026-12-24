#!/usr/bin/env bun
/**
 * The text that tells an agent to save facts, copied from src/core/saving-facts.ts into the files an agent reads.
 *
 *   bun scripts/build-saving-facts.ts          rewrite the copies
 *   bun scripts/build-saving-facts.ts --check  exit 1 when a copy is stale
 *
 * Each copy sits between `<!-- BEGIN GENERATED saving-facts ... -->` and `<!-- END GENERATED saving-facts -->`.
 * Wired into regen:all and check:regen-all.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SAVING_FACTS_PROMPT } from '../src/core/saving-facts.ts';

const ROOT = join(import.meta.dir, '..');
const COPIES = ['skills/conventions/saving-facts.md', 'templates/bootstrap/AGENTS.md.template', 'templates/bootstrap/template-repo/AGENTS.md'];
const REGION = /(<!-- BEGIN GENERATED saving-facts[^>]*-->\n)[\s\S]*?(<!-- END GENERATED saving-facts -->)/;

const check = process.argv.includes('--check');
const stale: string[] = [];
for (const file of COPIES) {
  const path = join(ROOT, file);
  const text = readFileSync(path, 'utf8');
  if (!REGION.test(text)) throw new Error(`${file}: no <!-- BEGIN GENERATED saving-facts --> region`);
  const next = text.replace(REGION, (_m, begin: string, end: string) => `${begin}${SAVING_FACTS_PROMPT}\n${end}`);
  if (next === text) continue;
  stale.push(file);
  if (!check) writeFileSync(path, next);
}
if (check && stale.length > 0) {
  console.error(`FAIL: the saving-facts text is stale in ${stale.join(', ')}\nWhy: every copy must match SAVING_FACTS_PROMPT in src/core/saving-facts.ts.\nFix: bun scripts/build-saving-facts.ts (or bun run regen:all)`);
  process.exit(1);
}
console.log(check ? 'saving-facts copies are current' : `saving-facts: ${stale.length} file(s) rewritten`);
