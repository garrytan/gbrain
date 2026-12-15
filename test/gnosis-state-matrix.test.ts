import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { countExtractAtomsBacklog } from '../src/core/cycle/extract-atoms.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { digest } from '../src/core/persistence/digest.ts';
import { isSupportedGnosisEngine } from '../src/core/gnosis/authority.ts';
import { currentPrivateSet } from '../src/core/gnosis/decision.ts';
import { Hold, rerate, routes, type Reply, type Request } from '../src/core/gnosis/editor.ts';
import { provision } from '../src/core/gnosis/provision.ts';
import { boundedSet, verifyAttestation, type Idea } from '../src/core/gnosis/records.ts';
import { operatorStatus, recoveryPreview, resolveAttempt } from '../src/core/gnosis/recovery.ts';
import {
  acceptPreview, annotate, inspectProposal, permitPrivate, previewPrivatePolicy,
  previewProposal, previewRestore, previewUpgrade, rebind, rejectProposal, reviewQueue, stageUpgrade,
} from '../src/core/gnosis/review.ts';
import { GNOSIS_PRIVATE_ROLLBACK_SQL, privateTables } from '../src/core/gnosis/schema.ts';
import { v352 } from '../src/core/schema-migrations/v352-gnosis-private-store.ts';
import { runSyntheticTick, type SyntheticTick } from '../src/core/gnosis/tick.ts';
import { localReview, run as runGnosisCli } from '../src/cli/commands/gnosis.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { relationExists } from '../src/core/rust-engine/store-members/purge-receipt.ts';
import { attest, changeMode, label, processing } from './gnosis/fixtures.ts';
import { withEnv } from './helpers/with-env.ts';
import vectors from '../docs/contracts/gnosis/v1/vectors.json';

const SOURCE = 'repo-free';
const SLUG = 'talks/trail';
const SCOPE = { source: SOURCE, slug: SLUG };
const BODY = vectors.sources.meeting.body.trim();

function makeReply(req: Request, opts?: { empty?: boolean }): Reply {
  const { payload: input, ...header } = req;
  const bytes = Buffer.from(input.text);
  const evidence = vectors.samples.verified.value.evidence.map(({ quote, relation }) => {
    const start_byte = bytes.indexOf(quote);
    return { relation, quote, start_byte, end_byte: start_byte + Buffer.byteLength(quote) };
  });
  const proposal = { key: 'advice', title: 'Trail markers', idea_type: 'strategy', claim: evidence[0].quote, evidence };
  const payload = req.stage === 'extract'
    ? { proposals: opts?.empty ? [] : [proposal] }
    : req.stage === 'rewrite'
      ? { key: input.prior!.key, title: proposal.title, claim: 'Mark the route at dusk.', evidence }
      : { ...vectors.samples.rate.value.payload, key: input.prior!.key };
  const upgraded = input.recipe === 'fixture-v2';
  return {
    actual: upgraded ? rerate : routes[req.stage],
    raw: JSON.stringify({
      ...header,
      payload: upgraded
        ? { ...payload, components: { mechanism: 27, reuse: 21, example: 16, support_limits: 12, originality: 8 } }
        : payload,
    }),
  };
}

async function withGnosisBrain(
  fn: (ctx: {
    engine: BrainEngine;
    opCtx: OperationContext;
    pageId: number;
    sent: Request[];
    replies: Map<string, Reply>;
    tick: (overrides?: Partial<SyntheticTick> & { signal?: AbortSignal }) => Promise<{ status: string; summary: any }>;
    advanceClock: (ms: number) => void;
    recipe: { rewrite: boolean; rate: boolean };
  }) => Promise<void>,
  opts?: { capacity?: number; budget?: number; rewrite?: boolean; rate?: boolean; skipGrant?: boolean },
) {
  await withEnv({ GBRAIN_SCHEMA_PACK: 'gbrain-creator', GBRAIN_TELEMETRY: 'off' }, async () => {
    await managedBrain(async ({ engine, ctx: opCtx }) => {
      await engine.setConfig('cycle.gnosis.enabled', 'true');
      const page = await engine.getPage(SLUG, { sourceId: SOURCE });
      if (!page) throw new Error('missing seeded page');
      const recipe = { rewrite: opts?.rewrite ?? true, rate: opts?.rate ?? true };
      if (!opts?.skipGrant) {
        await changeMode(engine, SOURCE, { action: 'enable', capacity: opts?.capacity ?? 5, budget: opts?.budget ?? 100 });
        await changeMode(engine, SOURCE, processing(SLUG, recipe, opts?.budget ?? 100));
        await label(engine, SOURCE, SLUG);
      }
      let now = Date.now();
      const sent: Request[] = [];
      const replies = new Map<string, Reply>();
      const tick = async (overrides?: Partial<SyntheticTick> & { signal?: AbortSignal }) => {
        let lastStatus = '';
        let lastSummary: any;
        const { signal, ...rest } = overrides ?? {};
        const runtime: SyntheticTick = {
          recipe,
          clock: () => now,
          source: SOURCE,
          send: async (req) => {
            sent.push(req);
            const r = makeReply(req);
            replies.set(req.input_ref, r);
            return r;
          },
          report: (s, summary) => { lastStatus = s; lastSummary = summary; },
          ...rest,
        };
        await runSyntheticTick(engine, runtime, signal ?? new AbortController().signal);
        return { status: lastStatus, summary: lastSummary };
      };
      await fn({
        engine, opCtx, pageId: page.id, sent, replies, tick,
        advanceClock: (ms: number) => { now += ms; },
        recipe,
      });
    }, {
      setup: async ({ engine }) => {
        await engine.executeRaw(`INSERT INTO sources(id,name) VALUES($1,$1)`, [SOURCE]);
        await engine.putPage(SLUG, { type: 'article', title: 'Trail log', compiled_truth: BODY }, { sourceId: SOURCE });
      },
    });
  });
}

async function acceptLatestExtract(engine: BrainEngine) {
  const [job] = await reviewQueue(engine, SCOPE);
  const workId = String(job.id);
  const policy = await previewPrivatePolicy(engine, SCOPE, workId);
  await permitPrivate(engine, SCOPE, workId, policy.expect, crypto.randomUUID());
  const assignments = Object.fromEntries(policy.selection.map(id => [id, 'new']));
  const plan = await previewProposal(engine, SCOPE, workId, assignments);
  await acceptPreview(engine, SCOPE, { work: workId }, plan.expect, crypto.randomUUID());
  const live = await currentPrivateSet(engine, SOURCE, SLUG);
  expect(live && live.length > 0).toBe(true);
  return { workId, live: live! };
}

describe('gnosis proposal-review state matrix', () => {
  test('extract x reject works directly without permit-private and resets permitted=false if already permitted', async () => {
    await withGnosisBrain(async ({ engine, pageId, tick }) => {
      // Path A: Direct reject from inspectProposal without permit-private.
      expect((await tick()).status).toBe('proposed');
      const [job] = await reviewQueue(engine, SCOPE);
      const workId = String(job.id);
      const shown = await inspectProposal(engine, SCOPE, workId);
      expect(typeof shown.expect).toBe('string');
      // Show-only expect must never be accepted as a preview decision.
      await expect(acceptPreview(engine, SCOPE, { work: workId }, shown.expect, crypto.randomUUID())).rejects.toThrow();
      const rejectReq = crypto.randomUUID();
      expect(await rejectProposal(engine, SCOPE, workId, shown.expect, rejectReq)).toBe(workId);
      const [workRow] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_work WHERE id=$1', [workId]);
      expect(workRow.state).toBe('rejected');
      const [headRow] = await engine.executeRaw<{ generation: number }>('SELECT generation FROM gnosis_generation_heads WHERE page_id=$1', [pageId]);
      expect(headRow.generation).toBe(0);
      expect((await engine.executeRaw('SELECT 1 FROM gnosis_history WHERE page_id=$1', [pageId])).length).toBe(0);
      expect(await currentPrivateSet(engine, SOURCE, SLUG)).toBeNull();
      const policies = await engine.executeRaw<{ permitted: boolean }>('SELECT permitted FROM gnosis_idea_policies WHERE page_id=$1', [pageId]);
      expect(policies.length).toBeGreaterThan(0);
      expect(policies.every(p => p.permitted === false)).toBe(true);

      // Path B: Reject after permit-private + previewProposal resets unreferenced candidate permitted=false.
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: true, rate: true }), newIntent: true });
      await label(engine, SOURCE, SLUG);
      expect((await tick()).status).toBe('proposed');
      const [job2] = await reviewQueue(engine, SCOPE);
      const workId2 = String(job2.id);
      const pol2 = await previewPrivatePolicy(engine, SCOPE, workId2);
      await permitPrivate(engine, SCOPE, workId2, pol2.expect, crypto.randomUUID());
      const plan2 = await previewProposal(engine, SCOPE, workId2, Object.fromEntries(pol2.selection.map(id => [id, 'new'])));
      await rejectProposal(engine, SCOPE, workId2, plan2.expect, crypto.randomUUID());
      const policiesAfter = await engine.executeRaw<{ permitted: boolean }>(
        'SELECT permitted FROM gnosis_idea_policies WHERE page_id=$1 AND idea_id=ANY($2::uuid[])', [pageId, pol2.selection]);
      expect(policiesAfter.every(p => p.permitted === false)).toBe(true);
    });
  });

  test('extract x revoke releases reserved attempt and clears grant/head state', async () => {
    await withGnosisBrain(async ({ engine, pageId, tick }) => {
      const ac = new AbortController();
      const res = await tick({
        signal: ac.signal,
        interrupt: (point) => { if (point === 'reserved') ac.abort(); return false; },
      });
      expect(res.status).toBe('cancelled');
      const [beforeGrant] = await engine.executeRaw<{ reserved: number }>('SELECT reserved FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(beforeGrant.reserved).toBe(1);
      await changeMode(engine, SOURCE, { action: 'revoke', slug: SLUG });
      const [work] = await engine.executeRaw<{ state: string; reason: string | null; lease_token: string | null; lease_until: string | null }>(
        'SELECT state,reason,lease_token,lease_until FROM gnosis_work WHERE page_id=$1', [pageId]);
      expect(work).toEqual({ state: 'held', reason: 'grant_revoked', lease_token: null, lease_until: null });
      const [attempt] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_attempts');
      expect(attempt.state).toBe('failed');
      const [grant] = await engine.executeRaw<{ enabled: boolean; reserved: number }>('SELECT enabled,reserved FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(grant).toEqual({ enabled: false, reserved: 0 });
      const [head] = await engine.executeRaw<{ process_allowed: boolean; annotation_pin: string | null }>(
        'SELECT process_allowed,annotation_pin FROM gnosis_generation_heads WHERE page_id=$1', [pageId]);
      expect(head).toEqual({ process_allowed: false, annotation_pin: null });
    });
  });

  test('rebind x reject, rebind after reject (no 23505), split-quote Hold(invalid_labels), and rebind x revoke', async () => {
    await withGnosisBrain(async ({ engine, pageId, tick }) => {
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const updatedLabels = attest(BODY);
      if (updatedLabels.metadata.channel.status === 'verified') {
        updatedLabels.metadata.channel.value = updatedLabels.metadata.channel.subject_ref = 'rebound-channel';
      }
      const annPreview = await annotate(engine, SCOPE, updatedLabels);
      await annotate(engine, SCOPE, updatedLabels, { expect: annPreview.expect, requestId: crypto.randomUUID() });

      // Stage rebind and reject it.
      const rebindId = await rebind(engine, SCOPE, annPreview.expect, crypto.randomUUID());
      // Duplicate active rebind refuses cleanly (revision_conflict), never SQL 23505.
      await expect(rebind(engine, SCOPE, annPreview.expect, crypto.randomUUID())).rejects.toMatchObject({ code: 'revision_conflict' });
      const rebindPlan = await previewProposal(engine, SCOPE, rebindId, Object.fromEntries(live.map(i => [i.idea_id, i.idea_id])));
      await rejectProposal(engine, SCOPE, rebindId, rebindPlan.expect, crypto.randomUUID());
      const [rejRow] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_work WHERE id=$1', [rebindId]);
      expect(rejRow.state).toBe('rejected');
      const [headAfterReject] = await engine.executeRaw<{ generation: number }>('SELECT generation FROM gnosis_generation_heads WHERE page_id=$1', [pageId]);
      expect(headAfterReject.generation).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM gnosis_history WHERE page_id=$1', [pageId])).length).toBe(1);
      // Active idea policies remain permitted=true after rejecting a rebind.
      const activePols = await engine.executeRaw<{ permitted: boolean }>(
        'SELECT permitted FROM gnosis_idea_policies WHERE page_id=$1 AND idea_id=ANY($2::uuid[])', [pageId, live.map(i => i.idea_id)]);
      expect(activePols.every(p => p.permitted === true)).toBe(true);

      // Rebinding again after rejection succeeds cleanly with no 23505 collision!
      const rebindId2 = await rebind(engine, SCOPE, annPreview.expect, crypto.randomUUID());
      expect(rebindId2).not.toBe(rebindId);

      // Revoking while rebind is proposed marks it held/grant_revoked and disables grant/head.
      await changeMode(engine, SOURCE, { action: 'revoke', slug: SLUG });
      const [revokedRebind] = await engine.executeRaw<{ state: string; reason: string | null; lease_token: string | null; lease_until: string | null }>(
        'SELECT state,reason,lease_token,lease_until FROM gnosis_work WHERE id=$1', [rebindId2]);
      expect(revokedRebind).toEqual({ state: 'held', reason: 'grant_revoked', lease_token: null, lease_until: null });
      const [revokedGrant] = await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(revokedGrant.enabled).toBe(false);
      const [revokedHead] = await engine.executeRaw<{ process_allowed: boolean; annotation_pin: string | null }>(
        'SELECT process_allowed,annotation_pin FROM gnosis_generation_heads WHERE page_id=$1', [pageId]);
      expect(revokedHead).toEqual({ process_allowed: false, annotation_pin: null });

      // Re-grant and split an accepted quote span across mismatched turn boundaries -> Hold('invalid_labels').
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: true, rate: true }), newIntent: true });
      const badTurns = attest(BODY);
      badTurns.turns = [badTurns.turns[badTurns.turns.length - 1]!]; // omits earlier lines containing primary quote
      const badAnn = await annotate(engine, SCOPE, badTurns);
      await annotate(engine, SCOPE, badTurns, { expect: badAnn.expect, requestId: crypto.randomUUID() });
      try {
        await rebind(engine, SCOPE, badAnn.expect, crypto.randomUUID());
        throw new Error('expected Hold(invalid_labels)');
      } catch (err) {
        expect(err).toBeInstanceOf(Hold);
        expect((err as Error).message).toBe('invalid_labels');
      }
    });
  });

  test('upgrade x revoke on pending/reserved and proposed upgrades releases reservations and disables grant/head', async () => {
    await withGnosisBrain(async ({ engine, pageId, tick }) => {
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const targetId = live[0].idea_id;
      const offer = await previewUpgrade(engine, SCOPE, targetId);
      const upId = await stageUpgrade(engine, SCOPE, targetId, offer.expect, crypto.randomUUID());
      const ac = new AbortController();
      expect((await tick({ signal: ac.signal, interrupt: p => { if (p === 'reserved') ac.abort(); return false; } })).status).toBe('cancelled');
      expect((await operatorStatus(engine, SCOPE)).budget.reserved).toBe(1);
      await changeMode(engine, SOURCE, { action: 'revoke', slug: SLUG });
      const [upRow] = await engine.executeRaw<{ state: string; reason: string | null; lease_token: string | null; lease_until: string | null }>(
        'SELECT state,reason,lease_token,lease_until FROM gnosis_work WHERE id=$1', [upId]);
      expect(upRow).toEqual({ state: 'held', reason: 'grant_revoked', lease_token: null, lease_until: null });
      const [att] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_attempts WHERE work_id=$1', [upId]);
      expect(att.state).toBe('failed');
      const [grant] = await engine.executeRaw<{ enabled: boolean; reserved: number }>('SELECT enabled,reserved FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(grant).toEqual({ enabled: false, reserved: 0 });
      const [head] = await engine.executeRaw<{ process_allowed: boolean; annotation_pin: string | null }>(
        'SELECT process_allowed,annotation_pin FROM gnosis_generation_heads WHERE page_id=$1', [pageId]);
      expect(head).toEqual({ process_allowed: false, annotation_pin: null });
    });
  });
});

describe('gnosis send_unknown recovery state matrix', () => {
  for (const stage of ['extract', 'rewrite', 'rate'] as const) {
    test(`${stage} x allow_one_duplicate refused (retry_unavailable) and ${stage} x abandon retains reserved`, async () => {
      await withGnosisBrain(async ({ engine, pageId, sent, tick }) => {
        const res = await tick({
          send: async (req) => {
            sent.push(req);
            const r = makeReply(req);
            if (req.stage === stage) throw new Error('lost in transit');
            return r;
          },
        });
        expect(res.status).toBe('send_unknown');
        const ref = sent.at(-1)!.input_ref;
        const absent = async () => null;
        const [workBefore] = await engine.executeRaw<{ id: string; state: string; reason: string | null }>(
          'SELECT id,state,reason FROM gnosis_work WHERE page_id=$1 ORDER BY created_at DESC LIMIT 1', [pageId]);
        const [grantBefore] = await engine.executeRaw<{ reserved: number; spent: number }>(
          'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
        const countBefore = (await engine.executeRaw('SELECT 1 FROM gnosis_work WHERE page_id=$1', [pageId])).length;

        // allow_one_duplicate must refuse with retry_unavailable and mutate nothing.
        await expect(recoveryPreview(engine, SCOPE, ref, absent, 'allow_one_duplicate')).rejects.toThrow('retry_unavailable');
        await expect(resolveAttempt(engine, SCOPE, ref, absent, 'allow_one_duplicate', '0'.repeat(64), crypto.randomUUID()))
          .rejects.toThrow(/stale_attempt|retry_unavailable/);
        expect((await engine.executeRaw('SELECT 1 FROM gnosis_work WHERE page_id=$1', [pageId])).length).toBe(countBefore);
        const [grantMid] = await engine.executeRaw<{ reserved: number; spent: number }>(
          'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
        expect(grantMid).toEqual(grantBefore);

        // abandon transitions reason='abandoned', leaves attempt='unknown', retains reserved, records gnosis_actions.
        const abPreview = await recoveryPreview(engine, SCOPE, ref, absent, 'abandon');
        const reqId = crypto.randomUUID();
        expect(await resolveAttempt(engine, SCOPE, ref, absent, 'abandon', abPreview.expect, reqId)).toBe(workBefore.id);
        const [workAfter] = await engine.executeRaw<{ state: string; reason: string | null }>(
          'SELECT state,reason FROM gnosis_work WHERE id=$1', [workBefore.id]);
        expect(workAfter).toEqual({ state: 'held', reason: 'abandoned' });
        const [attAfter] = await engine.executeRaw<{ state: string }>(
          'SELECT state FROM gnosis_attempts WHERE input_ref=$1', [ref]);
        expect(attAfter.state).toBe('unknown');
        const [grantAfter] = await engine.executeRaw<{ reserved: number; spent: number }>(
          'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
        expect(grantAfter).toEqual(grantBefore);
        const [act] = await engine.executeRaw<{ kind: string; work_id: string }>(
          'SELECT kind,work_id FROM gnosis_actions WHERE request_id=$1', [reqId]);
        expect(act).toEqual({ kind: 'abandon', work_id: workBefore.id });
      });
    });
  }

  test('upgrade_rate x abandon + annotate() cannot bypass no-duplicate-spend invariant (red-team#5)', async () => {
    await withGnosisBrain(async ({ engine, pageId, sent, tick }) => {
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const targetId = live[0].idea_id;
      const offer = await previewUpgrade(engine, SCOPE, targetId);
      const upId = await stageUpgrade(engine, SCOPE, targetId, offer.expect, crypto.randomUUID());
      expect((await tick({ send: async (req) => { sent.push(req); throw new Error('uncertain'); } })).status).toBe('send_unknown');
      const ref = sent.at(-1)!.input_ref;
      const absent = async () => null;
      const [beforeGrant] = await engine.executeRaw<{ reserved: number; spent: number }>(
        'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
      const abPrev = await recoveryPreview(engine, SCOPE, ref, absent, 'abandon');
      const reqId = crypto.randomUUID();
      expect(await resolveAttempt(engine, SCOPE, ref, absent, 'abandon', abPrev.expect, reqId)).toBe(upId);
      const [workAfter] = await engine.executeRaw<{ state: string; reason: string | null }>(
        'SELECT state,reason FROM gnosis_work WHERE id=$1', [upId]);
      expect(workAfter).toEqual({ state: 'held', reason: 'abandoned' });
      const [attAfter] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_attempts WHERE input_ref=$1', [ref]);
      expect(attAfter.state).toBe('unknown');
      const [grantAfter] = await engine.executeRaw<{ reserved: number; spent: number }>(
        'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(grantAfter).toEqual(beforeGrant);
      const [act] = await engine.executeRaw<{ kind: string; work_id: string }>('SELECT kind,work_id FROM gnosis_actions WHERE request_id=$1', [reqId]);
      expect(act).toEqual({ kind: 'abandon', work_id: upId });

      // Rotating grant_pin via annotate() must NOT allow staging a second paid upgrade for the abandoned idea!
      await label(engine, SOURCE, SLUG);
      await expect(previewUpgrade(engine, SCOPE, targetId)).rejects.toMatchObject({ code: 'revision_conflict' });
    });
  });

  test('duplicate_rate x reconcile completes duplicate attempt, updates budget, and resumes work to pending', async () => {
    await withGnosisBrain(async ({ engine, pageId, sent, tick }) => {
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const targetId = live[0].idea_id;
      const offer = await previewUpgrade(engine, SCOPE, targetId);
      await stageUpgrade(engine, SCOPE, targetId, offer.expect, crypto.randomUUID());
      expect((await tick({ send: async (req) => { sent.push(req); throw new Error('first lost'); } })).status).toBe('send_unknown');
      const firstRef = sent.at(-1)!.input_ref;
      const absent = async () => null;
      const dupPrev = await recoveryPreview(engine, SCOPE, firstRef, absent, 'allow_one_duplicate');
      const dupWorkId = await resolveAttempt(engine, SCOPE, firstRef, absent, 'allow_one_duplicate', dupPrev.expect, crypto.randomUUID());

      let dupReply: Reply | null = null;
      expect((await tick({
        send: async (req) => {
          sent.push(req);
          dupReply = makeReply(req);
          throw new Error('duplicate lost');
        },
      })).status).toBe('send_unknown');
      const dupRef = sent.at(-1)!.input_ref;
      const [beforeGrant] = await engine.executeRaw<{ reserved: number; spent: number }>(
        'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(beforeGrant.reserved).toBe(2);

      const lookup = async (k: string) => (k === dupRef ? dupReply : null);
      const recPrev = await recoveryPreview(engine, SCOPE, dupRef, lookup, 'reconcile');
      const recReqId = crypto.randomUUID();
      expect(await resolveAttempt(engine, SCOPE, dupRef, lookup, 'reconcile', recPrev.expect, recReqId)).toBe(dupWorkId);
      const [att] = await engine.executeRaw<{ state: string; receipt: unknown; response: unknown }>(
        'SELECT state,receipt,response FROM gnosis_attempts WHERE input_ref=$1', [dupRef]);
      expect(att.state).toBe('completed');
      expect(att.receipt && att.response).toBeTruthy();
      const [afterGrant] = await engine.executeRaw<{ reserved: number; spent: number }>(
        'SELECT reserved,spent FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(afterGrant).toEqual({ reserved: beforeGrant.reserved - 1, spent: beforeGrant.spent + 1 });
      const [dupWork] = await engine.executeRaw<{ state: string; reason: string | null; retry_of: string | null }>(
        'SELECT state,reason,retry_of FROM gnosis_work WHERE id=$1', [dupWorkId]);
      expect(dupWork.state).toBe('pending');
      expect(dupWork.reason).toBeNull();
      expect(dupWork.retry_of).toBeTruthy();
      const [act] = await engine.executeRaw<{ kind: string; work_id: string }>(
        'SELECT kind,work_id FROM gnosis_actions WHERE request_id=$1', [recReqId]);
      expect(act).toEqual({ kind: 'reconcile', work_id: dupWorkId });
    });
  });
});

describe('gnosis Pass 1 lifecycle, concurrency, and security regressions', () => {
  test('red-team#1: autopilot-cycle minion job keyed by source_id blocks provision(enable) when it can run extract_atoms', async () => {
    await withGnosisBrain(async ({ engine }) => {
      const queue = new MinionQueue(engine);
      const consent = { action: 'enable' as const, capacity: 5, budget: 50 };
      // Deterministic freshness-only autopilot-cycle without extract_atoms does not block Gnosis enable.
      const freshness = await queue.add('autopilot-cycle', { source_id: SOURCE, phases: ['lint', 'sync'] },
        { queue: 'default', max_attempts: 1 }, { allowProtectedSubmit: true });
      expect((await provision(engine, SOURCE, consent)).effects).toBe('none');
      await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [freshness.id]);
      // Implicit full autopilot-cycle (no phases filter) blocks provision(enable).
      const job = await queue.add('autopilot-cycle', { source_id: SOURCE }, { queue: 'default', max_attempts: 1 }, { allowProtectedSubmit: true });
      await expect(provision(engine, SOURCE, consent)).rejects.toThrow('mode_switch_blocked');
      await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [job.id]);
      // Explicit extract_atoms phase also blocks provision(enable).
      const explicit = await queue.add('autopilot-cycle', { source_id: SOURCE, phases: ['sync', 'extract_atoms'] },
        { queue: 'default', max_attempts: 1 }, { allowProtectedSubmit: true });
      await expect(provision(engine, SOURCE, consent)).rejects.toThrow('mode_switch_blocked');
      await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [explicit.id]);
      expect((await provision(engine, SOURCE, consent)).effects).toBe('none');
    }, { skipGrant: true });
  });

  test('red-team#2 & #16: gnosis_fence_classic blocks direct NULL->non-NULL updateSourceConfig; rollback clears gnosis_profile', async () => {
    await withGnosisBrain(async ({ engine }) => {
      await expect(engine.updateSourceConfig(SOURCE, { gnosis_profile: 'local-v1' })).rejects.toThrow(/Enable private extraction explicitly/);
      await changeMode(engine, SOURCE, { action: 'enable', capacity: 5, budget: 50 });
      expect(await countExtractAtomsBacklog(engine, SOURCE)).toBe(0);
      await engine.transaction(async tx => {
        await tx.runMigration(v352.version, GNOSIS_PRIVATE_ROLLBACK_SQL);
        await tx.executeRaw(`UPDATE config SET value=$1 WHERE key='version'`, [String(v352.version - 1)]);
      });
      const [srcRow] = await engine.executeRaw<{ marker: string | null }>(`SELECT config->>'gnosis_profile' AS marker FROM sources WHERE id=$1`, [SOURCE]);
      expect(srcRow.marker).toBeNull();
      expect(await countExtractAtomsBacklog(engine, SOURCE)).toBe(1);
      await runMigrations(engine);
      const reEnabled = await provision(engine, SOURCE, { action: 'enable', capacity: 5, budget: 50 });
      expect(reEnabled.effects).toBe('none');
    }, { skipGrant: true });
  });

  test('specialist#19: cancel at reserved + annotate retires stale pending work and releases reserved', async () => {
    await withGnosisBrain(async ({ engine, pageId, tick }) => {
      const ac = new AbortController();
      expect((await tick({ signal: ac.signal, interrupt: p => { if (p === 'reserved') ac.abort(); return false; } })).status).toBe('cancelled');
      expect((await operatorStatus(engine, SCOPE)).budget.reserved).toBe(1);
      await label(engine, SOURCE, SLUG);
      expect((await tick()).status).toBe('stale_grant');
      const [work] = await engine.executeRaw<{ state: string; reason: string | null }>('SELECT state,reason FROM gnosis_work WHERE page_id=$1', [pageId]);
      expect(work).toEqual({ state: 'held', reason: 'stale_grant' });
      const [att] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_attempts');
      expect(att.state).toBe('failed');
      expect((await operatorStatus(engine, SCOPE)).budget.reserved).toBe(0);
      // Grant renewal with newIntent and resume_classic are both unblocked!
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: true, rate: true }), newIntent: true });
      await changeMode(engine, SOURCE, { action: 'disable' });
      await changeMode(engine, SOURCE, { action: 'resume_classic' });
    });
  });

  test('specialist#20: cancel at settled stays resumable without send_unknown; cancel at proposed returns proposed (exit 0)', async () => {
    await withGnosisBrain(async ({ engine, pageId, sent, replies, tick }) => {
      // Cancel at settled: work parks to pending while attempt remains replied (not failed under send_unknown).
      const ac1 = new AbortController();
      const first = await tick({
        signal: ac1.signal,
        interrupt: (point, stage) => { if (point === 'settled' && stage === 'extract') ac1.abort(); return false; },
      });
      expect(first.status).toBe('cancelled');
      const [work1] = await engine.executeRaw<{ state: string; reason: string | null }>('SELECT state,reason FROM gnosis_work WHERE page_id=$1', [pageId]);
      expect(work1).toEqual({ state: 'pending', reason: null });
      const [att1] = await engine.executeRaw<{ state: string }>('SELECT state FROM gnosis_attempts WHERE stage=$1', ['extract']);
      expect(att1.state).toBe('replied');
      expect((await operatorStatus(engine, SCOPE)).budget.reserved).toBe(0);
      const sentBeforeResume = sent.length;
      const resumed = await tick({ reconcile: async ref => replies.get(ref) ?? null });
      expect(resumed.status).toBe('proposed');
      // Extract was reconciled without resending (only rewrite + rate sent).
      expect(sent.slice(sentBeforeResume).map(r => r.stage)).toEqual(['rewrite', 'rate']);

      // Cancel at proposed after commit returns proposed (exit_code 0), never lease_lost!
      await changeMode(engine, SOURCE, { action: 'revoke', slug: SLUG });
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: false, rate: false }), newIntent: true });
      await label(engine, SOURCE, SLUG);
      const ac2 = new AbortController();
      const second = await tick({
        recipe: { rewrite: false, rate: false },
        signal: ac2.signal,
        interrupt: point => { if (point === 'proposed') ac2.abort(); return false; },
      });
      expect(second.status).toBe('proposed');
      expect(second.summary.exit_code).toBe(0);
      expect(second.summary.degraded).toBe(false);
    });
  });

  test('specialist#21: at capacity=1, stageUpgrade -> annotate() retires stale pending upgrade so rebind() succeeds', async () => {
    await withGnosisBrain(async ({ engine, tick }) => {
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const offer = await previewUpgrade(engine, SCOPE, live[0].idea_id);
      const upId = await stageUpgrade(engine, SCOPE, live[0].idea_id, offer.expect, crypto.randomUUID());
      const ann = await annotate(engine, SCOPE, attest(BODY));
      await annotate(engine, SCOPE, attest(BODY), { expect: ann.expect, requestId: crypto.randomUUID() });
      const [upRow] = await engine.executeRaw<{ state: string; reason: string | null }>('SELECT state,reason FROM gnosis_work WHERE id=$1', [upId]);
      expect(upRow).toEqual({ state: 'held', reason: 'stale_grant' });
      const rebindId = await rebind(engine, SCOPE, ann.expect, crypto.randomUUID());
      expect(rebindId).toBeTruthy();
    }, { capacity: 1 });
  });

  test('red-team#3: stale-target upgrade with sent attempt clears lease and settles/holds without leaking reserved', async () => {
    await withGnosisBrain(async ({ engine, pageId, sent, tick, advanceClock }) => {
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const targetId = live[0].idea_id;
      // Upgrade to gen 2 so gen 1 vs gen 2 differ, then restore gen 1 -> gen 3 while an upgrade on gen 2 is in-flight!
      const offer1 = await previewUpgrade(engine, SCOPE, targetId);
      const up1 = await stageUpgrade(engine, SCOPE, targetId, offer1.expect, crypto.randomUUID());
      expect((await tick()).status).toBe('proposed');
      const prev1 = await previewProposal(engine, SCOPE, up1, { [targetId]: targetId });
      await acceptPreview(engine, SCOPE, { work: up1 }, prev1.expect, crypto.randomUUID());
      // Restore gen 1 -> gen 3, stage upgrade on gen 3, interrupt at 'sending' (attempt='sent', reserved=1).
      const rest1 = await previewRestore(engine, SCOPE, 1);
      await acceptPreview(engine, SCOPE, { restore: 1 }, rest1.expect, crypto.randomUUID());
      const offer2 = await previewUpgrade(engine, SCOPE, targetId);
      const up2 = await stageUpgrade(engine, SCOPE, targetId, offer2.expect, crypto.randomUUID());
      expect((await tick({ interrupt: point => point === 'sending' })).status).toBe('interrupted');
      // Restore gen 2 -> gen 4 so up2's base_digest is now stale while attempt is 'sent' and reserved=1.
      const rest2 = await previewRestore(engine, SCOPE, 2);
      await acceptPreview(engine, SCOPE, { restore: 2 }, rest2.expect, crypto.randomUUID());
      advanceClock(31_000);
      // Without provider reply -> transitions to send_unknown with lease cleared and attempt='unknown' (abandonable!).
      expect((await tick()).status).toBe('send_unknown');
      const [up2Row] = await engine.executeRaw<{ state: string; reason: string | null; lease_token: string | null; lease_until: string | null }>(
        'SELECT state,reason,lease_token,lease_until FROM gnosis_work WHERE id=$1', [up2]);
      expect(up2Row).toEqual({ state: 'held', reason: 'send_unknown', lease_token: null, lease_until: null });
      const [att] = await engine.executeRaw<{ state: string; input_ref: string }>('SELECT state,input_ref FROM gnosis_attempts WHERE work_id=$1', [up2]);
      expect(att.state).toBe('unknown');
      const abPrev = await recoveryPreview(engine, SCOPE, att.input_ref, async () => null, 'abandon');
      expect(await resolveAttempt(engine, SCOPE, att.input_ref, async () => null, 'abandon', abPrev.expect, crypto.randomUUID())).toBe(up2);
      expect((await engine.executeRaw<{ reason: string }>('SELECT reason FROM gnosis_work WHERE id=$1', [up2]))[0].reason).toBe('abandoned');
      expect(sent.length).toBeGreaterThan(0);
    });
  });

  test('red-team#4: abandon resolves send_unknown across all 5 deadlocks (annotate, corrupt reply, page edit, expired grant, revoked/disabled)', async () => {
    // 1. Corrupt provider reply: reconcile fails invalid_response, abandon succeeds (while valid reply still refuses reconcile_first).
    await withGnosisBrain(async ({ engine, sent, tick }) => {
      let validReply: Reply | null = null;
      expect((await tick({
        send: async (req) => { sent.push(req); validReply = makeReply(req); throw new Error('lost'); },
      })).status).toBe('send_unknown');
      const ref = sent.at(-1)!.input_ref;
      // Valid reply on active grant still enforces reconcile_first!
      await expect(recoveryPreview(engine, SCOPE, ref, async () => validReply, 'abandon')).rejects.toThrow('reconcile_first');
      // Corrupt reply fails reconcile with invalid_response, so abandon MUST succeed instead of Catch-22!
      const corruptReply: Reply = { actual: routes.extract, raw: '{"broken":true' };
      const corruptLookup = async () => corruptReply;
      const recPrev = await recoveryPreview(engine, SCOPE, ref, corruptLookup, 'reconcile');
      await expect(resolveAttempt(engine, SCOPE, ref, corruptLookup, 'reconcile', recPrev.expect, crypto.randomUUID())).rejects.toThrow('invalid_json');
      const abPrev = await recoveryPreview(engine, SCOPE, ref, corruptLookup, 'abandon');
      await resolveAttempt(engine, SCOPE, ref, corruptLookup, 'abandon', abPrev.expect, crypto.randomUUID());
      expect((await engine.executeRaw<{ reason: string }>('SELECT reason FROM gnosis_work WHERE id=(SELECT work_id FROM gnosis_attempts WHERE input_ref=$1)', [ref]))[0].reason).toBe('abandoned');
    });

    // 2. Discard after annotate() rotates grant_pin -> abandon succeeds!
    await withGnosisBrain(async ({ engine, sent, tick, advanceClock }) => {
      expect((await tick({ interrupt: p => p === 'sending' })).status).toBe('interrupted');
      await label(engine, SOURCE, SLUG);
      advanceClock(31_000);
      expect((await tick()).status).toBe('send_unknown');
      const [att] = await engine.executeRaw<{ input_ref: string }>(`SELECT input_ref FROM gnosis_attempts WHERE state='unknown'`);
      const abPrev = await recoveryPreview(engine, SCOPE, att.input_ref, async () => null, 'abandon');
      await resolveAttempt(engine, SCOPE, att.input_ref, async () => null, 'abandon', abPrev.expect, crypto.randomUUID());
      expect(sent.length).toBe(0);
    });

    // 3. Page body edited while send_unknown -> abandon succeeds!
    await withGnosisBrain(async ({ engine, opCtx, sent, tick }) => {
      expect((await tick({ send: async req => { sent.push(req); throw new Error('lost'); } })).status).toBe('send_unknown');
      const ref = sent.at(-1)!.input_ref;
      const snap = await engine.readPageSnapshot(SLUG, { sourceId: SOURCE });
      await submitPageMutation({ ...opCtx, sourceId: SOURCE }, {
        operation: 'put_page',
        params: {
          slug: SLUG, source_id: SOURCE, request_id: crypto.randomUUID(), expected_revision: snap!.revision,
          content: `---\ntitle: Trail log\ntype: article\n---\n\n${BODY}\nClerk: Late addendum.`,
        },
      });
      const abPrev = await recoveryPreview(engine, SCOPE, ref, async () => null, 'abandon');
      await resolveAttempt(engine, SCOPE, ref, async () => null, 'abandon', abPrev.expect, crypto.randomUUID());
    });

    // 4. Grant expired while send_unknown -> abandon succeeds, and renewing grant succeeds while retaining reserved!
    await withGnosisBrain(async ({ engine, pageId, sent, tick }) => {
      expect((await tick({ send: async req => { sent.push(req); throw new Error('lost'); } })).status).toBe('send_unknown');
      const ref = sent.at(-1)!.input_ref;
      await engine.executeRaw(`UPDATE gnosis_grants SET expires_at=now()-interval '1 hour' WHERE page_id=$1`, [pageId]);
      const abPrev = await recoveryPreview(engine, SCOPE, ref, async () => null, 'abandon');
      await resolveAttempt(engine, SCOPE, ref, async () => null, 'abandon', abPrev.expect, crypto.randomUUID());
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: true, rate: true }, 50), newIntent: true });
      const [grant] = await engine.executeRaw<{ reserved: number; enabled: boolean }>('SELECT reserved,enabled FROM gnosis_grants WHERE page_id=$1', [pageId]);
      expect(grant).toEqual({ reserved: 1, enabled: true });
    });

    // 5. Grant revoked & profile disabled while send_unknown -> abandon succeeds!
    await withGnosisBrain(async ({ engine, sent, tick }) => {
      expect((await tick({ send: async req => { sent.push(req); throw new Error('lost'); } })).status).toBe('send_unknown');
      const ref = sent.at(-1)!.input_ref;
      await changeMode(engine, SOURCE, { action: 'revoke', slug: SLUG });
      await changeMode(engine, SOURCE, { action: 'disable' });
      const abPrev = await recoveryPreview(engine, SCOPE, ref, async () => null, 'abandon');
      await resolveAttempt(engine, SCOPE, ref, async () => null, 'abandon', abPrev.expect, crypto.randomUUID());
    });
  });

  test('red-team#6: Rust relationExists refuses all 13 gnosis_* tables and isSupportedGnosisEngine(rust) is false', async () => {
    expect(isSupportedGnosisEngine('pglite')).toBe(true);
    expect(isSupportedGnosisEngine('postgres')).toBe(true);
    expect(isSupportedGnosisEngine('rust')).toBe(false);
    for (const table of privateTables) {
      await expect(relationExists({} as never, table)).rejects.toThrow(`relation ${table} is not stored natively`);
    }
  });

  test('red-team#7: complete_zero followed by annotate() returns replay (exit_code 0), never stale_grant', async () => {
    await withGnosisBrain(async ({ engine, sent, tick }) => {
      const r1 = await tick({
        send: async (req) => { sent.push(req); return makeReply(req, { empty: true }); },
      });
      expect(r1.status).toBe('complete_zero');
      expect(r1.summary.degraded).toBe(false);
      expect(r1.summary.exit_code).toBe(0);
      await label(engine, SOURCE, SLUG);
      const r2 = await tick();
      expect(r2.status).toBe('replay');
      expect(r2.summary.degraded).toBe(false);
      expect(r2.summary.exit_code).toBe(0);
    });
  });

  test('red-team#8: historical held rows from revoked grants do not permanently degrade healthy accepted pages', async () => {
    await withGnosisBrain(async ({ engine, tick }) => {
      expect((await tick()).status).toBe('proposed');
      await changeMode(engine, SOURCE, { action: 'revoke', slug: SLUG });
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: true, rate: true }), newIntent: true });
      await label(engine, SOURCE, SLUG);
      expect((await tick()).status).toBe('proposed');
      await acceptLatestExtract(engine);
      const r = await tick();
      expect(r.status).toBe('replay');
      expect(r.summary.coverage.blocked).toBe(0);
      expect(r.summary.degraded).toBe(false);
      expect(r.summary.exit_code).toBe(0);
    });
  });

  test('red-team#10 & #11: verifyAttestation rejects speaker/role_at_event/null/missing-turns; boundedSet throws Hold', () => {
    const base = attest(BODY);
    const injected = structuredClone(base) as any;
    injected.metadata.speaker = { status: 'unknown', value: null, evil: 'injected' };
    expect(() => verifyAttestation(injected, BODY)).toThrow('invalid_record');
    const nullSpeaker = structuredClone(base) as any;
    nullSpeaker.metadata.speaker = null;
    expect(() => verifyAttestation(nullSpeaker, BODY)).toThrow('invalid_record');
    const roleInjected = structuredClone(base) as any;
    roleInjected.metadata.role_at_event = { status: 'unknown', value: null };
    expect(() => verifyAttestation(roleInjected, BODY)).toThrow('invalid_record');
    const missingTurns = { revision: base.revision, metadata: base.metadata } as any;
    expect(() => verifyAttestation(missingTurns, BODY)).toThrow('invalid_record');
    expect(() => verifyAttestation(null as any, BODY)).toThrow('invalid_record');

    expect(() => boundedSet([], [])).toThrow(Hold);
    try { boundedSet([], []); } catch (e) { expect(e).toBeInstanceOf(Hold); expect((e as Error).message).toBe('invalid_assignment'); }
    const fakeIdeas: Idea[] = Array.from({ length: 17 }, () => ({ idea_id: crypto.randomUUID() }) as Idea);
    try { boundedSet([], fakeIdeas); } catch (e) { expect(e).toBeInstanceOf(Hold); expect((e as Error).message).toBe('generation_overflow'); }
  });

  test('specialist#22 & red-team#12: reader_epoch triggers, immutability triggers, direct localReview verbs, and setCliExitVerdict', async () => {
    await withGnosisBrain(async ({ engine, pageId, sent, tick }) => {
      // reader_epoch triggers: gnosis_generation_heads.page_readers, gnosis_source_readers, gnosis_span_readers.
      const readReaderEpoch = async () => Number((await engine.executeRaw<{ e: string }>(
        'SELECT reader_epoch AS e FROM gnosis_generation_heads WHERE page_id=$1', [pageId]))[0].e);
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [SOURCE]);
      const e0 = await readReaderEpoch();
      await engine.executeRaw(`UPDATE gnosis_generation_heads SET page_readers=ARRAY['reader-a'] WHERE page_id=$1`, [pageId]);
      expect(await readReaderEpoch()).toBe(e0 + 1);
      await engine.executeRaw(`INSERT INTO gnosis_source_readers(incarnation,readers) VALUES($1,ARRAY['reader-b'])`, [srcRow.incarnation]);
      expect(await readReaderEpoch()).toBe(e0 + 2);
      await engine.executeRaw(
        `INSERT INTO gnosis_span_readers(page_id,revision,start_byte,end_byte,quote_hash,readers) VALUES($1,'rev-1',0,10,'qh',ARRAY['reader-c'])`,
        [pageId]);
      expect(await readReaderEpoch()).toBe(e0 + 3);

      // Immutability triggers: gnosis_immutable_annotation, gnosis_immutable_proposal, gnosis_immutable_action.
      await expect(engine.executeRaw(`UPDATE gnosis_annotations SET pin='tampered' WHERE page_id=$1`, [pageId]))
        .rejects.toThrow('Private decisions are immutable');
      expect((await tick()).status).toBe('proposed');
      const [job] = await reviewQueue(engine, SCOPE);
      const workId = String(job.id);
      await expect(engine.executeRaw(`UPDATE gnosis_work SET payload='[]'::jsonb WHERE id=$1`, [workId]))
        .rejects.toThrow('Private decisions are immutable');

      // Direct localReview verbs: review, explain, reject, accept/rebind/upgrade/restore/revoke/disable, malformed annotate.
      const revOut = await localReview(engine, ['review', '--source', SOURCE, '--slug', SLUG]);
      expect(revOut && 'generation' in revOut).toBe(true);
      const expOut = await localReview(engine, ['explain', '--source', SOURCE, '--slug', SLUG]);
      expect(expOut && 'code' in expOut).toBe(true);

      // Malformed annotate missing turns -> Hold('invalid_labels'), never TypeError/unexpected.
      await expect(localReview(engine, [
        'annotate', '--source', SOURCE, '--slug', SLUG,
        '--annotation', JSON.stringify({ revision: attest(BODY).revision, metadata: attest(BODY).metadata }),
      ])).rejects.toThrow(Hold);

      // Reject via localReview using show's expect (without permit-private).
      const shown = await localReview(engine, ['show', workId, '--source', SOURCE, '--slug', SLUG]) as { expect: string };
      const rejRes = await localReview(engine, ['reject', workId, '--source', SOURCE, '--slug', SLUG, '--expect', shown.expect, '--request-id', crypto.randomUUID()]);
      expect(rejRes).toEqual({ id: workId, status: 'rejected' });
      await expect(engine.executeRaw(`UPDATE gnosis_actions SET kind='tampered' WHERE page_id=$1`, [pageId]))
        .rejects.toThrow('Private decisions are immutable');

      // Re-extract, permit, accept, then exercise upgrade, rebind, restore, reconcile/abandon, revoke, disable via localReview.
      await changeMode(engine, SOURCE, { ...processing(SLUG, { rewrite: true, rate: true }), newIntent: true });
      await label(engine, SOURCE, SLUG);
      expect((await tick()).status).toBe('proposed');
      const { live } = await acceptLatestExtract(engine);
      const upPrev = await localReview(engine, ['upgrade', live[0].idea_id, '--source', SOURCE, '--slug', SLUG]) as { expect: string };
      const upStaged = await localReview(engine, ['upgrade', live[0].idea_id, '--source', SOURCE, '--slug', SLUG, '--expect', upPrev.expect, '--request-id', crypto.randomUUID()]);
      expect((upStaged as { status: string }).status).toBe('pending');
      expect((await tick({ send: async req => { sent.push(req); throw new Error('lost'); } })).status).toBe('send_unknown');
      const ref = sent.at(-1)!.input_ref;
      const abPrev = await localReview(engine, ['abandon', ref, '--source', SOURCE, '--slug', SLUG]) as { expect: string };
      const abDone = await localReview(engine, ['abandon', ref, '--source', SOURCE, '--slug', SLUG, '--expect', abPrev.expect, '--request-id', crypto.randomUUID()]);
      expect((abDone as { status: string }).status).toBe('abandoned');

      // rebind via localReview
      const newAnn = await localReview(engine, ['annotate', '--source', SOURCE, '--slug', SLUG, '--annotation', JSON.stringify(attest(BODY))]) as { expect: string };
      await localReview(engine, ['annotate', '--source', SOURCE, '--slug', SLUG, '--annotation', JSON.stringify(attest(BODY)), '--expect', newAnn.expect, '--request-id', crypto.randomUUID()]);
      const rebRes = await localReview(engine, ['rebind', '--source', SOURCE, '--slug', SLUG, '--expect', newAnn.expect, '--request-id', crypto.randomUUID()]);
      expect((rebRes as { status: string }).status).toBe('proposed');
      const rebPlan = await previewProposal(engine, SCOPE, (rebRes as { id: string }).id, Object.fromEntries(live.map(i => [i.idea_id, i.idea_id])));
      await acceptPreview(engine, SCOPE, { work: (rebRes as { id: string }).id }, rebPlan.expect, crypto.randomUUID());

      // restore via localReview
      const restPrev = await localReview(engine, ['restore', '1', '--source', SOURCE, '--slug', SLUG]) as { expect: string };
      expect(typeof restPrev.expect).toBe('string');

      // revoke and disable previews via localReview
      const revkPrev = await localReview(engine, ['revoke', '--source', SOURCE, '--slug', SLUG]) as { effects: string; expect: string };
      expect(revkPrev.effects).toBe('none');
      const disPrev = await localReview(engine, ['disable', '--source', SOURCE]) as { effects: string; expect: string };
      expect(disPrev.effects).toBe('none');

      // red-team#12: runGnosisCli sets CLI exit verdict to 1 and returns (does not call process.exit(1)).
      _resetCliExitVerdictForTests();
      const origErr = process.stderr.write;
      const origLog = console.log;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      console.log = () => {};
      try {
        await runGnosisCli(engine, ['annotate', '--source', SOURCE, '--slug', SLUG, '--annotation', '{"bad":true}', '--json']);
      } finally {
        process.stderr.write = origErr;
        console.log = origLog;
      }
      expect(currentExitCode()).toBe(1);
      _resetCliExitVerdictForTests();
    });
  });
});
