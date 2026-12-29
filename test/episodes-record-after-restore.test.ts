/**
 * The personal execution history keeps recording after a brain is restored or moved. The enrollment and its events are
 * rows of the database, so a backup carries them; the policy file they are read with lives in `<config
 * dir>/episode-inputs` and is not in the archive. On the restored host the enrollment said `enabled` while every event was
 * dropped (`policy_unavailable`) and maintenance found nothing due, for good. A PGLite store has one host, so the file
 * can be rebuilt there; the events recorded before stay readable.
 *
 * One PGLite engine stands for the restored database; a second home directory stands for the new host.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSoloDeclaredAudience } from '../src/core/facts/writeback-audience.ts';
import { queryPersonalEpisodes, recordPersonalEpisodeEvents, stopPersonalDefaultEpisodes, type PersonalEpisodeEventInput } from '../src/core/episodes/personal-default.ts';
import { episodeStatus, localPolicyDir } from '../src/core/episodes/service.ts';
import { episodesDue, syncDueEpisodes } from '../src/core/episodes/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const cfg = { engine: 'pglite' as const };
const local = { remote: false, config: cfg, brainId: 'host' };
const SCOPE = { source_id: 'default', project: 'personal' };

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

/** Runs `run` with a home directory of its own: another host as far as local files go. */
async function onHost<T>(home: string, run: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: home, HOME: home }, run);
}

async function withTwoHosts(run: (first: string, second: string) => Promise<void>): Promise<void> {
  const homes = ['first', 'second'].map(name => mkdtempSync(join(tmpdir(), `gbrain-episodes-${name}-`)));
  try { await run(homes[0]!, homes[1]!); } finally { for (const home of homes) rmSync(home, { recursive: true, force: true }); }
}

const failedCall = (event_id: string, minute: number): PersonalEpisodeEventInput => ({
  event_id, kind: 'tool_result', status: 'failed', provenance: 'observed', run_id: 'r1', seq: minute,
  occurred_at: `2026-06-15T10:0${minute}:00Z`, tool: 'bash', tool_exit_ok: false, error_code: 'tool_failed', cited_event_ids: [],
});

const recordedIds = async () => ((await queryPersonalEpisodes(engine, { view: 'timeline', format: 'full' }, local)).items as Array<{ event_id: string }>).map(item => item.event_id);

async function firstHostRecords(home: string): Promise<void> {
  await onHost(home, async () => {
    expect(await ensureSoloDeclaredAudience(engine, { ...cfg }, { fresh: true, brainId: 'host' })).toBe(true);
    expect(await recordPersonalEpisodeEvents(engine, [failedCall('e1', 1)], { ...local, sync: true })).toMatchObject({ enrolled: true, recorded: 1 });
    expect(await recordedIds()).toEqual(['e1']);
  });
}

describe('personal execution history on a restored brain (PGLite)', () => {
  test('the next event is recorded, and the history from before the restore stays', async () => {
    await withTwoHosts(async (first, second) => {
      await firstHostRecords(first);
      await onHost(second, async () => {
        expect(existsSync(localPolicyDir())).toBe(false);
        expect((await episodeStatus(engine, SCOPE)).mode).toBe('enabled');
        expect(await recordPersonalEpisodeEvents(engine, [failedCall('e2', 2)], { ...local, sync: true })).toMatchObject({ enrolled: true, recorded: 1 });
        expect(await recordedIds()).toEqual(['e1', 'e2']);
      });
    });
  }, 60_000);

  test('maintenance sees the restored enrollment and repairs it before any event arrives', async () => {
    await withTwoHosts(async (first, second) => {
      await firstHostRecords(first);
      await onHost(second, async () => {
        expect(await episodesDue(engine, new Date())).toBe(true);
        await syncDueEpisodes(engine, new Date(), Date.now() + 5_000);
        const { epoch } = await episodeStatus(engine, SCOPE) as { epoch: string };
        const policy = JSON.parse(readFileSync(join(localPolicyDir(), `${epoch}.json`), 'utf8')) as { inputs: Array<{ path: string }> };
        expect(policy.inputs[0]!.path.startsWith(second)).toBe(true);
      });
    });
  }, 60_000);

  test('an enrollment the user stopped stays stopped, and a corrupt policy file is left alone', async () => {
    await withTwoHosts(async (first, second) => {
      await firstHostRecords(first);
      await onHost(first, async () => {
        const { epoch } = await episodeStatus(engine, SCOPE) as { epoch: string };
        const file = join(localPolicyDir(), `${epoch}.json`);
        writeFileSync(file, '{not json');
        expect((await recordPersonalEpisodeEvents(engine, [failedCall('e3', 3)], local)).recorded).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe('{not json');
        await stopPersonalDefaultEpisodes(engine, 'disabled', { remote: false });
      });
      await onHost(second, async () => {
        expect((await recordPersonalEpisodeEvents(engine, [failedCall('e4', 4)], local)).recorded).toBe(0);
        expect((await episodeStatus(engine, SCOPE)).mode).toBe('disabled');
      });
    });
  }, 60_000);
});
