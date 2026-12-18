/**
 * src/core/google/linked-sources.ts: which sources still hold a disconnected
 * Google account's synced pages, and the notice disconnect prints for them.
 * Pure: a fake engine answers the one sources query. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';

import {
  linkedGoogleSourceIds,
  removeSourceCommand,
  retainedDataLines,
} from '../src/core/google/linked-sources.ts';

function fakeEngine(rows: Array<{ id: string; config: unknown }>) {
  const queries: string[] = [];
  return {
    queries,
    executeRaw: async <T>(sql: string): Promise<T[]> => {
      queries.push(sql);
      return rows as unknown as T[];
    },
  };
}

describe('linkedGoogleSourceIds', () => {
  test('returns only Google sources bound to the account, case-insensitively and sorted', async () => {
    const engine = fakeEngine([
      { id: 'gmail-b', config: { kind: 'google', g_account: 'Alice@Example.com' } },
      { id: 'gmail-a', config: JSON.stringify({ kind: 'google', g_account: 'alice@example.com' }) },
      { id: 'bob-mail', config: { kind: 'google', g_account: 'bob@example.com' } },
      { id: 'notes', config: { kind: 'git', g_account: 'alice@example.com' } },
      { id: 'no-config', config: null },
      { id: 'bad-json', config: '{not json' },
    ]);
    expect(await linkedGoogleSourceIds(engine, ' ALICE@example.com ')).toEqual(['gmail-a', 'gmail-b']);
    expect(engine.queries[0]).toContain('archived IS NOT TRUE');
  });

  test('an empty account matches nothing and runs no query', async () => {
    const engine = fakeEngine([{ id: 'gmail-a', config: { kind: 'google', g_account: '' } }]);
    expect(await linkedGoogleSourceIds(engine, '  ')).toEqual([]);
    expect(engine.queries).toEqual([]);
  });
});

describe('retainedDataLines', () => {
  test('is empty when no source holds the account', () => {
    expect(retainedDataLines('alice@example.com', [])).toEqual([]);
  });

  test('names each source and the command that removes it', () => {
    const lines = retainedDataLines('alice@example.com', ['gmail-a', 'gmail-b']);
    expect(lines[0]).toContain('Sources gmail-a, gmail-b still hold');
    expect(lines[0]).toContain('alice@example.com');
    expect(lines[1]).toContain('does not delete them');
    expect(lines.slice(2)).toEqual([
      '  gbrain sources remove gmail-a --confirm-destructive',
      '  gbrain sources remove gmail-b --confirm-destructive',
    ]);
  });

  test('uses the singular for one source', () => {
    expect(retainedDataLines('alice@example.com', ['gmail-a'])[0]).toStartWith('Source gmail-a still holds');
    expect(removeSourceCommand('gmail-a')).toBe('gbrain sources remove gmail-a --confirm-destructive');
  });
});
