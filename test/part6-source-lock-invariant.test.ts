/**
 * PostgreSQL locks every source row, so its SHARE/UPDATE modes and transaction retention are observable from a second
 * connection.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';

const SOURCE_IDS = ['a-lock-target', 'z-lock-target', 'archived-lock-target'] as const;
type LockMode = 'share' | 'update';
type Ending = 'commit' | 'rollback';
type ActivePeriod = { startedAt: number; endedAt: number; durationMs: number };
type HeldSourceLocks = { holder: Promise<unknown>; release: () => void; active: ActivePeriod };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

/** A holder must enter its active section, or fail promptly instead of leaving a test awaiting its signal forever. */
async function awaitEntered(entered: Promise<void>, holder: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('source-lock holder did not enter within 5s')), 5_000); });
  try {
    await Promise.race([
      entered,
      timeout,
      holder.then(
        () => { throw new Error('source-lock holder ended before entering'); },
        (error: unknown) => { throw error; },
      ),
    ]);
  } finally { clearTimeout(timer); }
}

function assertActivePeriod(active: ActivePeriod): void {
  expect(active.startedAt).toBeGreaterThan(0);
  expect(active.endedAt).toBeGreaterThanOrEqual(active.startedAt);
  expect(active.durationMs).toBe(active.endedAt - active.startedAt);
}

async function seedPostgresSources(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(
    "INSERT INTO sources (id, name) VALUES ('a-lock-target', 'before'), ('z-lock-target', 'z-before'), ('archived-lock-target', 'archived-before')",
  );
  await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'archived-lock-target'");
}

async function holdPostgresSourceLocks(
  engine: BrainEngine, mode: LockMode, ending: Ending, expectedName: string,
): Promise<HeldSourceLocks> {
  const entered = deferred();
  const held = deferred();
  const active: ActivePeriod = { startedAt: 0, endedAt: 0, durationMs: 0 };
  const holder = engine.transaction(async (tx) => {
    await tx.lockAllSourceRows(mode);
    active.startedAt = Date.now();
    entered.resolve();
    try {
      await held.promise;
      expect((await tx.getSource('a-lock-target'))?.name).toBe(expectedName);
      if (ending === 'rollback') throw new Error('source-lock rollback sentinel');
    } finally {
      active.endedAt = Date.now();
      active.durationMs = active.endedAt - active.startedAt;
    }
  });
  holder.catch(() => undefined);
  await awaitEntered(entered.promise, holder);
  return { holder, release: held.resolve, active };
}

describe.skipIf(!process.env.DATABASE_URL)('PostgreSQL source-row locks', () => {
  for (const mode of ['share', 'update'] as const) {
    test(`${mode} locks discriminate modes, retain archived rows, and release on commit and rollback`, async () => {
      const { isolatedPersistencePostgres } = await import('./helpers/persistence-postgres.ts');
      const postgres = (await import('#postgres')).default;
      const brain = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      const other = postgres(brain.databaseUrl, { max: 1, prepare: false });
      let committed: HeldSourceLocks | undefined;
      let rolledBack: HeldSourceLocks | undefined;
      const attempt = async (statement: string): Promise<'ok' | string> => {
        try {
          await other.begin(async (sql) => {
            await sql.unsafe("SET LOCAL lock_timeout = '300ms'");
            await sql.unsafe(statement);
          });
          return 'ok';
        } catch (error) {
          return (error as { code?: string }).code ?? String(error);
        }
      };
      try {
        await seedPostgresSources(brain.engine);
        committed = await holdPostgresSourceLocks(brain.engine, mode, 'commit', 'before');
        expect(await attempt("SELECT id FROM sources WHERE id = 'a-lock-target' FOR SHARE"))
          .toBe(mode === 'share' ? 'ok' : '55P03');
        for (const id of SOURCE_IDS) {
          expect(await attempt(`SELECT id FROM sources WHERE id = '${id}' FOR UPDATE`)).toBe('55P03');
        }
        // This is a real conflicting source mutation, distinct from the mode-discriminating locking reads above.
        expect(await attempt("UPDATE sources SET name = 'blocked-write' WHERE id = 'a-lock-target'")).toBe('55P03');
        committed.release();
        await committed.holder;
        assertActivePeriod(committed.active);
        expect(await attempt("SELECT id FROM sources WHERE id = 'a-lock-target' FOR UPDATE")).toBe('ok');
        expect(await attempt("UPDATE sources SET name = 'after-lock' WHERE id = 'a-lock-target'")).toBe('ok');
        expect((await brain.engine.getSource('a-lock-target'))?.name).toBe('after-lock');

        rolledBack = await holdPostgresSourceLocks(brain.engine, mode, 'rollback', 'after-lock');
        expect(await attempt("SELECT id FROM sources WHERE id = 'a-lock-target' FOR UPDATE")).toBe('55P03');
        rolledBack.release();
        await expect(rolledBack.holder).rejects.toThrow('source-lock rollback sentinel');
        assertActivePeriod(rolledBack.active);
        expect(await attempt("SELECT id FROM sources WHERE id = 'a-lock-target' FOR UPDATE")).toBe('ok');
      } finally {
        committed?.release();
        rolledBack?.release();
        await committed?.holder.catch(() => undefined);
        await rolledBack?.holder.catch(() => undefined);
        await other.end();
        await brain.close();
      }
    }, 30_000);
  }
});
