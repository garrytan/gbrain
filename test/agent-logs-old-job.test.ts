/**
 * `gbrain agent logs <job>` reads the job's submission and heartbeat events from the weekly audit files, but only from
 * this week's and last week's: for a job that ran three weeks ago it printed nothing from the audit, not the
 * submission, not the failed tool call, and said nothing about it. The read now starts at the week the job was
 * created. Hermetic PGLite and a temp audit dir; the events are written by the real writers with the clock set back.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `agent logs <job>` prints the job's audit events whatever the job's age.
 *  - Regression: a read of the current and previous week files only.
 *  - Why existing coverage misses it: the audit tests write and read within the same week.
 *  - Seam: none; logSubagentSubmission / logSubagentHeartbeat write under a clock set three weeks back (setSystemTime).
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { logSubagentHeartbeat, logSubagentSubmission } from '../src/core/minions/handlers/subagent-audit.ts';
import { runAgentLogs } from '../src/commands/agent-logs.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;

describe('agent logs prints the audit events of a job that ran weeks ago', () => {
  let engine: PGLiteEngine;
  const auditDir = mkdtempSync(join(tmpdir(), 'gbrain-agent-logs-audit-'));
  const logs = async (jobId: number, since?: string) => {
    let out = '';
    await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => runAgentLogs(engine, jobId, { write: s => { out += s; }, ...(since ? { since } : {}) }));
    return out;
  };
  const jobRanDaysAgo = async (days: number): Promise<number> => {
    const job = await new MinionQueue(engine).add('sync', {});
    await engine.executeRaw(`UPDATE minion_jobs SET created_at = now() - make_interval(days => $2) WHERE id = $1`, [job.id, days]);
    const at = new Date(Date.now() - days * DAY);
    setSystemTime(at);
    try {
      withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => {
        logSubagentSubmission({ caller: 'cli', remote: false, job_id: job.id, model: 'model-example', tools_count: 2 });
        logSubagentHeartbeat({ job_id: job.id, event: 'tool_failed', turn_idx: 1, tool_name: 'search', ms_elapsed: 12, error: 'search timed out' });
      });
    } finally {
      setSystemTime();
    }
    return job.id;
  };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => {
    setSystemTime();
    if (engine) await engine.disconnect();
    rmSync(auditDir, { recursive: true, force: true });
  }, 60_000);

  test('a job from three weeks ago shows its submission and its failed tool call', async () => {
    const jobId = await jobRanDaysAgo(21);
    expect(readdirSync(auditDir)).toHaveLength(1);
    const out = await logs(jobId);
    expect(out).toContain('[submission] cli model=model-example tools=2');
    expect(out).toContain('[tool_failed] turn=1 tool=search 12ms error="search timed out"');
  });

  test('a recent job and --since read as before', async () => {
    const jobId = await jobRanDaysAgo(2);
    const out = await logs(jobId);
    expect(out).toContain('[submission] cli model=model-example tools=2');
    expect(out).toContain('[tool_failed]');
    // --since after the events filters them out.
    expect(await logs(jobId, '1d')).toBe('');
  });
});
