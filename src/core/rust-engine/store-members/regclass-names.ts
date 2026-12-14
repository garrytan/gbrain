/**
 * How the SQL engines' `to_regclass(text)` reads a relation name, for the store's answer to the purge replay's schema
 * probe (readPurgeReplaySchema). The name is split as Postgres splits a qualified name (SplitIdentifierString and
 * makeRangeVarFromNameList): double-quoted parts with `""` for a quote and no case folding, unquoted parts folded to
 * lower case (ASCII only) and ended by a dot or a space, spaces allowed around the dots and at both ends, every part cut
 * to 63 bytes. Text that does not split is no relation (`to_regclass` returns NULL); four or more parts is an error.
 *
 * What a name resolves to is the public schema of the live brain (the graduation inventory's tables and views, and the
 * indexes and sequences of live-schema-relation-names.ts), through the search path (`pg_catalog`, then `public`). A schema
 * other than `public` does not exist on a brain. A name the store cannot answer exactly is `unmodelled`: a system
 * catalog relation (the set changes with the Postgres version), a three-part name (whether it resolves or errors
 * depends on the database name), a name that holds a vertical tab and reads differently (PGLite's Postgres 17 takes it for a
 * space, Postgres 16 does not), and a relation only one of the two SQL engines has.
 */
import { GRADUATION_INVENTORY } from '../../persistence/graduation-inventory.ts';
import { POSTGRES_ONLY_INDEX_AND_SEQUENCE_NAMES, PGLITE_ONLY_INDEX_AND_SEQUENCE_NAMES, SHARED_INDEX_AND_SEQUENCE_NAMES } from './live-schema-relation-names.ts';

export type RegclassOutcome =
  | { kind: 'found' }
  | { kind: 'absent' }
  | { kind: 'error'; code: string; message: string }
  /** `mayError`: the SQL engines may raise an error for it rather than answer, so no later name decides the call. */
  | { kind: 'unmodelled'; mayError: boolean };

const FOUND: RegclassOutcome = { kind: 'found' };
const ABSENT: RegclassOutcome = { kind: 'absent' };
const UNMODELLED: RegclassOutcome = { kind: 'unmodelled', mayError: false };

/** The schemas whose relations the store does not list (their sets change with the Postgres version). */
const SYSTEM_SCHEMAS: ReadonlySet<string> = new Set(['pg_catalog', 'information_schema', 'pg_toast']);

interface Relations { shared: ReadonlySet<string>; oneEngine: ReadonlySet<string> }
let relations: Relations | null = null;
function liveRelations(): Relations {
  if (relations) return relations;
  const entries = GRADUATION_INVENTORY.entries;
  const both = entries.filter(e => e.engines.pglite && e.engines.postgres).map(e => e.relation);
  const one = entries.filter(e => e.engines.pglite !== e.engines.postgres).map(e => e.relation);
  return relations = {
    shared: new Set([...both, ...SHARED_INDEX_AND_SEQUENCE_NAMES]),
    oneEngine: new Set([...one, ...PGLITE_ONLY_INDEX_AND_SEQUENCE_NAMES, ...POSTGRES_ONLY_INDEX_AND_SEQUENCE_NAMES]),
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** A name of 64 bytes or more is cut to at most 63, at a whole character. */
function clip(name: string): string {
  const bytes = encoder.encode(name);
  if (bytes.length < 64) return name;
  let end = 63;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end));
}

/** The parts of a qualified name as SplitIdentifierString reads them; null when it does not read as a name (or is empty). */
function splitName(raw: string, verticalTabIsSpace: boolean): string[] | null {
  const space = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || (verticalTabIsSpace && c === '\v');
  const parts: string[] = [];
  let at = 0;
  while (space(raw[at])) at++;
  if (at >= raw.length) return null;
  for (;;) {
    let name = '';
    if (raw[at] === '"') {
      let from = at + 1;
      for (;;) {
        const close = raw.indexOf('"', from);
        if (close < 0) return null;
        name += raw.slice(from, close);
        if (raw[close + 1] !== '"') { at = close + 1; break; }
        name += '"';
        from = close + 2;
      }
    } else {
      const start = at;
      while (at < raw.length && raw[at] !== '.' && !space(raw[at])) at++;
      if (at === start) return null;
      name = raw.slice(start, at).replace(/[A-Z]/g, c => c.toLowerCase());
    }
    while (space(raw[at])) at++;
    parts.push(clip(name));
    if (raw[at] !== '.') return at >= raw.length ? parts : null;
    at++;
    while (space(raw[at])) at++;
  }
}

/** What `to_regclass` gives for a name already split into `parts` (null: it did not split). */
function resolveParts(parts: string[] | null): RegclassOutcome {
  if (parts === null) return ABSENT;
  if (parts.length > 3) return { kind: 'error', code: '42601', message: `improper relation name (too many dotted names): ${parts.join('.')}` };
  if (parts.length === 3) return { kind: 'unmodelled', mayError: true };
  const relation = parts[parts.length - 1]!;
  const schema = parts.length === 2 ? parts[0]! : null;
  if (schema !== null && SYSTEM_SCHEMAS.has(schema)) return UNMODELLED;
  if (schema === null && relation.startsWith('pg_')) return UNMODELLED;
  if (schema !== null && schema !== 'public') return ABSENT;
  const { shared, oneEngine } = liveRelations();
  if (shared.has(relation)) return FOUND;
  return oneEngine.has(relation) ? UNMODELLED : ABSENT;
}

/** What `to_regclass(raw)` gives on a brain: the relation (`found`), none (`absent`), the error it raises, or `unmodelled`. */
export function resolveRegclassName(raw: string): RegclassOutcome {
  const outcome = resolveParts(splitName(raw, false));
  if (!raw.includes('\v')) return outcome;
  // Postgres 17 (inside PGLite) reads a vertical tab as a space and Postgres 16 does not: answer only when both readings agree.
  return JSON.stringify(resolveParts(splitName(raw, true))) === JSON.stringify(outcome) ? outcome : UNMODELLED;
}
