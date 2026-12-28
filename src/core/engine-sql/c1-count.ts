import type { RawQuery } from './executor.ts';

/** Live pages in every source, for backup coverage. */
export async function countBrainLivePages(exec: RawQuery): Promise<number | null> {
  const [row] = await exec.executeRaw<{ n: string | number }>('SELECT COUNT(*)::int AS n FROM pages WHERE deleted_at IS NULL');
  return row ? Number(row.n) : null;
}
