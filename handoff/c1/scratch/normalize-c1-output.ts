#!/usr/bin/env bun
/** Normalize only documented fresh-brain nondeterminism for C1 comparison. */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '');
if (!root) throw new Error('usage: normalize-c1-output.ts <run-root>');
const raw = join(root, 'raw');
const normalized = join(root, 'normalized');
const sha256 = (text: string) => { const hasher = new Bun.CryptoHasher('sha256'); hasher.update(text); return hasher.digest('hex'); };
const rules = [
  ['uuid/request id/brain id', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>'],
  ['ISO instant', /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<time>'],
  ['temp run path', new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '<run-root>'],
  ['local embedding port', /127\.0\.0\.1:\d{2,5}/g, '127.0.0.1:<port>'],
] as const;
const rows: Array<Record<string, unknown>> = [];
for (const name of readdirSync(raw).sort()) {
  const source = join(raw, name);
  let original = readFileSync(source, 'utf8');
  let output = original;
  const applied: string[] = [];
  for (const [reason, pattern, replacement] of rules) {
    if (pattern.test(output)) { output = output.replace(pattern, replacement); applied.push(reason); }
    pattern.lastIndex = 0;
  }
  writeFileSync(join(normalized, name), output);
  rows.push({ file: name, raw_sha256: sha256(original), normalized_sha256: sha256(output), masked: applied });
}
writeFileSync(join(root, 'comparison-manifest.json'), JSON.stringify({
  policy: 'Raw bytes are authoritative. Normalized equality excludes only fields listed per artifact; time, IDs, paths and local ports never count as byte identity.',
  artifacts: rows,
}, null, 2) + '\n');
