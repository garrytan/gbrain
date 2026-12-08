// run inside a G tree: prints {member: {file, cls}} for every STORE_MEMBERS key, by which store-members module exports it
import { readdirSync, readFileSync } from 'node:fs';
import { RUST_ENGINE_MEMBERS } from './src/core/rust-engine/members.ts';
import { CAPABILITY_REQUIRES, HELD_FOR_CALLERS } from './src/core/rust-engine/store-capabilities.ts';
import { STORE_MEMBERS } from './src/core/rust-engine/store-members/index.ts';
const dir = 'src/core/rust-engine/store-members';
const owner: Record<string, string[]> = {};
for (const f of readdirSync(dir).filter(f => f.endsWith('.ts') && f !== 'index.ts')) {
  const mod = await import(`./${dir}/${f}`);
  for (const [k, v] of Object.entries(mod)) if (STORE_MEMBERS[k as keyof typeof STORE_MEMBERS] === v) (owner[k] ??= []).push(`${dir}/${f}`);
}
const texts: Record<string, string> = {};
const defines = (f: string, k: string) => new RegExp(`export (?:const|let|var|async function|function) ${k.replace(/\$/g, '\\$')}\\b`).test(texts[f] ??= readFileSync(f, 'utf8'));
const out: Record<string, { files: string[]; defs: string[]; cls: string | null }> = {};
for (const k of Object.keys(STORE_MEMBERS)) { const files = owner[k] ?? []; out[k] = { files, defs: files.filter(f => defines(f, k)), cls: (RUST_ENGINE_MEMBERS as Record<string, string>)[k] ?? null }; }
const classes: Record<string, string> = { ...(RUST_ENGINE_MEMBERS as Record<string, string>) };
console.log(JSON.stringify({ store: out, classes, requires: CAPABILITY_REQUIRES, held: Object.keys(HELD_FOR_CALLERS) }));
