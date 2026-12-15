import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../../src/core/cycle/extract-atoms.ts';
import { runExtractAtomsDrainForSource } from '../../src/core/cycle/extract-atoms-drain.ts';
import { drainOutcome } from '../../src/core/cycle/extract-atoms-drain-outcome.ts';
import { withRefreshingLock } from '../../src/core/db-lock.ts';
import { cycleLockIdFor } from '../../src/core/cycle.ts';
import { provision } from '../../src/core/gnosis/provision.ts';
import { currentPrivateSet } from '../../src/core/gnosis/decision.ts';
import { operatorStatus, recoveryPreview, resolveAttempt, sourcePreview } from '../../src/core/gnosis/recovery.ts';
import { acceptPreview, annotate, decisionStatus, inspectProposal, permitPrivate, previewPrivatePolicy, previewProposal, previewRestore,
  previewUpgrade, rebind, rejectProposal, reviewQueue, stageUpgrade } from '../../src/core/gnosis/review.ts';
import { type Request, type Reply } from '../../src/core/gnosis/editor.ts';
import { pins, validateIdea } from '../../src/core/gnosis/records.ts';
import { recordTrace } from '../../src/core/gnosis/status.ts';
import type { SyntheticTick } from '../../src/core/gnosis/tick.ts';
import { localReview } from '../../src/cli/commands/gnosis.ts';
import { withSubmissionAuthority } from '../../src/core/minions/submission-authority.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { withEnv } from '../helpers/with-env.ts';
import { attest, changeMode, label, processing } from './fixtures.ts';

const slug = 'talks/trail';
const reader = 'member-example';

export async function ownerProof(ctx: OperationContext, tick: (() => Promise<string | undefined>) & {
  noTransport: (source: string) => Promise<string | undefined>; cancel: () => void }, runtime: SyntheticTick,
  sent: Request[], config: Parameters<BrainEngine['connect']>[0]) {
  const { engine } = ctx;
  const reference = crypto.randomUUID();
  const trace = recordTrace('private unexpected details', reference);
  assert(trace && trace.startsWith(join(process.env.GBRAIN_HOME!, '.gbrain', 'gnosis', 'traces') + '/'));
  assert.equal(statSync(trace).mode & 0o777, 0o600);
  const receipt = JSON.parse(readFileSync(trace, 'utf8'));
  assert.deepEqual(receipt, { version: 1, id: reference, code: 'gnosis_unexpected', at: new Date(receipt.at).toISOString() });
  assert.equal(recordTrace('unexpected', reference), undefined);
  for (const source of ['default','repo-free']) await exercise(source);

  async function exercise(source: string) {
    const scope = { source, slug };
    const runCli = async (command: string[], member = false, refusal = false, reason?: string, interrupt = false, input?: unknown) => {
      const home = process.env.GBRAIN_HOME!;
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...config, ...ctx.config }), { mode: 0o600 });
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      try {
        const preload = join(home, 'lose-reply.ts');
        if (interrupt) writeFileSync(preload, `let log = console.log;
          Object.defineProperty(console, 'log', { configurable: true, set(next) { log = next; }, get() {
            const emit = log;
            return (...args) => {
            if (typeof args[0] === 'string' && args[0].includes('"recorded":true')) {
              process.kill(process.pid, 'SIGKILL');
            }
            emit(...args);
          }; } });`);
        const proc = Bun.spawn(['bun', 'run', ...(interrupt ? ['--preload', preload] : []),
          resolve(import.meta.dir, '../../src/cli.ts'), 'gnosis', ...command, '--source', source, '--json'], {
          cwd: home, stdin: input ? new Blob([JSON.stringify(input)]) : 'ignore', stdout: 'pipe', stderr: 'pipe', env: {
            PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: 'gbrain-creator', ...(member ? { GBRAIN_ENFORCED_MEMBER: reader } : {}),
            GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_CLI_SOCKET: '0',
          },
        });
        const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (interrupt) {
          assert.equal(proc.signalCode, 'SIGKILL');
          assert.equal(stdout, '');
          return;
        }
        if (reason) {
          assert.notEqual(exit, 0);
          const envelope = JSON.parse(stdout);
          assert.equal(envelope.code, reason);
          assert(envelope.fix.verify.argv.length > 0);
          assert(stderr.includes('Verify:'));
          assert(!/lanterns|turning|Trail markers|Mark the route/.test(stderr + stdout));
          return envelope;
        }
        if (refusal) {
          assert.notEqual(exit, 0);
          assert.match(stderr, /GBRAIN_ENFORCED_REFUSED/);
          assert(![stdout, stderr].some(s => /lanterns|turning|Trail markers|Mark the route|facets|next_cursor/.test(s)));
          return;
        }
        assert.equal(exit, 0, stderr.replace(/postgres(?:ql)?:\S+/g, '[redacted]'));
        return JSON.parse(stdout);
      } finally {
        await engine.connect(config);
      }
    };
    const initial = sent.length;
    const beforeClassic = await countExtractAtomsBacklog(engine, source);
    assert.equal(beforeClassic, 1);
    const dryRun = () => runPhaseExtractAtoms(engine, { sourceId: source, dryRun: true, _transcripts: [], _pages: [] });
    const before = await dryRun();
    assert(!before.details.gnosis);
    const consent = { action: 'enable' as const, capacity: 1, budget: 75 };
    const grant = processing(slug, runtime.recipe);
    await assert.rejects(provision(engine, source, grant), /disabled/);
    const signed = await provision(engine, source, consent);
    assert.equal(await countExtractAtomsBacklog(engine, source), 1);
    const drain = await new MinionQueue(engine).add('extract-atoms-drain', { sourceId: source, window: 120 },
      { queue: 'default', max_attempts: 1 }, { allowProtectedSubmit: true });
    await assert.rejects(provision(engine, source, consent, signed.expect), /mode_switch_blocked/);
    await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [drain.id]);
    const remote = { version: 1 as const, kind: 'remote_agent' as const,
      principal: { kind: 'oauth_client' as const, id: 'example-client' },
      grant: { scopes: ['admin'], sourceId: source, sourceCreatedAt: new Date().toISOString(),
        allowedTools: ['submit_job'], allowedSlugPrefixes: ['*'] }, payloadHash: '0'.repeat(64) };
    await assert.rejects(withSubmissionAuthority(remote, () => provision(engine, source, consent, signed.expect)));
    await withEnv({ GBRAIN_ENFORCED_MEMBER: reader }, async () => {
      await assert.rejects(provision(engine, source, consent, signed.expect));
      await assert.rejects(localReview(engine, ['preview', '--source', source]));
    });
    await assert.rejects(provision(engine, source, { ...consent, capacity: 2 }, signed.expect), /stale_review/);
    await changeMode(engine, source, consent);
    assert.equal((await sourcePreview(engine, source)).reason, 'grant_missing');
    assert.equal(await countExtractAtomsBacklog(engine, source), 0);
    const unreachable = await runPhaseExtractAtoms(engine, { sourceId: source, _transcripts: [], _pages: [],
      _chat: async () => { throw Error('classic fallback'); } });
    assert.equal(unreachable.details.reason, 'gnosis_unsupported');
    const unsupported = await runExtractAtomsDrainForSource(engine, { sourceId: source, windowSeconds: 1 });
    assert.equal(drainOutcome(unsupported).retryable, false);
    assert.notEqual(drainOutcome(unsupported).exit, 0, 'a selected profile without an editor must not report drained');
    assert.equal(unsupported.gnosis?.code, 'gnosis_unsupported');
    assert.equal(await tick(), 'idle');
    assert.equal((await engine.executeRaw('SELECT 1 FROM gnosis_generation_heads h JOIN sources s ON s.incarnation=h.incarnation WHERE s.id=$1',
      [source])).length, 0);
    await assert.rejects(engine.executeRaw(`UPDATE sources SET config=config-'gnosis_profile' WHERE id=$1`, [source]), /explicitly/);
    await assert.rejects(provision(engine, source, { ...grant, expires: new Date(0).toISOString() }), /invalid_params/);
    const offer = await provision(engine, source, grant);
    await assert.rejects(provision(engine, source, { ...grant, budget: 101 }, offer.expect), /stale_review/);
    await changeMode(engine, source, grant);
    assert.equal(await tick(), 'incomplete_input');
    assert.equal(sent.length, initial);
    console.log('CHECK', source, 'classic baseline, separate mode and page authorization, no annotation no send');
    const page = await engine.getPage(slug, { sourceId: source });
    assert(page);
    const pageId: number = page.id;
    await engine.executeRaw(`UPDATE gnosis_grants SET schema_hash='mismatch' WHERE page_id=$1`, [page.id]);
    const mismatch = await runCli(['verify','--slug',slug], false, false, 'gnosis_schema_mismatch');
    assert.equal(mismatch.expected.schema, pins.schema);
    assert.equal(mismatch.authorized.schema, 'mismatch');
    assert.equal(mismatch.effects, 'none');
    assert.equal(mismatch.fix.argv[2], 'review');
    await engine.executeRaw(`UPDATE gnosis_grants SET schema_hash=$1 WHERE page_id=$2`, [pins.schema, page.id]);
    assert((await runCli(['verify','--slug',slug])).compatible);
    const labels = attest(page.compiled_truth);
    for (const turn of labels.turns) if (turn.speaker.value === 'host') turn.role = { status: 'unknown', value: null };
    const bad = structuredClone(labels);
    const verified = bad.turns.find(turn => turn.role.status === 'verified')!;
    verified.until = verified.speaker.at;
    await assert.rejects(annotate(engine, scope, bad), /invalid_role/);
    const malformed = await runCli(['annotate','--slug',slug,'--annotation',JSON.stringify(bad)],
      false, false, 'gnosis_invalid_labels');
    assert.equal(malformed.effects, 'no_new_decision');
    assert(!JSON.stringify(malformed).includes('amber'));
    const annotateArgs = ['annotate', '--slug', slug, '--annotation', JSON.stringify(labels)];
    const preview = await runCli(annotateArgs);
    assert(!preview.applied);
    const approved = await runCli([...annotateArgs, '--request-id', crypto.randomUUID(), '--from-preview', '-'],
      false, false, undefined, false, preview);
    assert(approved.applied);
    await engine.setConfig('cycle.extract_atoms.budget_usd', '0');
    assert.equal(await tick(), 'disabled');
    await engine.unsetConfig('cycle.extract_atoms.budget_usd');
    await withRefreshingLock(engine, cycleLockIdFor(source), async () => assert.equal(await tick(), 'busy'));
    const denied = await withSubmissionAuthority(remote, () => runPhaseExtractAtoms(engine, {
      sourceId: source, gnosis: { ...runtime, report: () => {} },
    }));
    assert.equal(denied.status, 'warn');
    await engine.updateSourceConfig(source, { extract_atoms: false });
    assert.equal(await tick(), 'ineligible');
    await engine.updateSourceConfig(source, { extract_atoms: true });
    assert.equal(await tick.noTransport(source), 'no_transport');
    runtime.interrupt = point => {
      if (point === 'reserved') tick.cancel();
      return false;
    };
    assert.equal(await tick(), 'cancelled');
    runtime.interrupt = undefined;
    assert.equal((await operatorStatus(engine, scope)).budget.reserved, 1);
    assert.equal((await operatorStatus(engine, scope)).budget.spent, 0);
    assert.equal(sent.length, initial);
    assert.equal(await tick(), 'proposed');
    assert.deepEqual(sent.slice(initial).map(req => req.stage), ['extract','rewrite','rate','rewrite','rate']);
    const [job] = await reviewQueue(engine, scope);
    const work = String(job.id);
    const diff = await inspectProposal(engine, scope, work);
    assert.equal(diff.proposals.length, 2);
    const host = diff.proposals[1];
    assert.equal(host.attribution.speaker.value, 'host');
    assert.equal(host.attribution.role_at_event.status, 'unknown');
    assert.equal(diff.proposals[0].attribution.speaker.value, 'guest');
    const origin = { origin_ref: host.provenance.origin_ref, source_policy_ref: host.source_policy_ref, attestation: labels };
    validateIdea(host, origin, page.compiled_truth);
    assert.throws(() => validateIdea({ ...host, attribution: diff.proposals[0].attribution }, origin, page.compiled_truth), /invalid_grounding/);
    const assignments = Object.fromEntries(diff.proposals.map(p => [p.idea_id, 'new']));
    await assert.rejects(previewProposal(engine, scope, work, assignments));
    const policy = await previewPrivatePolicy(engine, scope, work);
    await assert.rejects(permitPrivate(engine, scope, work, '0'.repeat(64), crypto.randomUUID()));
    await runCli(['permit-private', work, '--slug', slug, '--expect', policy.expect, '--request-id', crypto.randomUUID()]);
    await assert.rejects(previewPrivatePolicy(engine, scope, work));
    const plan = await runCli(['show', work, '--slug', slug, '--assign', JSON.stringify(assignments)]);
    assert.equal(plan.expect, (await previewProposal(engine, scope, work, assignments)).expect);
    assert.equal((await sourcePreview(engine, source)).pending, 1);
    const { coverage } = await operatorStatus(engine, scope);
    assert.equal(coverage.pending, 1);
    assert(coverage.oldest_seconds !== null && coverage.oldest_seconds >= 0);
    assert.equal((await sourcePreview(engine, source)).ceiling, 70);
    assert.equal((await sourcePreview(engine, source)).capacity, 1);
    assert.equal(await currentPrivateSet(engine, source, slug), null);
    assert.equal(await tick(), 'replay');
    const request = crypto.randomUUID();
    const cmd = ['accept', work, '--expect', plan.expect, '--request-id', request, '--slug', slug];
    await runCli(cmd, true, true);
    await runCli(cmd, false, false, undefined, true);
    const committed = { requestId: request, status: 'committed', generation: 1 };
    assert.deepEqual(await runCli(['status', request, '--expect', plan.expect, '--slug', slug]), committed);
    assert.deepEqual(await decisionStatus(engine, scope, request, plan.expect), committed);
    assert((await runCli(cmd)).recorded);
    const current = () => currentPrivateSet(engine, source, slug);
    const live = await current();
    assert(live && live.length === 2);
    assert.equal(live[0].score.total, 79);
    assert.equal(sent.length, initial + 5);
    assert.equal((await engine.executeRaw(`SELECT 1 FROM gnosis_history WHERE page_id=$1`, [page.id])).length, 1);
    assert.equal((await engine.executeRaw(`SELECT 1 FROM gnosis_idea_policies WHERE page_id=$1 AND cardinality(readers)>0`, [page.id])).length, 0);
    console.log('CHECK', source, 'one ordinary tick, signed private policy, reviewer killed after accept, status, one history row');

    const [first, second] = live;
    const stage = async (target: string) => {
      const offer = await previewUpgrade(engine, scope, target);
      return stageUpgrade(engine, scope, target, offer.expect, crypto.randomUUID());
    };
    const approve = async (id: string, target: string) => {
      const preview = await previewProposal(engine, scope, id, { [target]: target });
      assert.equal(preview.mapped[0].score.total, 84);
      await acceptPreview(engine, scope, { work: id }, preview.expect, crypto.randomUUID());
    };
    const up = await stage(first.idea_id);
    await assert.rejects(stage(second.idea_id), /capacity/);
    const start = sent.length;
    const explicit = await runPhaseExtractAtoms(engine, { sourceId: source, gnosis: { ...runtime, report: () => {} },
      affectedSlugs: ['unrelated/page'] });
    assert.equal(explicit.details.reason, 'gnosis_proposed');
    assert.equal(sent.length, start + 1);
    assert.equal(sent.at(-1)?.stage, 'rate');
    await approve(up, first.idea_id);
    const other = await stage(second.idea_id);
    assert.equal(await tick(), 'proposed');
    await approve(other, second.idea_id);
    assert.deepEqual((await current())?.map(p => p.score.total), [84,84]);
    assert.equal(await tick(), 'replay');
    assert.equal(sent.length, start + 2);
    const restore = await previewRestore(engine, scope, 1);
    await acceptPreview(engine, scope, { restore: 1 }, restore.expect, crypto.randomUUID());
    assert.deepEqual((await current())?.map(p => p.score.total), [79,79]);
    console.log('CHECK', source, 'queue pressure, scoped explicit phase, two targeted upgrades and deliberate restore');

    const transport = runtime.send;
    let reply: Reply | null = null;
    const pending = await stage(first.idea_id);
    let cancelledSend = false;
    runtime.send = async (packet, signal) => {
      reply = await transport(packet, signal);
      tick.cancel();
      cancelledSend = signal.aborted;
      return new Promise<Reply>(() => {});
    };
    assert.equal(await tick(), 'send_unknown');
    assert(cancelledSend);
    runtime.send = transport;
    const reference = sent.at(-1)!.input_ref;
    const lookup = async (key: string) => key === reference ? reply : null;
    const state = await operatorStatus(engine, scope);
    assert.equal(state.jobs[0].code, 'gnosis_charge_unknown');
    assert.equal(state.budget.reserved, 1);
    assert.equal((await sourcePreview(engine, source)).reason, 'charge_unknown');
    await assert.rejects(provision(engine, source, { ...grant, newIntent: true }), /send_unknown/);
    assert(!JSON.stringify(state).includes('lanterns'));
    await runCli(['retry', reference, '--allow-duplicate', '--slug', slug], false, false, 'gnosis_charge_unknown');
    await assert.rejects(recoveryPreview(engine, scope, reference, lookup, 'allow_one_duplicate'));
    const recover = await recoveryPreview(engine, scope, reference, lookup, 'reconcile');
    assert.equal(await resolveAttempt(engine, scope, reference, lookup, 'reconcile', recover.expect, crypto.randomUUID()), pending);
    const delivered = sent.length;
    assert.equal(await tick(), 'proposed');
    assert.equal(sent.length, delivered);
    const reject = await previewProposal(engine, scope, pending, { [first.idea_id]: first.idea_id });
    await rejectProposal(engine, scope, pending, reject.expect, crypto.randomUUID());
    assert.equal((await operatorStatus(engine, scope)).budget.reserved, 0);
    assert.deepEqual((await current())?.map(p => p.score.total), [79,79]);
    console.log('CHECK', source, 'known-charge recovery without resending; rejection retains old ratings');

    const readEpoch = async () => Number((await engine.executeRaw<{ epoch: string }>(
      `SELECT body_change_epoch AS epoch FROM pages WHERE id=$1`, [page.id]))[0].epoch);
    const epochBeforeMetadata = await readEpoch();
    const corrected = structuredClone(labels);
    const channel = corrected.metadata.channel;
    assert.equal(channel.status, 'verified');
    channel.value = channel.subject_ref = 'field-corrected';
    const revision = await annotate(engine, scope, corrected);
    await annotate(engine, scope, corrected, { expect: revision.expect, requestId: crypto.randomUUID() });
    assert.equal(await current(), null);
    const correctedWork = await rebind(engine, scope, revision.expect, crypto.randomUUID());
    const correctedPlan = await previewProposal(engine, scope, correctedWork, Object.fromEntries(live.map(p => [p.idea_id, p.idea_id])));
    await acceptPreview(engine, scope, { work: correctedWork }, correctedPlan.expect, crypto.randomUUID());
    assert.equal((await current())?.[0].attribution.channel.value, 'field-corrected');
    assert.equal(await readEpoch(), epochBeforeMetadata);
    assert.equal(sent.length, delivered);
    const stale = await stage(first.idea_id);
    assert.equal(await tick(), 'proposed');
    const stalePlan = await previewProposal(engine, scope, stale, { [first.idea_id]: first.idea_id });
    // Rolled-back coordinated body edit (aborted after pages update on page_versions constraint) leaves body_change_epoch unchanged and current set live.
    const beforeAbort = await engine.readPageSnapshot(slug, { sourceId: source });
    assert(beforeAbort);
    await engine.executeRaw(`ALTER TABLE page_versions ADD CONSTRAINT synthetic_owner_abort CHECK(page_id < 0) NOT VALID`);
    try {
      await assert.rejects(submitPageMutation({ ...ctx, sourceId: source }, {
        operation: 'put_page', params: { slug, source_id: source, request_id: crypto.randomUUID(), expected_revision: beforeAbort.revision,
          content: `---\ntitle: Trail log\ntype: article\n---\n\n${page.compiled_truth}\naborted_owner_probe` },
      }), /synthetic_owner_abort|constraint|failed/);
    } finally {
      await engine.executeRaw('ALTER TABLE page_versions DROP CONSTRAINT IF EXISTS synthetic_owner_abort');
    }
    assert.equal(await readEpoch(), epochBeforeMetadata);
    assert.equal((await current())?.[0].attribution.channel.value, 'field-corrected');
    // Committed A -> B advances body_change_epoch by +1 and invalidates stale approval and old attribution.
    const old = await engine.readPageSnapshot(slug, { sourceId: source });
    assert(old);
    await submitPageMutation({ ...ctx, sourceId: source }, { operation: 'put_page', params: { slug, source_id: source,
      request_id: crypto.randomUUID(), expected_revision: old.revision,
      content: `---\ntitle: Trail log\ntype: article\n---\n\n${page.compiled_truth}\nClerk: First revision.` } });
    assert.equal(await readEpoch(), epochBeforeMetadata + 1);
    await assert.rejects(acceptPreview(engine, scope, { work: stale }, stalePlan.expect, crypto.randomUUID()));
    assert.equal(await current(), null);
    assert.equal(await tick(), 'incomplete_input');
    // Editing byte-identically back (B -> A) advances body_change_epoch to +2 and keeps stale approval/attribution invalidated.
    const edited = await engine.readPageSnapshot(slug, { sourceId: source });
    assert(edited);
    await submitPageMutation({ ...ctx, sourceId: source }, { operation: 'put_page', params: { slug, source_id: source,
      request_id: crypto.randomUUID(), expected_revision: edited.revision,
      content: `---\ntitle: Trail log\ntype: article\n---\n\n${page.compiled_truth}` } });
    assert.equal(await readEpoch(), epochBeforeMetadata + 2);
    await assert.rejects(acceptPreview(engine, scope, { work: stale }, stalePlan.expect, crypto.randomUUID()));
    assert.equal(await current(), null);
    assert.equal(await tick(), 'incomplete_input');
    await label(engine, source, slug);
    assert.equal(await tick(), 'proposed');
    assert.equal((await operatorStatus(engine, scope)).generation, 5);
    console.log('CHECK', source, 'renewed labels without a send; edited page fences old approval before ordinary reprocessing');

    const [proposedBeforeRevoke] = await engine.executeRaw<{ id: string }>(
      `SELECT id FROM gnosis_work WHERE page_id=$1 AND state='proposed' ORDER BY created_at DESC LIMIT 1`, [page.id]);
    assert(proposedBeforeRevoke);
    await changeMode(engine, source, { action: 'revoke', slug });
    const [revokedWork] = await engine.executeRaw<{ state: string; reason: string | null; lease_token: string | null; lease_until: string | null }>(
      `SELECT state,reason,lease_token,lease_until FROM gnosis_work WHERE id=$1`, [proposedBeforeRevoke.id]);
    assert.deepEqual(revokedWork, { state: 'held', reason: 'grant_revoked', lease_token: null, lease_until: null });
    const [revokedGrant] = await engine.executeRaw<{ enabled: boolean }>(`SELECT enabled FROM gnosis_grants WHERE page_id=$1`, [page.id]);
    assert.equal(revokedGrant.enabled, false);
    const [revokedHead] = await engine.executeRaw<{ process_allowed: boolean; annotation_pin: string | null }>(
      `SELECT process_allowed,annotation_pin FROM gnosis_generation_heads WHERE page_id=$1`, [page.id]);
    assert.deepEqual(revokedHead, { process_allowed: false, annotation_pin: null });
    const closed = sent.length;
    assert.equal(await tick(), 'idle');
    await assert.rejects(current());
    await changeMode(engine, source, { action: 'disable' });
    assert.equal(await tick.noTransport(source), 'disabled');
    assert.equal((await runExtractAtomsDrainForSource(engine, { sourceId: source, windowSeconds: 1 })).gnosis?.reason, 'disabled');
    assert.equal((await dryRun()).details.reason, 'gnosis_disabled');
    assert.equal((await sourcePreview(engine, source)).reason, 'disabled');
    assert.equal(await countExtractAtomsBacklog(engine, source), 0);
    assert.equal(sent.length, closed);
    await changeMode(engine, source, { action: 'resume_classic' });
    assert.equal(await countExtractAtomsBacklog(engine, source), 1);
    assert.deepEqual((await dryRun()).details, before.details);
    assert.equal((await engine.executeRaw(`SELECT 1 FROM gnosis_history WHERE page_id=$1`, [page.id])).length, 5);
    assert.equal((await engine.executeRaw(`SELECT 1 FROM pages WHERE type IN ('atom','concept')`)).length, 0);
    console.log('CHECK', source, 'revoke, pause, explicit classic resumption; no ordinary atom or concept');
    await changeMode(engine, source, consent);
    assert.equal(await tick(), 'idle');
    await changeMode(engine, source, { ...grant, newIntent: true });
    assert.equal(await tick(), 'incomplete_input');
    assert.equal(sent.length, closed);
    await label(engine, source, slug);
    assert.equal(await current(), null);
    const calls = sent.length;
    for (const stage of ['extract','rewrite','rate'] as const) {
      let lost: Reply | undefined;
      runtime.send = async (packet, signal) => {
        const response = await transport(packet, signal);
        if (packet.stage === stage) {
          lost = response;
          throw Error('delivery uncertain');
        }
        return response;
      };
      assert.equal(await tick(), 'send_unknown');
      const ref = sent.at(-1)!.input_ref;
      assert(lost);
      const beforeRows: Array<{ reserved: number; spent: number }> = await engine.executeRaw<{ reserved: number; spent: number }>(
        `SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1`, [pageId]);
      const beforeRec = beforeRows[0]!;
      const lookup = async (key: string) => key === ref ? lost! : null;
      const plan = await recoveryPreview(engine, scope, ref, lookup, 'reconcile');
      const recReqId = crypto.randomUUID();
      const recWorkId = await resolveAttempt(engine, scope, ref, lookup, 'reconcile', plan.expect, recReqId);
      const attRows: Array<{ state: string; receipt: unknown; response: unknown }> = await engine.executeRaw<{ state: string; receipt: unknown; response: unknown }>(
        `SELECT state,receipt,response FROM gnosis_attempts WHERE input_ref=$1`, [ref]);
      const attAfter = attRows[0]!;
      assert.equal(attAfter.state, 'completed');
      assert(attAfter.receipt && attAfter.response);
      const grantRows: Array<{ reserved: number; spent: number }> = await engine.executeRaw<{ reserved: number; spent: number }>(
        `SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1`, [pageId]);
      const grantAfter = grantRows[0]!;
      assert.deepEqual(grantAfter, { reserved: beforeRec.reserved - 1, spent: beforeRec.spent + 1 });
      const [workAfter] = await engine.executeRaw<{ state: string; reason: string | null }>(
        `SELECT state,reason FROM gnosis_work WHERE id=$1`, [recWorkId]);
      assert.deepEqual(workAfter, { state: 'pending', reason: null });
      const [actAfter] = await engine.executeRaw<{ kind: string; work_id: string }>(
        `SELECT kind,work_id FROM gnosis_actions WHERE request_id=$1`, [recReqId]);
      assert.deepEqual(actAfter, { kind: 'reconcile', work_id: recWorkId });
    }
    runtime.send = transport;
    assert.equal(await tick(), 'proposed');
    assert.deepEqual(sent.slice(calls).map(r => r.stage), ['extract', 'rewrite', 'rate', 'rewrite', 'rate']);
    const [fresh] = await reviewQueue(engine, scope);
    const renewed = String(fresh.id);
    const renewal = await previewPrivatePolicy(engine, scope, renewed);
    await permitPrivate(engine, scope, renewed, renewal.expect, crypto.randomUUID());
    const freshDecision = await previewProposal(engine, scope, renewed, Object.fromEntries(renewal.selection.map(id => [id, 'new'])));
    await acceptPreview(engine, scope, { work: renewed }, freshDecision.expect, crypto.randomUUID());
    await stage(renewal.selection[0]);
    const firstLost = sent.length;
    runtime.send = async (packet, signal) => { await transport(packet, signal); throw Error('unresolved'); };
    assert.equal(await tick(), 'send_unknown');
    const original = sent.at(-1)!.input_ref;
    const absent = async () => null;
    const duplicate = await recoveryPreview(engine, scope, original, absent, 'allow_one_duplicate');
    assert.equal(duplicate.ceiling, 1);
    const requestId = crypto.randomUUID();
    const confirm = () => resolveAttempt(engine, scope, original, absent, 'allow_one_duplicate', duplicate.expect, requestId);
    assert.equal(await confirm(), await confirm());
    assert.equal(await tick(), 'send_unknown');
    runtime.send = transport;
    const secondLost = sent.at(-1)!.input_ref;
    assert.notEqual(secondLost, original);
    await assert.rejects(recoveryPreview(engine, scope, secondLost, absent, 'allow_one_duplicate'), /retry_unavailable/);
    const stop = await recoveryPreview(engine, scope, secondLost, absent, 'abandon');
    await resolveAttempt(engine, scope, secondLost, absent, 'abandon', stop.expect, crypto.randomUUID());
    assert.equal((await operatorStatus(engine, scope)).budget.reserved, 2);
    await assert.rejects(stage(renewal.selection[0]));
    await changeMode(engine, source, { action: 'disable' });
    await assert.rejects(provision(engine, source, { action: 'resume_classic' }), /mode_switch_blocked/);
    assert.equal(await tick(), 'idle');
    assert.equal(sent.length, firstLost + 2);
    console.log('CHECK', source, 'fresh processing and annotation required; one duplicate only, abandon retains both charges');
  }
}
