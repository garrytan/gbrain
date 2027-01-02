/**
 * What gbrain keeps of a collector's source beside a brain of the opt-in rust-next engine: `collectors/<source>.json`, whose account it is and what its
 * owner chose; `<source>.state`, how far it has read and what it set aside; `<source>.items`, a line for each saved page with the hashes of what the
 * collector wrote, which tell it from what somebody else wrote there. No text of a page is in them.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import type { AsideItem, CollectorAccount, CollectorRunResult, CollectorSettings, OlderItems } from '../connectors/saving.ts';
import { opError } from '../ops/contract.ts';

export interface CollectorFile { account: CollectorAccount; settings: CollectorSettings; name?: string }
export interface CollectorState { /** By part, each as JSON text. */ positions: Record<string, string>; aside: AsideItem[]; last_run: CollectorRunResult | null; last_good_at: number | null; older_items?: OlderItems | null; /** The additions that a conflict in Git kept out, by request. */ given_up?: string[] }
/** One text the collector made: the hash of its lines, and of each field of the header. `save`: the write that took it to the page, and `adds` when that was an addition. */
export interface Made { text: string; fields: string[]; save?: string; adds?: true }
/** `deletion`: the write that last deleted its page. */
export interface CollectorItem { item: string; slug: string; part?: string; made: Made[]; deletion?: string }

export const collectorsDir = (dir: string) => join(dir, 'collectors');
const fileOf = (dir: string, source: string, end: 'json' | 'state' | 'items') => join(collectorsDir(dir), `${source}.${end}`);

function read<T>(file: string, source: string): T | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { throw opError('config_error', `${file} can't be read, so nothing new was read for ${source}.`, 'Put it right, or take it back from a backup. Its pages stay as they are.'); }
}
function write(dir: string, file: string, value: unknown): void {
  mkdirSync(collectorsDir(dir), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
}

export const collectorFile = (dir: string, source: string) => read<CollectorFile>(fileOf(dir, source, 'json'), source);
export const writeCollectorFile = (dir: string, source: string, file: CollectorFile) => write(dir, fileOf(dir, source, 'json'), file);
export const collectorState = (dir: string, source: string): CollectorState => read<CollectorState>(fileOf(dir, source, 'state'), source) ?? { positions: {}, aside: [], last_run: null, last_good_at: null };
export const writeCollectorState = (dir: string, source: string, state: CollectorState) => write(dir, fileOf(dir, source, 'state'), state);
/** The sources among `ids` that a collector fills. */
export const collectorSources = <T extends { id: string; archived: boolean }>(dir: string, sources: readonly T[]): T[] => sources.filter(s => !s.archived && existsSync(fileOf(dir, s.id, 'json')));
/** Every source that has settings here, also those the brain doesn't have. */
export const collectorIds = (dir: string): string[] => (existsSync(collectorsDir(dir)) ? readdirSync(collectorsDir(dir)) : []).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();

/** The last line for each item. `isLost`: there was no file. */
export function openCollectorItems(dir: string, source: string) {
  const file = fileOf(dir, source, 'items');
  const isLost = !existsSync(file);
  const lines = isLost ? [] : readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const all = new Map<string, CollectorItem>();
  // A line that a crash cut short is one whose page wasn't saved yet.
  for (const line of lines) try { const item = JSON.parse(line) as CollectorItem; all.set(item.item, item); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  const cut = lines.length > 0 && !readFileSync(file, 'utf8').endsWith('\n');
  const rewrite = () => {
    mkdirSync(collectorsDir(dir), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, [...all.values()].map(item => `${JSON.stringify(item)}\n`).join(''), { mode: 0o600 });
  };
  if (cut || lines.length > 2 * all.size) rewrite();
  return {
    all, isLost,
    set(item: CollectorItem) { all.set(item.item, item); appendFileSync(file, `${JSON.stringify(item)}\n`, { mode: 0o600 }); },
    fill(items: readonly CollectorItem[]) { for (const item of items) all.set(item.item, item); rewrite(); },
  };
}
export type CollectorItems = ReturnType<typeof openCollectorItems>;
/** A source that is made anew begins anew. */
export function beginCollector(dir: string, source: string, file: CollectorFile): void {
  writeCollectorState(dir, source, { positions: {}, aside: [], last_run: null, last_good_at: null });
  atomicWriteFileSync(fileOf(dir, source, 'items'), '', { mode: 0o600 });
  writeCollectorFile(dir, source, file);
}

export const shortHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 20);
/** `parts`: what `renderedParts` gives of the text. */
export const madeOf = ({ text, fields }: { text: string; fields: Map<string, string> }): Made => ({ text: shortHash(text), fields: [...fields.values()].map(shortHash) });
