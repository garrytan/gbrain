#!/usr/bin/env bun
/**
 * Turns Postgres crash protection off (or back on) on a throwaway CI database server.
 * GitHub's service containers take no server arguments, and all three settings are
 * reloadable, so they are set with ALTER SYSTEM and read back from a new connection.
 *
 *   bun scripts/ci-postgres-durability.ts      # in a CI job: turn it off, print the settings
 *
 * A test file that measures how fast writes are keeps the real settings:
 * test/helpers/real-durability.ts.
 */
import postgres from '#postgres';

export const DURABILITY_SETTINGS = ['fsync', 'synchronous_commit', 'full_page_writes'] as const;
export type Durability = 'on' | 'off';

async function read(url: string): Promise<Record<string, { setting: string; sourcefile: string | null }>> {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const rows = await sql`SELECT name, setting, sourcefile FROM pg_settings WHERE name IN ${sql([...DURABILITY_SETTINGS])}`;
    return Object.fromEntries(rows.map(row => [row.name, { setting: row.setting, sourcefile: row.sourcefile }]));
  } finally { await sql.end(); }
}

/** True when an earlier setDurability(url, 'off') is what switched the server's crash protection off. */
export async function durabilityTurnedOff(url: string): Promise<boolean> {
  const { fsync } = await read(url);
  return fsync!.setting === 'off' && !!fsync!.sourcefile?.endsWith('postgresql.auto.conf');
}

export async function setDurability(url: string, value: Durability): Promise<string> {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    for (const name of DURABILITY_SETTINGS) await sql.unsafe(value === 'off' ? `ALTER SYSTEM SET ${name} = off` : `ALTER SYSTEM RESET ${name}`);
    await sql`SELECT pg_reload_conf()`;
  } finally { await sql.end(); }
  const until = Date.now() + 15_000;
  for (;;) {
    const settings = await read(url);
    const report = DURABILITY_SETTINGS.map(name => `${name}=${settings[name]!.setting}`).join(' ');
    if (DURABILITY_SETTINGS.every(name => settings[name]!.setting === value)) return report;
    if (Date.now() > until) throw new Error(`Postgres did not take the settings over: wanted ${value}, got ${report}`);
    await Bun.sleep(50);
  }
}

if (import.meta.main) {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    console.error('ci-postgres-durability: refusing outside GitHub Actions; a server without crash protection loses its data when the machine stops.');
    process.exit(2);
  }
  console.log(`throwaway Postgres: ${await setDurability('postgresql://postgres:postgres@localhost:5432/gbrain_test', 'off')}`);
}
