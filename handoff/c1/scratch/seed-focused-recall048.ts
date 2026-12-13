#!/usr/bin/env bun
/** Scratch-only typed fixture seed. Does not call remember or SQL. */
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [repoArg, databasePathArg, addonPathArg, outArg] = process.argv.slice(2);
if (!repoArg || !databasePathArg || !addonPathArg || !outArg) throw new Error('usage: seed-focused-recall048.ts <repo> <database-path> <addon> <out>');
const repo = resolve(repoArg), databasePath = resolve(databasePathArg), addonPath = resolve(addonPathArg), out = resolve(outArg);
if (!existsSync(addonPath)) throw new Error('addon missing');
const { loadRustAddon } = await import(`${repo}/src/core/rust-engine/addon-loader.ts`);
const { openRustEngine } = await import(`${repo}/src/core/rust-engine.ts`);
const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
const engine = openRustEngine({ addon, databasePath });
try {
  await engine.connect({ engine: 'pglite', database_path: databasePath } as never);
  const result = await engine.insertFacts([
    { fact: 'Alice Example prefers green tea.', entity_slug: 'people/alice-example', visibility: 'world', source: 'fixture:typed-insertFacts', row_num: 4801, source_markdown_slug: 'fixtures/c1-focused-recall' },
    { fact: 'Alice Example keeps a private tea note.', entity_slug: 'people/alice-example', visibility: 'private', source: 'fixture:typed-insertFacts', row_num: 4802, source_markdown_slug: 'fixtures/c1-focused-recall' },
  ], { source_id: 'default' });
  writeFileSync(out, JSON.stringify({ fixture: 'typed insertFacts only', databasePath, inserted: result, expected: { readable_world: 'Alice Example prefers green tea.', hidden_private: 'Alice Example keeps a private tea note.' } }, null, 2) + '\n');
} finally { await engine.disconnect().catch(() => undefined); }
