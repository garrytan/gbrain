/**
 * #7145 & #12630: pglite_leftovers offers the consent-gated rm -rf cleanup for
 * the legacy copier's old store ONLY when a verified legacy migration receipt
 * proves it moved to Postgres; a bare ungraduated brain.pglite fails closed
 * with operator_judgement and NO rm -rf fix.
 * Synthetic gbrain home under the OS temp dir; nothing is deleted.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { homeDirInWorktreeEntry } from '../src/commands/doctor/checks/local-audits.ts';
import { writeLegacyMigrationReceipt } from '../src/core/pglite-leftovers-check.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-7145-leftovers-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('pglite_leftovers cleanup command', () => {
  test('a legacy-migrated brain.pglite store with a verified receipt gets a preview and consent-gated delete', async () => {
    const home = join(root, 'with-receipt');
    const gbrain = join(home, '.gbrain');
    const store = join(gbrain, 'brain.pglite');
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, 'PG_VERSION'), 'x'.repeat(4096));
    expect(writeLegacyMigrationReceipt(store)).toBe(true);
    writeFileSync(join(gbrain, 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgresql://alice-example@db.acme-example.test:5432/brain' }));
    const checks = (await withEnv({ GBRAIN_HOME: home, GBRAIN_GRADUATION_RUN: undefined, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined },
      () => homeDirInWorktreeEntry.run({} as DoctorContext))) as Check[];
    const check = checks.find(c => c.name === 'pglite_leftovers')!;
    expect(check.status).toBe('warn');
    expect(check.fix).toMatchObject({ argv: ['rm', '-rf', store], consent: ['destructive'], actor: 'agent',
      verify: { argv: ['gbrain', 'doctor', '--only', 'pglite_leftovers', '--json'] } });
    expect(String((check.fix as { user_message?: string }).user_message)).toContain(store);
    expect(check.details).toMatchObject({ preview: ['du', '-sh', store], migration_proven: true, leftovers: [expect.objectContaining({ path: store })] });
    expect(check.message).toContain(`du -sh ${store}`);
    expect(check.message).toContain(`rm -rf ${store}`);
  });

  test('#12630: a bare ungraduated brain.pglite without proof of migration fails closed with operator_judgement and NO rm -rf fix', async () => {
    const home = join(root, 'without-receipt');
    const gbrain = join(home, '.gbrain');
    const store = join(gbrain, 'brain.pglite');
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, 'PG_VERSION'), 'x'.repeat(4096));
    writeFileSync(join(gbrain, 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgresql://alice-example@db.acme-example.test:5432/brain' }));
    const checks = (await withEnv({ GBRAIN_HOME: home, GBRAIN_GRADUATION_RUN: undefined, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined },
      () => homeDirInWorktreeEntry.run({} as DoctorContext))) as Check[];
    const check = checks.find(c => c.name === 'pglite_leftovers')!;
    expect(check.status).toBe('warn');
    expect(check.fix).toBeUndefined();
    expect(check.fix_unavailable_reason).toBe('operator_judgement');
    expect(check.details).toMatchObject({ preview: ['du', '-sh', store], migration_proven: false, leftovers: [expect.objectContaining({ path: store })] });
    expect(check.message).not.toContain('rm -rf');
    expect(check.message).not.toContain('Your live data is in the postgres engine');
    expect(check.message).toContain(`du -sh ${store}`);
  });
});
