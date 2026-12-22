#!/usr/bin/env bun
/**
 * #13398: writes every text gbrain imported from a source's notes, exactly as the file was before the import, into a new
 * folder. Before the fix an import re-rendered the note in place; the write journal still holds what it read until receipt
 * compaction (persistence.receipt_retention_days, 30 days by default). Reads the brain only and never touches the source.
 *
 *   bun scripts/recover-import-originals.ts <source-id> <new-folder>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { sha256 } from '../src/core/persistence/digest.ts';

export interface RecoveredNote { path: string; written: string; exact: boolean }

export async function recoverImportOriginals(engine: BrainEngine, sourceId: string, out: string): Promise<RecoveredNote[]> {
  const [source] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', [sourceId]);
  if (!source) throw new Error(`No source ${sourceId} in this brain.`);
  const rows = await engine.executeRaw<{ path: string; content: string; hash: string; at: string }>(`SELECT DISTINCT ON (intent->>'sourcePath', intent->>'inputHash')
      intent->>'sourcePath' AS path, intent->>'content' AS content, intent->>'inputHash' AS hash, to_char(created_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS"Z"') AS at
    FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='managed_file_import' AND intent->>'content' IS NOT NULL AND intent->>'sourcePath' ~* '\\.mdx?$'
    ORDER BY intent->>'sourcePath', intent->>'inputHash', created_at`, [sourceId]);
  mkdirSync(out);
  const root = resolve(out), done: RecoveredNote[] = [];
  for (const row of rows) {
    const now = source.local_path ? join(source.local_path, row.path) : '';
    if (now && existsSync(now) && sha256(readFileSync(now)) === row.hash) continue;
    const original = importedText(row.content, row.hash);
    const target = resolve(root, row.path.replace(/(\.mdx?)$/i, `.${row.at}-${row.hash.slice(0, 8)}$1`));
    if (!target.startsWith(root + sep)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, original ?? row.content, { flag: 'wx' });
    done.push({ path: row.path, written: target, exact: original !== null });
  }
  return done;
}

/** The journaled text with what the import had already changed undone (a dropped byte order mark, a header added above the note); null when no form of it has the file's hash. */
function importedText(content: string, hash: string): string | null {
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, '');
  return [content, body, body.replace(/^\n/, '')].flatMap(text => [text, `\uFEFF${text}`]).find(text => sha256(text) === hash) ?? null;
}

if (import.meta.main) {
  const [sourceId, out] = process.argv.slice(2);
  if (!sourceId || !out) { console.error('Usage: bun scripts/recover-import-originals.ts <source-id> <new-folder>'); process.exit(2); }
  const { loadConfig, toEngineConfig } = await import('../src/core/config.ts');
  const { createEngine } = await import('../src/core/engine-factory.ts');
  const config = loadConfig();
  if (!config) { console.error('No brain is configured on this machine.'); process.exit(1); }
  const engineConfig = toEngineConfig(config), engine = await createEngine(engineConfig);
  await engine.connect(engineConfig);
  try {
    const notes = await recoverImportOriginals(engine, sourceId, out);
    for (const note of notes) console.log(`${note.exact ? 'exact   ' : 'as read '} ${note.path} -> ${note.written}`);
    console.log(`${notes.length} earlier text(s) written to ${resolve(out)}. Nothing in the source was changed.`);
  } finally { await engine.disconnect(); }
}
