/**
 * GBRA-150 doctor `sync_landing_gaps`: warns per source for pages a managed sync committed past the freshness target
 * that search cannot fully see, with the first page's fix; ok when there are none; not applicable when managed
 * persistence is off. It is a cheap incident check (runs before the full scans). Red on master: the check does not exist.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { syncLandingGapsEntry } from '../src/commands/doctor/checks/landing-gaps.ts';
import { startDoctorDeadline } from '../src/commands/doctor/budget.ts';
import { CHEAP_INCIDENT_CHECKS, runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { StatementDeadlineError } from '../src/core/statement-deadline.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-doctor-landing-'));
let engine: PGLiteEngine;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const note = (title: string) => `---\ntitle: ${title}\n---\nA synthetic observation about ${title}.\n`;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

const run = async (sourceIds: string[]) => (await syncLandingGapsEntry.run({ engine, sourceIds } as unknown as DoctorContext) as Check[])[0]!;

test('warns with the per-page reason and fix once a synced page outlives the target unembedded; ok under the target; a cheap incident check', () => withEnv({ GBRAIN_HOME: home }, async () => {
  expect(CHEAP_INCIDENT_CHECKS.has('sync_landing_gaps')).toBe(true);
  await engine.setConfig('embedding_disabled', 'false');
  const id = `dlg-${randomUUID().replace(/-/g, '').slice(0, 20)}`, repo = join(home, id);
  mkdirSync(join(repo, 'notes'), { recursive: true }); git(repo, 'init', '-q');
  writeFileSync(join(repo, 'notes/a.md'), note('A'));
  git(repo, 'add', '-A'); git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'a');
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, repo]);
  await claimWorktree(engine, id, repo);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });
  writeFileSync(join(repo, 'notes/b.md'), note('B'));
  git(repo, 'add', '-A'); git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'b');
  await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });

  await engine.setConfig('sync.freshness_target_seconds', '3600');
  expect(await run([id])).toMatchObject({ name: 'sync_landing_gaps', status: 'ok' });
  await engine.setConfig('sync.freshness_target_seconds', '0.001');
  const warn = await run([id]);
  expect(warn).toMatchObject({ name: 'sync_landing_gaps', status: 'warn', fix: { argv: ['gbrain', 'embed', '--stale', '--catch-up', '--source', id, '--yes'], consent: ['paid'] } });
  expect(warn.message).toContain(`${id}: `);
  expect(warn.message).toContain('notes/b [pending_embedding]');
  await engine.setConfig('sync.freshness_target_seconds', '');
}), 120_000);

test('not applicable when managed persistence is off', () => withEnv({ GBRAIN_HOME: home }, async () => {
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try { expect(await run([])).toMatchObject({ name: 'sync_landing_gaps', status: 'ok', severity: 'info', readiness_state: 'not_applicable' }); }
  finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
}), 60_000);

test('doctor retains the passing connection verdict and reports sync_landing_gaps unknown when the embedding read is refused', () => withEnv({ GBRAIN_HOME: home }, async () => {
  await engine.setConfig('embedding_disabled', 'false');
  const id = `dlg-${randomUUID().replace(/-/g, '').slice(0, 20)}`, repo = join(home, id);
  mkdirSync(join(repo, 'notes'), { recursive: true }); git(repo, 'init', '-q');
  writeFileSync(join(repo, 'notes/a.md'), note('A'));
  git(repo, 'add', '-A'); git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'a');
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, repo]);
  await claimWorktree(engine, id, repo);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });

  const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];
  const runOnly = () => runDoctorRegistry({
    engine,
    args: ['--json', '--only', 'connection,sync_landing_gaps'],
    jsonOutput: true,
    fastMode: false,
    doFix: false,
    dryRun: false,
    scope: 'brain',
    sourceIds: [id],
    orphanRatioSourceId: undefined,
    progress: noProgress,
    skillsDirResolution: { dir: null, source: 'none' },
    skillsDir: null,
    autoFixReport: null,
    schemaVersion: 0,
    connectionFailed: false,
    only: new Set(['connection', 'sync_landing_gaps']),
    tier: 'standard',
    deadline: startDoctorDeadline(['--json', '--only', 'connection,sync_landing_gaps']),
  });

  await engine.setConfig('sync.freshness_target_seconds', '0.001');
  const realList = engine.listEmbeddingStateRows.bind(engine);
  const realExec = engine.executeRaw.bind(engine);
  try {
    engine.listEmbeddingStateRows = async () => { throw new Error('permission denied for table embedding_budget'); };
    const refused = await runOnly();
    expect(refused.find((c) => c.name === 'connection')).toMatchObject({ name: 'connection', status: 'ok' });
    const unknown = refused.find((c) => c.name === 'sync_landing_gaps');
    expect(unknown).toMatchObject({ name: 'sync_landing_gaps', status: 'ok', severity: 'info', readiness_state: 'unknown' });
    expect(unknown?.message).toContain('permission denied for table embedding_budget');

    engine.listEmbeddingStateRows = async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); };
    const timedOut = await runOnly();
    expect(timedOut.find((c) => c.name === 'connection')).toMatchObject({ name: 'connection', status: 'ok' });
    expect(timedOut.find((c) => c.name === 'sync_landing_gaps')).toMatchObject({ name: 'sync_landing_gaps', status: 'ok', severity: 'info', readiness_state: 'unknown' });

    engine.listEmbeddingStateRows = realList;
    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM sources s WHERE s.archived')) return Promise.reject(new Error('permission denied for table persistence_source_bindings'));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    const sourcesDenied = await runOnly();
    expect(sourcesDenied.find((c) => c.name === 'connection')).toMatchObject({ name: 'connection', status: 'ok' });
    const deniedCheck = sourcesDenied.find((c) => c.name === 'sync_landing_gaps');
    expect(deniedCheck).toMatchObject({ name: 'sync_landing_gaps', status: 'warn', details: { health: 'unknown' }, fix: { argv: ['gbrain', 'db-repair'] } });
    expect(deniedCheck?.message).toContain('permission denied for table persistence_source_bindings');

    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM sources s WHERE s.archived')) return Promise.reject(new Error('connect failed password=secret-example host=10.20.30.40'));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    const redactedSources = await runOnly();
    const redactedCheck = redactedSources.find((c) => c.name === 'sync_landing_gaps');
    expect(redactedCheck?.message).not.toContain('secret-example');
    expect(redactedCheck?.message).not.toContain('10.20.30.40');

    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM sources s WHERE s.archived')) return Promise.reject(Object.assign(new Error('raw sql unsupported'), { code: 'engine_capability_missing' }));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    await expect(runOnly()).rejects.toMatchObject({ code: 'engine_capability_missing' });

    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM sources s WHERE s.archived')) return Promise.reject(new StatementDeadlineError(1));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    const budgetExpired = await runOnly();
    expect(budgetExpired.find((c) => c.name === 'sync_landing_gaps')).toMatchObject({ status: 'warn', details: { health: 'unknown', reason: 'budget' } });

    const ac = new AbortController();
    ac.abort(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM sources s WHERE s.archived')) return Promise.reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    await expect(withRequestSignal(ac.signal, () => runOnly())).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    engine.listEmbeddingStateRows = realList;
    engine.executeRaw = realExec;
  }

  const restored = await runOnly();
  expect(restored.find((c) => c.name === 'connection')).toMatchObject({ name: 'connection', status: 'ok' });
  expect(restored.find((c) => c.name === 'sync_landing_gaps')).toMatchObject({ name: 'sync_landing_gaps', status: 'warn' });
  await engine.setConfig('sync.freshness_target_seconds', '');
}), 120_000);
