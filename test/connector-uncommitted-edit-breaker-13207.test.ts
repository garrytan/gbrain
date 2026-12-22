/**
 * Dual-engine regression suite for #13267:
 *  - Meetings already published earlier in the open coverage window (window.done) count
 *    as successes for the outage breaker so 5+ permanently provider-refused meetings out of a
 *    larger window hold after 3 syncs and let newer meetings arrive (managed + unmanaged), while
 *    a real full provider outage still holds nothing and recovers cleanly.
 *
 * Covers both PGLite and PostgreSQL 16 (via testBackends + e2e postgres wrapper).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const BASE = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value: T; stderr: string }> {
  let stderr = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await fn(), stderr };
  } finally {
    process.stderr.write = orig;
  }
}

function registerSuite(backend: TestBackend) {
  describe(`Meetings window-done outage breaker (#13267) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-connector-holds-${backend}-`));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePg = pg.close;
      } else {
        engine = await connectTemplateBrain(join(home, 'database'));
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    test('meetings: 5 of 12 provider-refused meetings across window retries are held instead of wedging the window (#13267, managed + unmanaged)', async () => {
      for (const managed of [false, true]) {
        const runScenario = async (tag: string, refusedCount: number, recoversAtRun = Infinity) => {
          const id = `m-refused-${managed ? 'managed' : 'unmanaged'}-${tag}`;
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          const cfgObj = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false };
          await engine.executeRaw(
            'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)',
            [id, JSON.stringify(cfgObj)],
          );
          await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
          const cfg = parseMeetingsSourceConfig(cfgObj, '');
          const items = [
            ...Array.from({ length: 12 }, (_, i) => ({
              id: `${id}-m${i}`,
              title: `Quarterly Sync ${i}`,
              at: BASE - (30 - i) * HOUR,
            })),
            { id: `${id}-after`, title: 'Follow-up Board Sync', at: BASE + 1.5 * HOUR },
          ];
          let runIdx = 0;
          let lastHeld = 0;
          let stderrAll = '';
          const fetchImpl = async (_url: string, init?: RequestInit) => {
            const { query, variables } = JSON.parse(String(init?.body ?? '{}')) as { query: string; variables: Record<string, unknown> };
            if (query.includes('GbrainUser')) {
              return json({ data: { user: { user_id: `u-${id}`, email: OWNER, name: 'Owner Example' } } });
            }
            if (query.includes('GbrainTranscripts')) {
              const skip = Number(variables.skip ?? 0);
              const visible = skip > 0 ? [] : items.filter((m) => m.at <= BASE + runIdx * HOUR);
              return json({ data: { transcripts: visible.map((m) => ({ id: m.id, title: m.title, date: m.at })) } });
            }
            const idx = items.findIndex((m) => m.id === variables.id);
            const m = items[idx]!;
            if (idx < refusedCount && runIdx < recoversAtRun) {
              return json({ data: null, errors: [{ message: 'Provider refused transcript', code: 'internal_error' }] });
            }
            return json({
              data: {
                transcript: {
                  id: m.id,
                  title: m.title,
                  date: m.at,
                  duration: 30,
                  organizer_email: OWNER,
                  participants: [OWNER],
                  meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
                  summary: { overview: `${m.title} summary notes.`, action_items: [], keywords: [] },
                },
              },
            });
          };

          await withEnv({ GBRAIN_HOME: home }, async () => {
            for (; runIdx <= 10; runIdx++) {
              const at = BASE + runIdx * HOUR;
              const { value, stderr } = await captureStderr(() =>
                runMeetingsSync(engine, id, cfg, options, {
                  now: () => at,
                  provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }),
                }),
              );
              stderrAll += stderr;
              lastHeld = value.connectorHolds?.held ?? 0;
              if (managed) await settleConnectorWrites(engine, id);
            }
          });
          const rows = await engine.executeRaw<{ title: string }>(
            'SELECT title FROM pages WHERE source_id=$1 AND deleted_at IS NULL',
            [id],
          );
          return { held: lastHeld, titles: rows.map((r) => r.title), stderr: stderrAll };
        };

        try {
          const five = await runScenario('five', 5);
          expect(five.held).toBe(5);
          expect(five.titles).toContain('Follow-up Board Sync');
          expect(five.titles).toHaveLength(8);
          expect(five.stderr).toContain('[meetings]');

          const four = await runScenario('four', 4);
          expect(four.held).toBe(4);
          expect(four.titles).toContain('Follow-up Board Sync');
          expect(four.titles).toHaveLength(9);

          const outage = await runScenario('outage', 13, 5);
          expect(outage.held).toBe(0);
          expect(outage.titles).toHaveLength(13);
        } finally {
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        }
      }
    }, 180_000);
  });
}

for (const backend of testBackends()) {
  registerSuite(backend);
}
