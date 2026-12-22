/**
 * The engine member lists the read-only guard reads (src/core/engine-write-map.ts) stay exact.
 *
 * Protects: the guard blocks a member no list calls a read, so a new write member is blocked from the start. Each such
 * member is also named here, so a new one is a deliberate entry and a renamed or removed one does not stay behind.
 * Regression it catches: a new engine member nobody classified, and a list entry that names no engine member.
 */
import { describe, expect, test } from 'bun:test';
import { IGNORED_MEMBERS, memberKind, RAW_MEMBERS, READ_ONLY_MEMBERS, SCHEMA_MEMBERS, UNMAPPED_WRITE_MEMBERS, WRITE_MEMBERS } from '../src/core/engine-write-map.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { classifyReadOnlyEngineMember } from '../src/core/read-only-engine.ts';

const membersOf = (proto: object): string[] => {
  const names = new Set<string>();
  for (let p: object | null = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const key of Object.getOwnPropertyNames(p)) {
      if (key !== 'constructor' && typeof Object.getOwnPropertyDescriptor(p, key)!.value === 'function') names.add(key);
    }
  }
  return [...names].sort();
};

describe('engine member lists', () => {
  test('every PGLite engine member is classified, and the unlisted writes are exactly the named ones', () => {
    const unlisted = membersOf(PGLiteEngine.prototype)
      .filter((name) => memberKind(name) === 'unmapped' && !['transaction', 'keyword_read'].includes(classifyReadOnlyEngineMember(name)));
    expect(unlisted).toEqual([...UNMAPPED_WRITE_MEMBERS].sort());
  });

  test('every listed member is a real member of PGLite or Postgres', () => {
    const real = new Set([...membersOf(PGLiteEngine.prototype), ...membersOf(PostgresEngine.prototype)]);
    const listed = [...WRITE_MEMBERS, ...IGNORED_MEMBERS, ...RAW_MEMBERS, ...SCHEMA_MEMBERS, ...READ_ONLY_MEMBERS, ...UNMAPPED_WRITE_MEMBERS];
    expect(listed.filter((name) => !real.has(name))).toEqual([]);
  });

  test('a write is in one list only', () => {
    expect([...WRITE_MEMBERS].filter((name) => IGNORED_MEMBERS.has(name) || UNMAPPED_WRITE_MEMBERS.has(name) || READ_ONLY_MEMBERS.has(name))).toEqual([]);
  });
});
