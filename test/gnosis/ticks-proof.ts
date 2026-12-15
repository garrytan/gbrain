import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../../src/commands/sync.ts';
import { runServe, type ServeOptions } from '../../src/commands/serve.ts';
import { dispatchAutopilotTick } from '../../src/commands/autopilot-dispatch.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { maintenancePreflight } from '../../src/core/persistence/prepared-maintenance.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { changeMode, label, processing } from './fixtures.ts';
import { recipePin, routePin, routes, rerate, type Reply, type Request } from '../../src/core/gnosis/editor.ts';
import { pins, profile, shape, validateIdea, type RecordOrigin, type Idea } from '../../src/core/gnosis/records.ts';
import { digest } from '../../src/core/persistence/digest.ts';
import { runSyntheticTick, type SyntheticTick } from '../../src/core/gnosis/tick.ts';
import { outcome } from '../../src/core/gnosis/status.ts';
import { operatorStatus } from '../../src/core/gnosis/recovery.ts';
import vectors from '../../docs/contracts/gnosis/v1/vectors.json';

const home = process.env.HOME!;
assert.equal(process.env.GNOSIS_TEMP_HOME, home);
const postgres = process.argv[2] === 'postgres';
const url = process.env.DATABASE_URL;
if (postgres) {
  assertSafeE2eDatabaseUrl(url!);
  assert(['127.0.0.1','localhost'].includes(new URL(url!).hostname));
  assert.match(new URL(url!).pathname, /^\/gbrain_test_(spike|persistence_[a-f0-9]{32})$/);
}
const config = postgres ? { database_url: url, poolSize: 4 } : { database_path: join(home, 'ticks.db') };
const slug = 'talks/trail';
const reports: string[] = [];
let now = Date.now();
const sent: Request[] = [];
const replies = new Map<string, Reply>();
const gnosis: SyntheticTick = {
  recipe: { rewrite: true, rate: true }, clock: () => now,
  report: (status, summary) => {
    const expected = outcome(status);
    assert.equal(summary.code, expected.code);
    if (expected.degraded) assert.equal(summary.exit_code, 1);
    if (summary.coverage?.blocked) assert.equal(summary.exit_code, 1);
    if (!expected.degraded && !summary.coverage?.blocked) assert.equal(summary.exit_code, 0);
    assert.deepEqual(summary.counts, { [expected.code]: 1 });
    if (['proposed', 'send_unknown', 'complete_zero'].includes(status)) assert(summary.source);
    assert(!JSON.stringify(summary).includes('lanterns'));
    reports.push(status);
  },
  send: async request => {
    sent.push(request);
    const { payload: input, ...header } = request;
    const { input_sha256, ...hashInput } = request;
    assert.equal(digest(hashInput), input_sha256);
    shape('request', request);
    const bytes = Buffer.from(input.text);
    const meeting = input.text.startsWith('☂');
    const evidence = vectors.samples.verified.value.evidence.map(({ quote, relation }, i) => {
      if (meeting) quote = input.text.split('\n')[i + 1].slice(3);
      const start_byte = bytes.indexOf(quote);
      return { relation, quote, start_byte, end_byte: start_byte + Buffer.byteLength(quote) };
    });
    const proposal = { key: 'advice', title: meeting ? 'Equipment' : 'Trail markers',
      idea_type: meeting ? 'framework' : 'strategy', claim: evidence[0].quote, evidence };
    const counter = { ...proposal, key: 'limit', claim: evidence[2].quote,
      evidence: [{ ...evidence[2], relation: 'primary' }, { ...evidence[0], relation: 'contradict' }] };
    const payload = request.stage === 'extract' ? { proposals: process.env.GNOSIS_OWNER && !meeting ? [proposal, counter] : [proposal] } : request.stage === 'rewrite'
      ? input.prior!.key === 'limit' ? { key: counter.key, title: counter.title, claim: 'Use another marker in rain.', evidence: counter.evidence }
        : { key: input.prior!.key, title: proposal.title, claim: meeting ? proposal.claim : 'Mark the route at dusk.', evidence }
      : { ...vectors.samples.rate.value.payload, key: input.prior!.key };
    const upgraded = input.recipe === 'fixture-v2';
    const reply = { actual: upgraded ? rerate : routes[request.stage], raw: JSON.stringify({ ...header,
      payload: upgraded ? { ...payload, components: { mechanism: 27, reuse: 21, example: 16, support_limits: 12, originality: 8 } } : payload }) };
    replies.set(request.input_ref, reply);
    return reply;
  },
};

async function grant(engine: BrainEngine, source: string) {
  await changeMode(engine, source, { action: 'enable', capacity: 100, budget: 100 });
  await changeMode(engine, source, processing(slug, gnosis.recipe));
  if (!process.env.GNOSIS_DEATH) await label(engine, source, slug);
  const [page] = await engine.executeRaw<RecordOrigin & { page_id: number }>(
    `SELECT h.origin_ref,h.source_policy_ref,h.attestation,h.page_id FROM gnosis_generation_heads h
     JOIN pages p ON h.page_id=p.id WHERE p.source_id=$1 AND p.slug=$2`, [source, slug]);
  return page;
}

async function ticks(engine: BrainEngine, root: string) {
  const state = { stopping: false, inflightInlineCycle: null, consecutiveErrors: 0, noChatProviderWarned: false,
    autopilotReconnectFails: 0, noWorkerConsecutiveIdle: 0, lastFullCycleAt: Date.now(), pausedAnnounced: false,
    freshnessHeads: new Map<string, string>() };
  const timers: Array<() => void> = [];
  const stdin = new EventEmitter();
  let shutdown = new AbortController();
  const normal: string[] = [];
  let ordinary: (() => void) | undefined;
  if (!postgres) {
    const options: ServeOptions = {
      stdin: stdin as never, signals: new EventEmitter() as never, exit: () => {}, log: () => {}, startMcpServer: async () => {},
      getParentPid: () => 1, probeWatchdog: () => true, mcpStdio: false, bootTimeoutMs: 0,
      setInterval: fn => { timers.push(fn); return timers.length; }, clearInterval: () => {},
      sweepEnabled: true, factsDrain: false, sweep: async () => {}, upkeep: async () => {}, gnosis,
    };
    await runServe(engine, [], options);
    if (process.env.GNOSIS_OWNER) {
      const { gnosis: _, ...standard } = options;
      await runServe(engine, [], { ...standard, stdin: new EventEmitter() as never, signals: new EventEmitter() as never,
        setInterval: fn => { ordinary = fn; return 2; }, log: line => { if (line.includes('gnosis_maintenance')) normal.push(line); } });
      ordinary!();
    }
    assert.equal(timers.length, 1);
    timers[0]();
    stdin.emit('data', 'foreground');
    timers[0]();
    assert.equal(reports.length, 0);
  }
  const noTransport = async (source: string) => {
    if (postgres) {
      const result = await dispatchAutopilotTick(engine, state, { repoPath: root, baseInterval: 300, jsonMode: true });
      return result.gnosis?.find(item => item.source === source)?.reason;
    }
    normal.length = 0;
    ordinary!();
    const deadline = performance.now() + 2000;
    while (!normal.length && performance.now() < deadline) await Bun.sleep(5);
    return normal.map(line => JSON.parse(line)).find(item => item.source === source)?.reason;
  };
  let foreground = false;
  const cancel = () => {
    if (postgres) shutdown.abort();
    else { foreground = true; stdin.emit('data', 'foreground'); }
  };
  return Object.assign(async () => {
    const count = reports.length;
    if (postgres) {
      shutdown = new AbortController();
      const tick = await dispatchAutopilotTick(engine, state, { repoPath: root, baseInterval: 300, jsonMode: true, gnosis, signal: shutdown.signal });
      assert.equal(tick.cycleOk, true);
    } else {
      timers[0]();
      const deadline = performance.now() + 5000;
      while (reports.length === count && performance.now() < deadline) await Bun.sleep(5);
      // gstack-timing-ok: yields one event-loop turn after report delivery to detect any duplicate tick emission
      await Bun.sleep(5);
      if (foreground) { timers[0](); foreground = false; }
    }
    assert.equal(reports.length, count + 1, 'ordinary tick must return a bounded profile result');
    return reports.at(-1);
  }, { noTransport, cancel });
}

async function challenge(engine: BrainEngine, tick: () => Promise<string | undefined>) {
  const original = gnosis.send;
  const [active] = await engine.executeRaw<{ page_id: number }>('SELECT page_id FROM gnosis_grants WHERE enabled');
  const id = active.page_id;
  const again = async (rewrite = false, rate = false) => {
    gnosis.send = original;
    gnosis.interrupt = undefined;
    gnosis.reconcile = undefined;
    gnosis.recipe = { rewrite, rate };
    await engine.executeRaw(`UPDATE gnosis_grants SET enabled=true, intent_epoch=intent_epoch+1,
      recipe_hash=$1,budget=100 WHERE page_id=$2`, [recipePin(gnosis.recipe), id]);
  };
  const budget = async () => (await engine.executeRaw<{ reserved: number; spent: number }>(
    'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [id]))[0];
  const latest = async () => (await engine.executeRaw<{ id: string; state: string; payload: Idea[] | null; reason: string | null }>(
    'SELECT id,state,payload,reason FROM gnosis_work WHERE page_id=$1 ORDER BY created_at DESC LIMIT 1', [id]))[0];
  for (const phase of ['claimed', 'reserved', 'replied', 'proposed', 'dispatched'] as const) {
    await again();
    const start = sent.length;
    gnosis.interrupt = point => point === phase;
    gnosis.reconcile = async ref => replies.get(ref) ?? null;
    assert.equal(await tick(), 'interrupted');
    const work = await latest();
    if (phase === 'reserved') assert.equal((await budget()).reserved, 1);
    if (phase !== 'proposed') assert.equal(await tick(), 'busy');
    gnosis.interrupt = undefined;
    now += 31_000;
    assert.equal(await tick(), phase === 'proposed' ? 'replay' : 'proposed');
    assert.equal(sent.length, start + 1);
    const resumed = await latest();
    assert.equal(resumed.id, work.id);
    assert.equal(resumed.state, 'proposed');
    assert.equal(resumed.payload?.[0].score.total, null);
    assert.equal(resumed.payload?.[0].stages.rate.status, 'skipped');
    assert.equal((await budget()).reserved, 0);
  }
  await again();
  const start = sent.length;
  gnosis.interrupt = point => point === 'dispatched';
  assert.equal(await tick(), 'interrupted');
  now += 31_000;
  gnosis.interrupt = undefined;
  assert.equal(await tick(), 'send_unknown');
  assert.equal(await tick(), 'send_unknown');
  assert.equal((await latest()).state, 'held');
  assert.equal(sent.length, start + 1);
  assert.equal((await budget()).reserved, 1);
  const unknown = await latest();
  const [attempt] = await engine.executeRaw<{ state: string; receipt: unknown }>(
    'SELECT state,receipt FROM gnosis_attempts WHERE work_id=$1', [unknown.id]);
  assert.equal(attempt.state, 'unknown');
  shape('receipt', attempt.receipt);
  assert.equal(unknown.payload, null);

  await again();
  const beforeBlocked = sent.length;
  const job = await new MinionQueue(engine).add('extract-atoms-drain', { sourceId: 'repo-free', window: 120 },
    { queue: 'default', max_attempts: 1 }, { allowProtectedSubmit: true });
  assert.equal(await tick(), 'grant_missing');
  await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [job.id]);
  if (postgres) {
    await engine.setConfig('autopilot.auto_drain.max_usd_per_day', '0.30');
    assert.equal(await tick(), 'daily_limit');
    await engine.unsetConfig('autopilot.auto_drain.max_usd_per_day');
  }
  assert.equal(sent.length, beforeBlocked);
  await engine.setConfig('cycle.gnosis.daily_attempts', '1');
  const beforeCap = sent.length;
  assert.equal(await tick(), 'daily_limit');
  assert.equal(sent.length, beforeCap);
  await engine.unsetConfig('cycle.gnosis.daily_attempts');
  await again(true, true);
  await engine.executeRaw('UPDATE gnosis_grants SET budget=spent+reserved+1 WHERE page_id=$1', [id]);
  const competing: string[] = [];
  gnosis.send = async (packet, signal) => {
    await runSyntheticTick(engine, { ...gnosis, report: value => competing.push(value) }, signal);
    return original(packet, signal);
  };
  assert.equal(await tick(), 'budget_exhausted');
  assert.deepEqual(competing, ['busy']);
  assert.equal(sent.length, beforeCap + 1);
  assert.equal((await latest()).payload, null);

  const scope = { source: 'repo-free', slug };
  await again(true, true);
  await engine.setConfig('cycle.gnosis.phase_attempts', '1');
  const startPhase = sent.length;
  assert.equal(await tick(), 'phase_limit');
  assert.equal(sent.length, startPhase + 1);
  assert.equal((await latest()).payload, null);
  assert.equal((await operatorStatus(engine, scope)).budget.cap, 'phase');
  await engine.unsetConfig('cycle.gnosis.phase_attempts');
  await again();
  const [account] = await engine.executeRaw<{ incarnation: string; units: number }>(
    `SELECT h.incarnation,g.spent+g.reserved AS units FROM gnosis_generation_heads h
       JOIN gnosis_grants g ON g.page_id=h.page_id WHERE h.page_id=$1`, [id]);
  await engine.executeRaw(`UPDATE gnosis_profiles SET budget=$2 WHERE incarnation=$1`, [account.incarnation, account.units]);
  assert.equal(await tick(), 'source_limit');
  assert.equal(sent.length, startPhase + 1);
  assert.equal((await operatorStatus(engine, scope)).budget.cap, 'source');
  await engine.executeRaw(`UPDATE gnosis_profiles SET budget=100 WHERE incarnation=$1`, [account.incarnation]);

  for (const failure of ['wrong_input', 'invalid_response', 'oversize', 'invalid_json', 'unknown_route']) {
    await again();
    gnosis.send = async (packet, signal) => {
      const reply = await original(packet, signal);
      if (failure === 'oversize') return { ...reply, raw: '['.repeat(262145) };
      if (failure === 'invalid_json') return { ...reply, raw: '{"stage":1,"stage":2}' };
      if (failure === 'unknown_route') return { ...reply, actual: routes.rate };
      const data = JSON.parse(reply.raw);
      if (failure === 'wrong_input') data.input_ref = 'foreign';
      else data.payload.proposals[0].idea_id = 'forged';
      return { ...reply, raw: JSON.stringify(data) };
    };
    assert.equal(await tick(), failure);
    const held = await latest();
    assert.equal(held.state, 'held');
    assert.equal(held.payload, null);
    const [failed] = await engine.executeRaw(`SELECT state,receipt,response FROM gnosis_attempts WHERE work_id=$1`, [held.id]);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.response, null);
    shape('receipt', failed.receipt);
  }
  await again();
  const beforeLate = await budget();
  gnosis.send = async (packet, signal) => {
    const response = await original(packet, signal);
    await engine.executeRaw('UPDATE gnosis_grants SET enabled=false WHERE page_id=$1', [id]);
    await engine.executeRaw('UPDATE gnosis_grants SET enabled=true WHERE page_id=$1', [id]);
    return response;
  };
  assert.equal(await tick(), 'stale_grant');
  assert.equal((await latest()).payload, null);
  assert.deepEqual(await budget(), { reserved: beforeLate.reserved, spent: beforeLate.spent + 1 });
  await again(false, true);
  gnosis.send = async (packet, signal) => {
    const response = await original(packet, signal);
    if (packet.stage !== 'rate') return response;
    const parsed = JSON.parse(response.raw);
    for (const key of Object.keys(parsed.payload.components)) parsed.payload.components[key] = 0;
    return { ...response, raw: JSON.stringify(parsed) };
  };
  assert.equal(await tick(), 'proposed');
  assert.equal((await latest()).payload?.[0].score.total, 0);
  const [count] = await engine.executeRaw(`SELECT count(*)::int AS n FROM gnosis_history`);
  assert.equal(count.n, 0);
  assert.equal((await engine.executeRaw(`SELECT 1 FROM pages WHERE compiled_truth LIKE '%Mark the route at dusk.%'
    UNION ALL SELECT 1 FROM content_chunks WHERE chunk_text LIKE '%Mark the route at dusk.%'
    UNION ALL SELECT 1 FROM minion_jobs WHERE data::text LIKE '%Mark the route at dusk.%'
    UNION ALL SELECT 1 FROM persistence_requests WHERE intent::text LIKE '%Mark the route at dusk.%'`)).length, 0);
  await again();
}

async function fairness(ctx: OperationContext, tick: () => Promise<string | undefined>) {
  const engine = ctx.engine;
  const source = 'repo-free';
  const write = async (key: string, body: string) => {
    const before = await engine.readPageSnapshot(key, { sourceId: source });
    await submitPageMutation({ ...ctx, sourceId: source }, { operation: 'put_page', params: {
      source_id: source, slug: key, content: `---\ntype: note\ntitle: Test entry\n---\n\n${body}`,
      ...(before ? { expected_revision: before.revision } : { create_only: true }), request_id: crypto.randomUUID(),
    } });
    const page = await engine.getPage(key, { sourceId: source });
    assert(page);
    if (key === slug) await label(engine, source, slug);
  };
  const cursor = async () => {
    const [row] = await engine.executeRaw('SELECT cursor_id,high_water FROM gnosis_scans WHERE profile=$1', [profile]);
    return { cursor: Number(row.cursor_id), high: Number(row.high_water) };
  };
  await write('notes/before-a', 'Not eligible.');
  await write('notes/before-b', 'Not eligible.');
  await write(slug, vectors.sources.logistics.body);
  const original = gnosis.send;
  gnosis.send = async packet => {
    sent.push(packet);
    const { payload, ...header } = packet;
    assert.equal(payload.text, vectors.sources.logistics.body.trim());
    return { actual: routes.extract, raw: JSON.stringify({ ...header, payload: { proposals: [] } }) };
  };
  gnosis.window = 1;
  assert.equal(await tick(), 'idle');
  const first = await cursor();
  assert(first.high > first.cursor);
  assert.equal(await tick(), 'complete_zero');
  const second = await cursor();
  assert.equal(first.high, second.high);
  assert(second.cursor > first.cursor);
  const [empty] = await engine.executeRaw(`SELECT count(*)::int AS n FROM gnosis_work
    WHERE state='complete_zero' AND payload='[]'::jsonb`);
  assert.equal(empty.n, 1);
  const [prior] = await engine.executeRaw(`SELECT count(*)::int AS n FROM gnosis_work WHERE state='proposed'`);
  assert(Number(prior.n) > 0);
  gnosis.send = original;
  await write(slug, vectors.sources.meeting.body + 'Clerk: A new opening time.');
  const before = sent.length;
  let wrapped = false;
  let found = false;
  for (let n = 0; n < 8; n++) {
    await write('notes/growth-' + n, 'New untracked header.');
    const result = await tick();
    const position = await cursor();
    if (!wrapped) {
      if (position.high === 0) wrapped = true;
      else assert.equal(position.high, first.high);
    }
    if (result === 'proposed') { found = true; break; }
    assert.equal(result, 'idle');
  }
  assert(wrapped && found);
  assert.equal(sent.length, before + 1);
  assert(sent.at(-1)?.payload.text.endsWith('A new opening time.'));
  const [post] = await engine.executeRaw(`SELECT count(*)::int AS n FROM gnosis_work WHERE state='proposed'`);
  assert.equal(post.n, Number(prior.n) + 1);
  const [published] = await engine.executeRaw(`SELECT (SELECT count(*)::int FROM gnosis_history) AS n,
      (SELECT count(*)::int FROM gnosis_generation_heads WHERE generation<>0) AS heads,
      (SELECT count(*)::int FROM pages WHERE type='atom') AS atoms`);
  assert.deepEqual(published, { n: 0, heads: 0, atoms: 0 });
}

try {
  await managedBrain(async ({ engine, root, ctx }) => {
    const authority = await maintenancePreflight(engine, 'default');
    assert(authority?.binding);
    const tick = await ticks(engine, root);
    assert.equal(await tick(), 'disabled');
    await engine.setConfig('cycle.gnosis.enabled', 'true');
    assert.equal(await tick(), 'idle');
    if (process.env.GNOSIS_DEATH === '1') {
      gnosis.recipe = { rewrite: false, rate: false };
      const { deathProof } = await import('./death-proof.ts');
      await deathProof(engine, config, grant);
      return;
    }
    if (process.env.GNOSIS_OWNER) {
      const [profile] = await engine.executeRaw(`SELECT to_regclass('gnosis_profiles') AS installed`);
      assert(profile.installed, 'source consent is not installed');
      const { ownerProof } = await import('./owner-proof.ts');
      await ownerProof(ctx, tick, gnosis, sent, config);
      return;
    }
    for (const source of ['default', 'repo-free']) {
      await engine.executeRaw('UPDATE gnosis_grants SET enabled=false');
      const origin = await grant(engine, source);
      const id = origin.page_id;
      const before = sent.length;
      await engine.executeRaw(`UPDATE gnosis_grants SET schema_hash='bad' WHERE page_id=$1`, [id]);
      assert.equal(await tick(), 'grant_missing');
      await engine.executeRaw(`UPDATE gnosis_grants SET schema_hash=$1,vectors_hash='bad' WHERE page_id=$2`, [pins.schema, id]);
      assert.equal(await tick(), 'grant_missing');
      await engine.executeRaw(`UPDATE gnosis_grants SET vectors_hash=$1 WHERE page_id=$2`, [pins.vectors, id]);
      await engine.executeRaw(`UPDATE gnosis_generation_heads SET process_allowed=false WHERE page_id=$1`, [id]);
      assert.equal(await tick(), 'refused');
      await engine.executeRaw(`UPDATE gnosis_generation_heads SET process_allowed=true WHERE page_id=$1`, [id]);
      await engine.setConfig('autopilot.auto_drain.enabled', 'false');
      assert.equal(await tick(), 'disabled');
      await engine.setConfig('autopilot.auto_drain.enabled', 'true');
      assert.equal(sent.length, before);
      assert.equal((await engine.executeRaw('SELECT 1 FROM gnosis_work WHERE page_id=$1', [id])).length, 0);
      assert.equal(await tick(), 'proposed');
      assert.deepEqual(sent.slice(before).map(packet => packet.stage), ['extract', 'rewrite', 'rate']);
      assert.equal(sent.at(-1)?.payload.prior?.claim, 'Mark the route at dusk.');
      assert.equal(await tick(), 'replay');
      assert.equal(sent.length, before + 3);
      const [row] = await engine.executeRaw<{ state: string; payload: Idea[] }>(
        `SELECT state,payload FROM gnosis_work WHERE page_id=$1`, [id]);
      assert.equal(row.state, 'proposed');
      assert.equal(row.payload.length, 1);
      const idea = row.payload[0];
      const page = await engine.getPage(slug, { sourceId: source });
      assert(page);
      validateIdea(idea, origin, page.compiled_truth);
      assert.equal(idea.visibility, 'private');
      assert.equal(idea.attribution.speaker.value, 'guest');
      assert.equal(idea.attribution.role_at_event.value, 'guide');
      assert.equal(idea.evidence_status, 'contested');
      assert.deepEqual(idea.evidence.map(edge => edge.speaker.value), ['guest', 'guest', 'host']);
      assert.equal(idea.score.total, 79);
      for (const packet of sent.slice(before)) {
        const receipt = idea.stages[packet.stage];
        assert.equal(receipt.status, 'completed');
        assert.equal(receipt.input_sha256, packet.input_sha256);
        assert.equal(receipt.output_sha256, digest(JSON.parse(replies.get(packet.input_ref)!.raw)));
        assert.deepEqual(receipt.actual, routes[packet.stage]);
        assert.notDeepEqual(receipt.actual, receipt.requested);
      }
      for (const edge of idea.evidence) {
        assert.equal(Buffer.from(page.compiled_truth).subarray(edge.start_byte, edge.end_byte).toString(), edge.quote);
      }
      const [counts] = await engine.executeRaw(`SELECT (SELECT COUNT(*)::int FROM gnosis_history) AS live,
         (SELECT COUNT(*)::int FROM pages WHERE type='atom') AS atoms,
         (SELECT COUNT(*)::int FROM gnosis_previews) AS reviews,
         (SELECT generation FROM gnosis_generation_heads WHERE page_id=$1) AS head,
         (SELECT spent FROM gnosis_grants WHERE page_id=$1) AS spent`, [id]);
      assert.deepEqual(counts, { live: 0, atoms: 0, reviews: 0, head: 0, spent: 3 });
      const content = `---\ntitle: Revised log\ntype: note\n---\n\n${page.compiled_truth}\nClerk: Close the east gate.`;
      const old = await engine.readPageSnapshot(slug, { sourceId: source });
      assert(old);
      await submitPageMutation({ ...ctx, sourceId: source }, { operation: 'put_page', params: {
        slug, source_id: source, request_id: crypto.randomUUID(), expected_revision: old.revision, content,
      } });
      assert.equal(await tick(), 'incomplete_input');
      assert.equal(sent.length, before + 3);
      const updated = await engine.getPage(slug, { sourceId: source });
      assert(updated && updated.compiled_truth.endsWith('Clerk: Close the east gate.'));
      await label(engine, source, slug);
      assert.equal(await tick(), 'proposed');
      assert.equal(await tick(), 'replay');
      assert.equal(sent.length, before + 6);
      const work = await engine.executeRaw(`SELECT input_hash,state FROM gnosis_work WHERE page_id=$1`, [id]);
      assert.equal(new Set(work.map(r => r.input_hash)).size, 2);
      assert(work.every(r => r.state === 'proposed'));
    }
    await challenge(engine, tick);
    await fairness(ctx, tick);
  }, {
    open: async () => {
      const engine = postgres ? new PostgresEngine() : new PGLiteEngine();
      await engine.connect(config);
      await engine.initSchema();
      return { engine, close: () => engine.disconnect() };
    },
    setup: async ({ engine, root }) => {
      cpSync(join(home, 'checkout'), root, { recursive: true });
      await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, noExtract: true, full: true, concurrency: 1 });
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('repo-free','repo-free')");
      await engine.putPage(slug, { type: process.env.GNOSIS_OWNER ? 'article' : 'note',
        title: 'Trail log', compiled_truth: vectors.sources.meeting.body.trim() }, { sourceId: 'repo-free' });
    },
  });
  console.log('RESULT', JSON.stringify(reports));
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
}
