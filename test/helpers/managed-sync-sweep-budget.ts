/**
 * #10644: one small managed sync on a host that owns many sources, counted.
 *
 * The fixture is a managed brain whose host owns `sources` sources: `source-a` (a Git checkout of `pages` small pages
 * and one segmented page, so the brain has segment storage and the resident segment sweep runs) and `sources - 1` other
 * claimed checkouts. The measured sync imports two changed files of `source-a` and starts its own persistence
 * consumer, as every CLI `gbrain sync` process does; the caller counts until that consumer is disposed (PGLite:
 * `countPgliteStatements`; Postgres: the `GBRAIN_SQL_TRACE` file).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import type { StatementRecord } from './statement-counter.ts';

export const SWEEP_SOURCE = 'source-a';
/**
 * The statements #10644 found running once per owned source in every sync. `begin` counts only the transactions that
 * set a write context (coordinated writes): the consumer heartbeat and claim lease renew on 10 s timers, so a bare BEGIN
 * count depends on how long the measured sync ran, not on how many sources the host owns.
 */
export const NAMED: Record<string, RegExp> = {
  manifest_sweep: /^DELETE FROM page_body_manifest m USING pages p/,
  managed_mode: /^SELECT enabled FROM persistence_brain WHERE singleton=1$/,
  begin: /^begin( read write)?$/i,
  write_context: /^SELECT b\.brain_id,prev\.\*/,
};
const END = /^(commit|rollback)$/i;

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
const note = (i: number, text: string) => `---\ntitle: Note ${i}\n---\n${text} ${i}.\n`;
const section = (tag: string) => `## Section ${tag}\n\n` + `Paragraph about widgets and gadgets ${tag}. `.repeat(400) + '\n\n';

/** Builds the brain and returns the measured sync (two changed files of `source-a`). */
export async function prepareOwnedSources(engine: BrainEngine, home: string, opts: { sources: number; pages: number }): Promise<() => Promise<SyncResult>> {
  const roots: Array<[string, string]> = [];
  for (let i = 0; i < opts.sources; i++) {
    const sourceId = i === 0 ? SWEEP_SOURCE : `source-extra-${i}`;
    const root = join(home, sourceId);
    mkdirSync(join(root, 'notes'), { recursive: true });
    git(root, 'init', '-q');
    const pages = i === 0 ? opts.pages : 1;
    for (let p = 0; p < pages; p++) writeFileSync(join(root, 'notes', `example-${p}.md`), note(p, 'Widget notes'));
    if (i === 0) writeFileSync(join(root, 'notes', 'example-large.md'), `---\ntitle: Large note\n---\n\n${Array.from({ length: 120 }, (_, s) => section(`s${s}`)).join('')}`);
    commit(root, 'notes');
    roots.push([sourceId, root]);
  }
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  for (const [sourceId, root] of roots) {
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
    await claimWorktree(engine, sourceId, root);
  }
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const first = await performManagedSync(engine, { sourceId: SWEEP_SOURCE, noPull: true, noEmbed: true });
  if (first.status !== 'first_sync') throw new Error(`first sync ended ${first.status}`);
  const [segmented] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE body_storage='segmented'");
  if (Number(segmented?.n) !== 1) throw new Error('the large note was not stored segmented');
  await disposePersistenceConsumer(engine);
  const root = roots[0]![1];
  for (let p = 0; p < 2; p++) writeFileSync(join(root, 'notes', `example-${p}.md`), note(p, 'Changed widget notes'));
  commit(root, 'change two notes');
  return () => performManagedSync(engine, { sourceId: SWEEP_SOURCE, noPull: true, noEmbed: true });
}

/** Counts of each `NAMED` statement among the records. */
export function namedCounts(records: StatementRecord[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(Object.keys(NAMED).map(name => [name, 0]));
  const open = new Map<number, boolean>();
  for (const record of records) {
    if (record.kind !== 'execute' && record.kind !== 'simple') continue;
    const text = record.sql.replace(/\s+/g, ' ').trim();
    if (NAMED.begin!.test(text)) { open.set(record.conn, false); continue; }
    if (END.test(text)) { open.delete(record.conn); continue; }
    for (const [name, pattern] of Object.entries(NAMED)) if (name !== 'begin' && pattern.test(text)) counts[name]!++;
    if (NAMED.write_context!.test(text) && open.get(record.conn) === false) { open.set(record.conn, true); counts.begin!++; }
  }
  return counts;
}
