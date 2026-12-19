import { describe, expect, test } from 'bun:test';
import { FOLDER_COVERAGE_SQL, FOLDER_RULES_READABLE_BY_SQL, readFolderAccess } from '../src/core/engine-sql/access-control.ts';

describe('readFolderAccess', () => {
  test('sends the rules read and the coverage read together', async () => {
    let inFlight = 0;
    let peak = 0;
    const exec = {
      executeRaw: async (sql: string) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight--;
        if (sql === FOLDER_RULES_READABLE_BY_SQL) return [{ source_id: 's', rule_id: 'r', readable_by: ['member:a'] }];
        if (sql === FOLDER_COVERAGE_SQL) return [{ source_id: 's', prefix: 'p/' }];
        return [];
      },
    };
    const rows = await readFolderAccess(exec as never, ['member:a']);
    expect(rows.rules).toHaveLength(1);
    expect(rows.coverage).toHaveLength(1);
    expect(peak).toBe(2);
  });

  test('reads only the coverage when there are no readers', async () => {
    const seen: string[] = [];
    const exec = { executeRaw: async (sql: string) => { seen.push(sql); return []; } };
    const rows = await readFolderAccess(exec as never, []);
    expect(rows).toEqual({ rules: [], coverage: [] });
    expect(seen).toEqual([FOLDER_COVERAGE_SQL]);
  });

  test('throws the rules error when both reads fail', async () => {
    const exec = {
      executeRaw: async (sql: string) => {
        if (sql === FOLDER_COVERAGE_SQL) throw new Error('coverage failed');
        await new Promise(resolve => setTimeout(resolve, 5));
        throw new Error('rules failed');
      },
    };
    await expect(readFolderAccess(exec as never, ['member:a'])).rejects.toThrow('rules failed');
  });

  test('reports a rules failure without waiting for pending coverage', async () => {
    const exec = {
      executeRaw: async (sql: string) => {
        if (sql === FOLDER_RULES_READABLE_BY_SQL) throw new Error('rules failed');
        await new Promise(resolve => setTimeout(resolve, 400));
        return [];
      },
    };
    const started = Date.now();
    await expect(readFolderAccess(exec as never, ['member:a'])).rejects.toThrow('rules failed');
    expect(Date.now() - started).toBeLessThan(200);
  });
});
