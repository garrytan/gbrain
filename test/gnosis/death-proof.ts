import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { routes, type Reply, type Request } from '../../src/core/gnosis/editor.ts';
import { runSyntheticTick, type SyntheticTick } from '../../src/core/gnosis/tick.ts';
import { dailyBudget } from '../../src/core/gnosis/work.ts';
import { outcome } from '../../src/core/gnosis/status.ts';
import { operatorStatus } from '../../src/core/gnosis/recovery.ts';
import { annotate } from '../../src/core/gnosis/review.ts';
import { attest } from './fixtures.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

type Config = Parameters<BrainEngine['connect']>[0];
type Entry = { ref: string; reply: Reply };
const recipe = { rewrite: false, rate: false };
const file = (name: string) => join(process.env.GBRAIN_HOME!, name);
const entries = (): Entry[] => readFileSync(file('provider'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

async function send({ payload, ...header }: Request) {
  assert.equal(header.stage, 'extract');
  const quote = 'Mark the trail with amber lanterns.';
  const start_byte = Buffer.from(payload.text).indexOf(quote);
  assert(start_byte >= 0);
  const proposal = { key: 'trail', title: 'Trail markers', claim: quote, idea_type: 'strategy',
    evidence: [{ relation: 'primary', quote, start_byte, end_byte: start_byte + Buffer.byteLength(quote) }] };
  const reply = { actual: routes.extract, raw: JSON.stringify({ ...header, payload: { proposals: [proposal] } }) };
  appendFileSync(file('provider'), JSON.stringify({ ref: header.input_ref, reply }) + '\n');
  return reply;
}

async function run(engine: BrainEngine, now: number, options: Partial<SyntheticTick> = {}) {
  let status = '';
  await runSyntheticTick(engine, { recipe, clock: () => now, send, ...options, report: (value, summary) => {
    status = value;
    assert.equal(summary.code, outcome(value).code);
    if (outcome(value).degraded) assert.equal(summary.exit_code, 1);
    if (value === 'send_unknown') assert.equal(summary.reason, 'charge_unknown');
    if (value === 'not_charged') assert.equal(summary.reason, 'not_charged');
  } }, new AbortController().signal);
  return status;
}

function barrier(name: string, index: string) {
  writeFileSync(file(name + index), 'ready');
  const deadline = performance.now() + 10_000;
  while (!existsSync(file(name + '1')) || !existsSync(file(name + '2'))) {
    if (performance.now() >= deadline) throw Error('second worker never arrived');
    Bun.sleepSync(5);
  }
}

if (import.meta.main) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.GNOSIS_TEMP_HOME, process.cwd());
  assert.equal(process.env.HOME, process.cwd());
  const [point, instant] = process.argv.slice(2);
  const config: Config = JSON.parse(readFileSync(file('connection.json'), 'utf8'));
  if (config.database_url) {
    assertSafeE2eDatabaseUrl(config.database_url);
    assert(['127.0.0.1','localhost'].includes(new URL(config.database_url).hostname));
    assert.match(new URL(config.database_url).pathname, /^\/gbrain_test_(spike|persistence_[a-f0-9]{32})$/);
  } else assert.equal(config.database_path, join(process.cwd(), 'ticks.db'));
  const engine = config.database_url ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(config);
  if (point.startsWith('page')) barrier(point.slice(0, -1), point.slice(-1));
  const status = await run(engine, Number(instant), { interrupt(boundary) {
    if (boundary === point) {
      writeFileSync(file('boundary'), boundary);
      process.kill(process.pid, 'SIGKILL');
    }
    if (boundary === 'claimed' && point.startsWith('race')) barrier('race', point.slice(-1));
    return false;
  } });
  await engine.disconnect();
  console.log(status);
}

export async function deathProof(engine: BrainEngine, config: Config,
  grant: (engine: BrainEngine, source: string) => Promise<{ page_id: number }>) {
  const home = process.env.GNOSIS_TEMP_HOME!;
  assert.equal(home, process.cwd());
  writeFileSync(file('connection.json'), JSON.stringify(config), { mode: 0o600 });
  writeFileSync(file('provider'), '', { mode: 0o600 });
  let now = Date.now();
  async function reopen(...points: string[]) {
    writeFileSync(file('boundary'), '');
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    try {
      return await Promise.all(points.map(async point => {
        const child = Bun.spawn([process.execPath, '--no-install', import.meta.path, point, String(now)], {
          cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: {
            PATH: process.env.PATH, HOME: home, GNOSIS_TEMP_HOME: home, GBRAIN_HOME: process.env.GBRAIN_HOME,
            NODE_ENV: 'test', GBRAIN_SCHEMA_PACK: 'gbrain-creator', GBRAIN_TELEMETRY: 'off',
          },
        });
        const [out, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        if (point.startsWith('race') || point.startsWith('page')) assert.equal(code, 0);
        else {
          assert.equal(child.signalCode, 'SIGKILL', `${point}: ${code}, ${out.trim()}`);
          assert.equal(out, '');
          assert.equal(readFileSync(file('boundary'), 'utf8'), point);
        }
        return out.trim();
      }));
    } finally {
      await engine.connect(config);
    }
  }
  const fresh = async (id: number) => {
    const [row] = await engine.executeRaw<{ reserved: number; spent: number }>(`UPDATE gnosis_grants SET
      enabled=true,intent_epoch=intent_epoch+1,budget=spent+reserved+1 WHERE page_id=$1 RETURNING reserved,spent`, [id]);
    return row;
  };
  const balance = async (id: number) => (await engine.executeRaw(
    'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [id]))[0];
  const ids: number[] = [];
  for (const source of ['default', 'repo-free']) {
    await engine.executeRaw('UPDATE gnosis_grants SET enabled=false');
    const id = Number((await grant(engine, source)).page_id);
    const scope = { source, slug: 'talks/trail' };
    const page = await engine.getPage(scope.slug, { sourceId: source });
    assert(page);
    const annotation = attest(page.compiled_truth);
    const { expect } = await annotate(engine, scope, annotation);
    assert((await annotate(engine, scope, annotation, { expect, requestId: crypto.randomUUID() })).applied);
    ids.push(id);
    const snapshot = async () => (await engine.executeRaw<{
      id: string; state: string; payload: unknown; ref: string | null; attempt: string | null;
      receipt: { status: string } | null; response: unknown; reason: string | null;
    }>(`SELECT w.id,w.state,w.reason,w.payload,a.input_ref AS ref,a.state AS attempt,a.response,a.receipt
        FROM gnosis_work w LEFT JOIN gnosis_attempts a ON a.work_id=w.id AND a.stage='extract'
        WHERE w.page_id=$1 ORDER BY w.created_at DESC LIMIT 1`, [id]))[0];
    for (const [point, mode, expected] of [
      ['claimed', 'absent', 'proposed'],
      ['reserving', 'absent', 'proposed'],
      ['reserved', 'absent', 'proposed'],
      ['sending', 'unknown', 'send_unknown'],
      ['dispatched', 'known', 'proposed'],
      ['dispatched', 'late_settlement', 'invalid_response'],
      ['dispatched', 'unknown', 'send_unknown'],
      ['dispatched', 'stale', 'stale_grant'],
      ['settled', 'known', 'proposed'],
      ['settled', 'free', 'invalid_response'],
      ['replied', 'absent', 'proposed'],
      ['sending', 'free', 'not_charged'],
      ['sending', 'foreign', 'send_unknown'],
      ['dispatched', 'wrong_reply', 'send_unknown'],
      ['dispatched', 'wrong_hash', 'send_unknown'],
      ['sending', 'superseded', 'send_unknown'],
      ['dispatched', 'error', 'send_unknown'],
      ['dispatched', 'revoked', 'stale_grant'],
      ['reserved', 'revoked', 'stale_grant'],
    ] as const) {
      const { spent, reserved } = await fresh(id);
      const before = entries().length;
      const prior = await snapshot();
      await reopen(point);
      const killed = await snapshot();
      assert.notEqual(killed.id, prior?.id);
      const sent = point === 'sending' || point === 'dispatched' || point === 'settled';
      const completed = point === 'replied';
      const charged = completed || point === 'settled';
      const attempted = point !== 'claimed' && point !== 'reserving';
      assert.equal(killed.state, sent ? 'sent' : 'leased');
      assert.equal(killed.attempt, completed ? 'completed' : charged ? 'replied' : sent ? 'sent' : attempted ? 'reserved' : null);
      assert.equal(!!killed.ref, attempted);
      assert.equal(!!killed.response, completed);
      assert.equal(killed.receipt?.status, completed ? 'completed' : undefined);
      assert.equal(killed.payload, null);
      assert.deepEqual(await balance(id), { spent: spent + Number(charged), reserved: reserved + Number(attempted && !charged) });
      const delivered = point === 'dispatched' || charged;
      assert.deepEqual(entries().slice(before).map(e => e.ref), delivered ? [killed.ref!] : []);
      assert.equal(await run(engine, now), 'busy');
      now += 31_000;
      const revoke = async () => {
        await engine.executeRaw('UPDATE gnosis_grants SET enabled=false WHERE page_id=$1', [id]);
        await engine.executeRaw('UPDATE gnosis_grants SET enabled=true WHERE page_id=$1', [id]);
      };
      if (mode === 'revoked') {
        await engine.executeRaw('UPDATE gnosis_grants SET enabled=false WHERE page_id=$1', [id]);
        assert.equal(await run(engine, now), 'idle');
        assert.deepEqual(await snapshot(), killed);
        await engine.executeRaw('UPDATE gnosis_grants SET enabled=true WHERE page_id=$1', [id]);
      }
      const lookups: string[] = [];
      let successor: string | undefined;
      let concurrent: Promise<string> | undefined;
      const release = Promise.withResolvers<void>();
      const status = await run(engine, now, { reconcile: async ref => {
        lookups.push(ref);
        if (mode === 'late_settlement') {
          const entered = Promise.withResolvers<void>();
          concurrent = run(engine, now + 31_000, { reconcile: async key => {
            entered.resolve();
            await release.promise;
            return { state: 'not_charged', input_ref: key };
          } });
          await Promise.race([entered.promise, concurrent]);
        }
        if (mode === 'stale') await revoke();
        if (mode === 'error') throw Error('provider unavailable');
        if (mode === 'foreign') return { state: 'not_charged' as const, input_ref: crypto.randomUUID() };
        if (mode === 'wrong_reply') return entries().find(e => e.ref !== ref)!.reply;
        if (mode === 'wrong_hash') {
          const { reply } = entries().find(e => e.ref === ref)!;
          return { ...reply, raw: JSON.stringify({ ...JSON.parse(reply.raw), input_sha256: '0'.repeat(64) }) };
        }
        if (mode === 'superseded') {
          successor = await run(engine, now + 31_000);
          return { state: 'not_charged' as const, input_ref: ref };
        }
        if (mode === 'free') return { state: 'not_charged' as const, input_ref: ref };
        return mode === 'unknown' ? null : entries().find(e => e.ref === ref)?.reply ?? null;
      } });
      release.resolve();
      if (concurrent) successor = await concurrent;
      const proposed = expected === 'proposed';
      const unknown = expected === 'send_unknown';
      const totals = { spent: spent + Number(charged || proposed || mode === 'late_settlement' || (expected === 'stale_grant' && delivered)),
        reserved: reserved + Number(unknown) };
      assert.deepEqual(await balance(id), totals, `${source} ${point}/${mode}: ${status}`);
      const lost = mode === 'superseded' || mode === 'late_settlement';
      assert.equal(status, lost ? 'lease_lost' : expected, `${source} ${point}/${mode}: ${status}`);
      if (lost) assert.equal(successor, expected);
      assert.deepEqual(lookups, sent ? [killed.ref!] : []);
      const final = await snapshot();
      assert.equal(final.id, killed.id);
      assert(final.ref);
      if (attempted) assert.equal(final.ref, killed.ref);
      assert.equal(final.state, proposed ? 'proposed' : 'held');
      assert.equal(final.reason, proposed ? null : expected);
      assert.equal(final.attempt, proposed ? 'completed' : unknown ? 'unknown' : 'failed');
      assert.equal(final.receipt?.status, proposed ? 'completed' : 'failed');
      assert.equal(!!final.payload, proposed);
      assert.equal(!!final.response, proposed);
      if (proposed) assert.deepEqual(final.response, JSON.parse(entries().at(-1)!.reply.raw));
      await reopen();
      assert.equal(await run(engine, now + 31_000), proposed ? 'replay' : expected);
      assert.deepEqual(await snapshot(), final);
      assert.deepEqual(entries().slice(before).map(e => e.ref), delivered || proposed ? [final.ref] : []);
      assert.deepEqual(await balance(id), totals);
      const report = await operatorStatus(engine, scope);
      assert.equal(report.jobs[0].id, killed.id);
      assert.equal(report.jobs[0].code, outcome(proposed ? 'proposed' : expected).code);
      if (unknown) {
        assert.equal(report.jobs[0].recovery?.effects, 'unknown');
        assert(report.readiness.degraded);
      }
      console.log('CHECK', source, point, mode, expected);
    }
    const { reserved, spent } = await fresh(id);
    const before = entries().length;
    const results = engine.kind === 'postgres' ? await reopen(`page-${source}-1`, `page-${source}-2`)
      : await Promise.all([run(engine, now), run(engine, now)]);
    assert.equal(results.filter(status => status === 'proposed').length, 1);
    assert(results.includes('busy') || results.includes('replay'));
    await reopen();
    assert.equal(entries().length, before + 1);
    assert.deepEqual(await balance(id), { reserved, spent: spent + 1 });
    assert.equal(await run(engine, now + 31_000), 'replay');
    console.log('CHECK', source, 'page race', results);
  }
  const baseline = [];
  for (const id of ids) baseline.push(await fresh(id));
  const { used } = await dailyBudget(engine);
  await engine.setConfig('cycle.gnosis.daily_attempts', String(used + 1));
  const before = entries().length;
  const results = engine.kind === 'postgres' ? await reopen('race1', 'race2')
    : await Promise.all([run(engine, now), run(engine, now)]);
  assert.deepEqual(results.sort(), ['daily_limit', 'proposed']);
  await reopen();
  assert.equal((await dailyBudget(engine)).used, used + 1);
  assert.equal(entries().length, before + 1);
  const [totals] = await engine.executeRaw('SELECT sum(spent)::int AS spent,sum(reserved)::int AS reserved FROM gnosis_grants');
  assert.deepEqual(totals, { spent: baseline[0].spent + baseline[1].spent + 1,
    reserved: baseline[0].reserved + baseline[1].reserved });
  assert.equal((await engine.executeRaw('SELECT 1 FROM gnosis_history')).length, 0);
  assert.equal((await engine.executeRaw('SELECT 1 FROM gnosis_generation_heads WHERE generation<>0')).length, 0);
  console.log('CHECK', engine.kind, 'race', results);
}
