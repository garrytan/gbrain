/** gbrain transcripts archive adopt-legacy: which days an old archive folder already covers, so run and backfill skip them. */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { ARCHIVE_DAY_RE, effectiveSource, LEGACY_PREFIX } from './archive.ts';

const HARNESSES: readonly string[] = ['claude-code', 'codex', 'openclaw', 'hermes', 'grok', 'gemini-cli', 'chatgpt', 'claude-export'];

export interface LegacyDay { harness: string; day: string; file: string }
export interface AdoptLegacyResult { dir: string; source_id: string; applied: boolean; covered: LegacyDay[]; by_harness: Record<string, number> }

function legacyFiles(dir: string, base = dir, depth = 0, out: string[] = []): string[] {
  if (depth > 6) return out;
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch { return out; }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) legacyFiles(path, base, depth + 1, out);
    else if (st.isFile()) out.push(path);
  }
  return out;
}

function frontmatterField(head: string, field: string): string | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (!m) return null;
  for (const line of m[1]!.split(/\r?\n/)) {
    if (!line.startsWith(field + ':')) continue;
    const value = line.slice(field.length + 1).trim().replace(/^["']/, '');
    const end = value.search(/["']/);
    const out = (end < 0 ? value : value.slice(0, end)).trim();
    return out || null;
  }
  return null;
}

/**
 * Reads an old archive folder's day files (a YYYY-MM-DD in the file name, else a date: in the frontmatter) and lists
 * the days they cover per harness (from a harness: field, a folder or file name naming one, else every harness). With
 * apply it records each day as covered-by-legacy, so run and backfill skip it. Never edits, moves or deletes a file.
 */
export async function adoptLegacyArchive(engine: BrainEngine, opts: { dir: string; apply: boolean; sourceId?: string }): Promise<AdoptLegacyResult> {
  const { sourceId } = await effectiveSource(engine, opts.sourceId);
  if (!existsSync(opts.dir) || !statSync(opts.dir).isDirectory()) {
    const { opError } = await import('../ops/contract.ts');
    throw opError('invalid_params', opts.dir + ' is not a folder, so nothing was adopted.', 'Pass the old archive folder with --dir <folder>.');
  }
  const covered = new Map<string, LegacyDay>();
  for (const path of legacyFiles(opts.dir)) {
    const rel = relative(opts.dir, path).split(sep).join('/');
    let day = /(\d{4}-\d{2}-\d{2})/.exec(rel.split('/').pop()!)?.[1] ?? null;
    let head = '';
    if (/\.(md|markdown|txt)$/i.test(path)) {
      try { head = readFileSync(path, 'utf8').slice(0, 4096); } catch { head = ''; }
    }
    if (!day) day = frontmatterField(head, 'date')?.slice(0, 10) ?? null;
    if (!day || !ARCHIVE_DAY_RE.test(day) || Number.isNaN(Date.parse(day))) continue;
    const named = frontmatterField(head, 'harness');
    const harness = (named && HARNESSES.includes(named) ? named : null)
      ?? HARNESSES.find(h => rel.split('/').slice(0, -1).includes(h))
      ?? HARNESSES.find(h => rel.split('/').pop()!.includes(h))
      ?? '*';
    const key = harness + '.' + day;
    if (!covered.has(key)) covered.set(key, { harness, day, file: rel });
  }
  const list = [...covered.values()].sort((a, b) => a.day.localeCompare(b.day) || a.harness.localeCompare(b.harness));
  if (opts.apply) {
    for (const d of list) await engine.setConfig(LEGACY_PREFIX + sourceId + '.' + d.harness + '.' + d.day, JSON.stringify({ file: d.file, adopted_at: new Date().toISOString() }));
  }
  const by_harness: Record<string, number> = {};
  for (const d of list) by_harness[d.harness] = (by_harness[d.harness] ?? 0) + 1;
  return { dir: opts.dir, source_id: sourceId, applied: opts.apply, covered: list, by_harness };
}
