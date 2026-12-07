// Bounded-list check (round p16.2): a cut fails when its own code calls an engine member that the merged head's
// src/core/persistence/bounded-reads.ts lists in a bounded set (TYPED_PREPARATION_READS, VIEW_BOUND_STORES, any other
// `export const X: ReadonlySet<string> = new Set([...])`) while the cut's copy of that file does not list it in the same set.
// Such a member, called through a preparer's bounded view, is not ended at the preparation deadline on Postgres (p16 5.1c:
// groupPublishStore; p16.1 5.1c: sweepJournalChunk and readJournalCeiling). Static and conservative: any member call
// `.name(` in a src file outside the engine implementations counts, through the bounded view or not. A (name, file) pair
// that master also has (master calls it and master's list lacks it) is master's own state and is not a finding.
// cut.ts --bounded-check runs it; boundedlist.test.ts holds the fail-first cases.

export const BOUNDED_FILE = 'src/core/persistence/bounded-reads.ts';

export type BoundedSets = Map<string, Set<string>>;

/** Every `export const NAME: ReadonlySet<string> = new Set([...])` in a bounded-reads.ts text, comments stripped. */
export function parseBoundedSets(text: string | null): BoundedSets {
  const sets: BoundedSets = new Map();
  if (!text) return sets;
  const re = /export const (\w+): ReadonlySet<string> = new Set\(\[([\s\S]*?)\]\)/g;
  for (const m of text.matchAll(re)) {
    const body = m[2].replace(/\/\/[^\n]*/g, '');
    sets.set(m[1], new Set([...body.matchAll(/'([^']+)'|"([^"]+)"/g)].map(x => x[1] ?? x[2])));
  }
  return sets;
}

/** Files that implement engine members (their calls are the implementation, not a caller's use). */
export function isImplementation(path: string): boolean {
  return path === BOUNDED_FILE || path === 'src/core/engine.ts'
    || /^src\/core\/(postgres-engine|pglite-engine)(\.ts|\/)/.test(path)
    || path.startsWith('src/core/engine-sql/') || path.startsWith('src/core/rust-engine/');
}

export function isCallerFile(path: string): boolean {
  return path.startsWith('src/') && /\.tsx?$/.test(path) && !path.endsWith('.d.ts') && !isImplementation(path);
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A member call of `name`: `.name(`, `.name?.(`, `.name.bind(`/`.call(`/`.apply(`. */
export function callsMember(text: string, name: string): boolean {
  return new RegExp(`\\.${esc(name)}\\s*(?:\\?\\.)?\\(|\\.${esc(name)}\\.(?:bind|call|apply)\\(`).test(text);
}

export type Finding = { set: string; name: string; file: string };

/** Pairs (set, name, file) where `file` calls `name`, the reference lists `name` in `set`, and `sets` does not. */
export function missing(files: Map<string, string | null>, sets: BoundedSets, ref: BoundedSets): Finding[] {
  const out: Finding[] = [];
  const callers = [...files].filter(([p, t]) => t != null && isCallerFile(p)) as [string, string][];
  for (const [set, names] of ref) {
    const have = sets.get(set) ?? new Set<string>();
    for (const name of names) {
      if (have.has(name)) continue;
      for (const [p, t] of callers) if (t.includes(name) && callsMember(t, name)) out.push({ set, name, file: p });
    }
  }
  return out.sort((a, b) => a.set.localeCompare(b.set) || a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
}

/** The check for one cut: its findings minus the pairs master also has. */
export function check(cutFiles: Map<string, string | null>, masterFiles: Map<string, string | null>, refText: string | null): Finding[] {
  const ref = parseBoundedSets(refText);
  const base = new Set(missing(masterFiles, parseBoundedSets(masterFiles.get(BOUNDED_FILE) ?? null), ref).map(f => `${f.set}\t${f.name}\t${f.file}`));
  return missing(cutFiles, parseBoundedSets(cutFiles.get(BOUNDED_FILE) ?? null), ref).filter(f => !base.has(`${f.set}\t${f.name}\t${f.file}`));
}
