/**
 * Shared fixture of the code-reference savepoint parity files (c1-carry-code-ref-savepoint.test.ts and
 * c1-carry-code-ref-streamed.slow.test.ts): a code page, a note, and the proxy that refuses the code-edge write
 * inside the import's savepoint.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { slugifyCodePath } from '../../src/core/sync.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';

export const GUIDE = 'guides/amberline-sync';
export const CODE = slugifyCodePath('src/core/sync.ts');
export const OTHER = 'notes/amberline';
export const CONTENT = `---\ntype: guide\ntitle: Amberline sync\ntags: [amberline]\n---\n\nThe sync loop starts at src/core/sync.ts:42 and links to [[${OTHER}]].\n`;

export async function fixture(engine: BrainEngine): Promise<void> {
  await engine.putPage(CODE, { type: 'code' as never, title: 'src/core/sync.ts', compiled_truth: 'export function sync() {}', timeline: '' });
  await engine.putPage(OTHER, { type: 'note', title: 'Amberline', compiled_truth: 'Amberline note.', timeline: '' });
}

/** The statement addCodeReferenceLinks sends (engine-sql/links.ts); the injection refuses only that one. */
export const CODE_EDGE_SQL = /INSERT INTO links \(from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field\)/;

/**
 * The engine, with each transaction handle wrapped one level deeper. At savepoint depth (2), the code-edge write makes
 * one typed link write from `from` through the savepoint handle and then refuses, before the write reaches the engine.
 * The code-edge write is the SQL statement on an engine with raw SQL, or the last typed `documented_by` addLink on an
 * engine without it (the `documents` edge is already written there, so the rollback must take it too). `fired` counts
 * the refusals thrown after the savepoint read its own write back.
 */
export function refusingSavepoint(engine: BrainEngine, from: string, fired: { count: number }, depth = 0): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      if (prop === 'transaction') {
        return (fn: (tx: BrainEngine) => unknown, ...rest: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, [(tx: BrainEngine) => fn(refusingSavepoint(tx, from, fired, depth + 1)), ...rest]);
      }
      const refuse = async () => {
        await target.addLink(from, OTHER, 'written inside the savepoint', 'cites', 'manual');
        // The write landed and the savepoint reads it back before the refusal.
        if ((await target.getLinks(from, { temporal: { status: 'all' } })).some(l => l.link_type === 'cites')) fired.count++;
        throw capabilityMissing('raw_sql', 'executeRaw');
      };
      if (prop === 'executeRaw' && depth >= 2) {
        return async (sql: string, ...args: unknown[]) => {
          if (!CODE_EDGE_SQL.test(sql)) return (value as (...a: unknown[]) => unknown).apply(target, [sql, ...args]);
          return refuse();
        };
      }
      if (prop === 'addLink' && depth >= 2) {
        return async (...args: unknown[]) => {
          if (args[3] !== 'documented_by') return (value as (...a: unknown[]) => unknown).apply(target, args);
          return refuse();
        };
      }
      return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
    },
  });
}
