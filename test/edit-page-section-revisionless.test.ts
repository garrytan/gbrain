/**
 * GST-6468 PR 1a: bounded, idempotent, revision-less inline edit_page.section
 * (append/prepend) with multi-source source_id enforcement, isolated durable
 * 5-attempt conflict reprepare cap, segmented/backfill/ordinal-drift guards,
 * remote transcript-fence unquoting, CLI auto-UUID, git drift, and enforced
 * member checks across PGLite and real Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ALL_SOURCES, NO_SOURCES } from '../src/core/source-id.ts';
import { loadConfig, type GBrainConfig } from '../src/core/config.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { OperationError, provesNotAdmitted, type AuthInfo, type OperationContext } from '../src/core/ops/contract.ts';
import {
  CONFLICT_REPREPARE_ATTEMPTS_KEY,
  CONFLICT_REPREPARE_PENDING_ORIGIN,
  MAX_CONFLICT_REPREPARE_ATTEMPTS,
} from '../src/core/persistence/conflict-reprepare.ts';
import { finishUnpublishedFailure, publishMutation, recoverPublication } from '../src/core/persistence/coordinator.ts';
import { admitWrite, claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { hostIdFor, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { preparePageAdmission } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer, writeResponse } from '../src/core/persistence/service.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import { validateEditCliParams } from '../src/cli/edit-file-args.ts';
import { enforcedEditTouchesLabel } from '../src/cli/enforced-member.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { sourceNamedByCheckout } from '../src/core/persistence/unsourced-put-fork.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const fm = (title: string, extra = '') => `---\ntitle: ${title}\ntype: note\n${extra}---\n\n`;

async function callMcp(
  engine: BrainEngine,
  op: string,
  params: Record<string, unknown>,
  opts: {
    remote?: boolean;
    sourceId?: string;
    auth?: AuthInfo;
    localFederatedSourceIds?: string[];
    localSourceImplicit?: boolean;
    localSourceFromCheckout?: boolean;
  } = {},
) {
  const out = await dispatchToolCall(engine, op, { ...params }, {
    remote: opts.remote ?? true,
    transport: opts.auth ? 'http' : 'stdio',
    sourceId: opts.sourceId ?? 'default',
    ...(opts.auth ? { auth: opts.auth } : {}),
    ...(opts.localFederatedSourceIds ? { localFederatedSourceIds: opts.localFederatedSourceIds } : {}),
    ...(opts.localSourceImplicit !== undefined ? { localSourceImplicit: opts.localSourceImplicit } : {}),
    ...(opts.localSourceFromCheckout !== undefined ? { localSourceFromCheckout: opts.localSourceFromCheckout } : {}),
  });
  const text = out.content.map(c => c.text).join('\n');
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text); } catch { /* prose */ }
  return { isError: out.isError === true, text, json };
}

for (const kind of testBackends()) {
  describe(`GST-6468 PR 1a inline revision-less edit_page.section (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const config: GBrainConfig = loadConfig() ?? ({ engine: kind } as GBrainConfig);

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 8));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite' } as never);
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await engine.setConfig('schema_pack', 'gbrain-base');
      await registerLocalWriter(engine, 'cli');
      await registerLocalWriter(engine, 'stdio');
    }, 120_000);

    afterAll(async () => {
      await close?.();
    });

    test('10-writer concurrent inline section appends/prepends + create_if_missing + replay + DB-only timeline preserved', async () => {
      const slug = `notes/handoff-${kind}-${randomUUID().slice(0, 8)}`;
      const seed = await callMcp(engine, 'put_page', {
        slug,
        content: fm('Shared Handoff') + '# Shared Handoff\n\n## Status\n\n- Initial status\n\n## Risks\n\n- Initial risk\n',
        request_id: randomUUID(),
      }, { remote: false });
      expect(seed.isError).toBe(false);

      // Seed a structured timeline entry (DB-backed) to prove writer='preserving' keeps it intact.
      const tl = await callMcp(engine, 'add_timeline_entry', {
        slug,
        date: '2026-12-10',
        summary: 'Kickoff milestone recorded',
        request_id: randomUUID(),
      }, { remote: false });
      expect(tl.isError).toBe(false);

      const writes = [
        { reqId: randomUUID(), heading: 'Status', mode: 'append', marker: 'STATUS-A1' },
        { reqId: randomUUID(), heading: 'Status', mode: 'append', marker: 'STATUS-A2' },
        { reqId: randomUUID(), heading: 'Status', mode: 'append', marker: 'STATUS-A3' },
        { reqId: randomUUID(), heading: 'Status', mode: 'prepend', marker: 'STATUS-P1' },
        { reqId: randomUUID(), heading: 'Risks', mode: 'append', marker: 'RISK-B1' },
        { reqId: randomUUID(), heading: 'Risks', mode: 'append', marker: 'RISK-B2' },
        { reqId: randomUUID(), heading: 'Risks', mode: 'append', marker: 'RISK-B3' },
        { reqId: randomUUID(), heading: 'Compliance', mode: 'append', marker: 'COMP-C1', create_if_missing: true },
        { reqId: randomUUID(), heading: 'Compliance', mode: 'append', marker: 'COMP-C2', create_if_missing: true },
        { reqId: randomUUID(), heading: 'Compliance', mode: 'prepend', marker: 'COMP-C3', create_if_missing: true },
      ] as const;

      const results = await Promise.all(
        writes.map(w => callMcp(engine, 'edit_page', {
          slug,
          request_id: w.reqId,
          section: {
            heading: w.heading,
            mode: w.mode,
            content: `- ${w.marker}`,
            ...('create_if_missing' in w ? { create_if_missing: w.create_if_missing } : {}),
          },
        }, { remote: true })),
      );

      for (const [i, res] of results.entries()) {
        expect({ i, isError: res.isError, text: res.text }).toMatchObject({ i, isError: false });
      }

      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      expect(snap).not.toBeNull();
      const truth = snap!.page.compiled_truth;
      for (const w of writes) {
        expect(truth).toContain(`- ${w.marker}`);
      }
      // Exactly one ## Compliance heading (no duplicate creation under concurrent create_if_missing).
      expect((truth.match(/^## Compliance$/gm) ?? []).length).toBe(1);
      // DB-backed timeline row survived (writer='preserving').
      const tlRows = await engine.executeRaw<{ summary: string }>(
        'SELECT summary FROM timeline_entries WHERE page_id = $1',
        [snap!.page.id],
      );
      expect(tlRows.some(r => r.summary === 'Kickoff milestone recorded')).toBe(true);

      // Replay committed request_id with identical payload -> idempotent, zero duplicate line.
      const replay = await callMcp(engine, 'edit_page', {
        slug,
        request_id: writes[0].reqId,
        section: { heading: writes[0].heading, mode: writes[0].mode, content: `- ${writes[0].marker}` },
      }, { remote: true });
      expect(replay.isError).toBe(false);
      const afterReplay = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      expect(afterReplay!.page.compiled_truth.split(writes[0].marker).length - 1).toBe(1);

      // Replay same request_id with different content -> idempotency_conflict.
      const badReplay = await callMcp(engine, 'edit_page', {
        slug,
        request_id: writes[0].reqId,
        section: { heading: writes[0].heading, mode: writes[0].mode, content: '- DIFFERENT-LINE' },
      }, { remote: true });
      expect(badReplay.isError).toBe(true);
      expect(badReplay.json.code).toBe('idempotency_conflict');
    }, 60_000);

    test('precondition matrix: missing expected_revision refused on edits/replace/occurrence/force; missing MCP request_id refused before auto-UUID', async () => {
      const slug = `notes/precond-${kind}-${randomUUID().slice(0, 8)}`;
      const seed = await callMcp(engine, 'put_page', {
        slug,
        content: fm('Precond') + '## Notes\n\nFirst\n\n## Notes\n\nSecond\n',
        request_id: randomUUID(),
      }, { remote: false });
      expect(seed.isError).toBe(false);

      // edits without expected_revision -> invalid_params
      const noRevEdits = await callMcp(engine, 'edit_page', {
        slug,
        request_id: randomUUID(),
        edits: [{ old_text: 'First', new_text: 'First!' }],
      }, { remote: true });
      expect(noRevEdits.isError).toBe(true);
      expect(noRevEdits.json.code).toBe('invalid_params');

      // section.mode: replace without expected_revision -> invalid_params
      const noRevReplace = await callMcp(engine, 'edit_page', {
        slug,
        request_id: randomUUID(),
        section: { heading: 'Notes', mode: 'replace', content: 'Replaced' },
      }, { remote: true });
      expect(noRevReplace.isError).toBe(true);
      expect(noRevReplace.json.code).toBe('invalid_params');

      // section.occurrence without expected_revision -> invalid_params
      const noRevOcc = await callMcp(engine, 'edit_page', {
        slug,
        request_id: randomUUID(),
        section: { heading: 'Notes', mode: 'append', content: '- item', occurrence: 2 },
      }, { remote: true });
      expect(noRevOcc.isError).toBe(true);
      expect(noRevOcc.json.code).toBe('invalid_params');

      // force: true rejected on edit_page
      const withForce = await callMcp(engine, 'edit_page', {
        slug,
        force: true,
        request_id: randomUUID(),
        section: { heading: 'Notes', mode: 'append', content: '- forced' },
      }, { remote: true });
      expect(withForce.isError).toBe(true);
      expect(withForce.json.code).toBe('invalid_params');

      // MCP revision-less without request_id -> invalid_params BEFORE auto-UUID
      const missingReqId = await callMcp(engine, 'edit_page', {
        slug,
        section: { heading: 'Notes', mode: 'append', content: '- no id' },
      }, { remote: true });
      expect(missingReqId.isError).toBe(true);
      expect(missingReqId.json.code).toBe('invalid_params');
      expect(missingReqId.text).toContain('request_id');

      // Malformed request_id on revision-less edit_page MUST NOT say "Omit request_id"
      const badReqId = await callMcp(engine, 'edit_page', {
        slug,
        request_id: 'bad id with spaces',
        section: { heading: 'Notes', mode: 'append', content: '- bad id' },
      }, { remote: true });
      expect(badReqId.isError).toBe(true);
      expect(badReqId.json.code).toBe('invalid_params');
      expect(badReqId.text).not.toContain('Omit request_id');

      // Duplicate heading without occurrence -> edit_ambiguous_match (never reprepared)
      const dupReqId = randomUUID();
      const dup = await callMcp(engine, 'edit_page', {
        slug,
        request_id: dupReqId,
        section: { heading: 'Notes', mode: 'append', content: '- dup' },
      }, { remote: true });
      expect(dup.isError).toBe(true);
      expect(dup.json.code).toBe('edit_ambiguous_match');

      // Ordinal drift: occurrence: 2 WITH expected_revision fails with revision_conflict if earlier duplicate inserted
      const beforeOcc = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      const revBefore = beforeOcc!.revision;
      const insertEarlier = await callMcp(engine, 'edit_page', {
        slug,
        expected_revision: revBefore,
        request_id: randomUUID(),
        edits: [{ old_text: '## Notes\n\nFirst', new_text: '## Notes\n\nZero\n\n## Notes\n\nFirst' }],
      }, { remote: true });
      expect(insertEarlier.isError).toBe(false);
      const staleOcc = await callMcp(engine, 'edit_page', {
        slug,
        expected_revision: revBefore,
        request_id: randomUUID(),
        section: { heading: 'Notes', mode: 'append', content: '- ordinal drift', occurrence: 2 },
      }, { remote: true });
      expect(staleOcc.isError).toBe(true);
      expect(staleOcc.json.code).toBe('revision_conflict');

      // Explicit expected_revision on section.append stays strict OCC (stale fails on attempt 1, never reprepares)
      const staleAppend = await callMcp(engine, 'edit_page', {
        slug,
        expected_revision: revBefore,
        request_id: randomUUID(),
        section: { heading: 'Notes', mode: 'append', content: '- stale', occurrence: 1 },
      }, { remote: true });
      expect(staleAppend.isError).toBe(true);
      expect(staleAppend.json.code).toBe('revision_conflict');
    }, 30_000);

    test('isolated durable 5-attempt conflict cap across Path A (unpublished) & Path B (filesystem recovery), mixed deadline budget, replay, and fresh retry', async () => {
      const slug = `notes/conflict-cap-${kind}-${randomUUID().slice(0, 8)}`;
      const workDir = mkdtempSync(join(tmpdir(), 'gbrain-pr1a-cap-'));
      const sourceId = `cap-${randomUUID().slice(0, 8)}`;
      try {
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{"federated": false}'::jsonb)`,
          [sourceId, workDir],
        );
        const hostId = hostIdFor(engine);
        await claimWorktree(engine, sourceId, workDir, hostId, undefined, { automatic: true });

        const seed = await callMcp(engine, 'put_page', {
          slug,
          source_id: sourceId,
          content: fm('Cap Page') + '## Log\n\n- Start\n',
          request_id: randomUUID(),
        }, { remote: false, sourceId });
        expect(seed.isError).toBe(false);
        await disposePersistenceConsumer(engine);

        const reqId = randomUUID();
        const noopLogger = { info() {}, warn() {}, error() {} };
        const opCtx: OperationContext = { engine, config, remote: true, sourceId, logger: noopLogger, dryRun: false };
        const pre = await preparePageAdmission(opCtx, {
          operation: 'edit_page',
          params: {
            slug,
            source_id: sourceId,
            request_id: reqId,
            [CONFLICT_REPREPARE_ATTEMPTS_KEY]: 999, // forged key must be stripped!
            section: { heading: 'Log', mode: 'append', content: '- Contended line' },
          },
        });
        expect(pre.prior).toBeUndefined();
        const admitted = await admitWrite(engine, pre.admission!);
        expect(admitted.intent?.[CONFLICT_REPREPARE_ATTEMPTS_KEY]).toBeUndefined();

        // Seed preparation_attempts = 1 to verify isolation from deadline budget (limit 2).
        await engine.executeRaw(
          `UPDATE persistence_requests SET preparation_attempts = 1 WHERE id = $1::uuid AND set_config('gbrain.persistence_protocol','2',true)='2'`,
          [admitted.id],
        );

        const forceNow = async () => {
          await engine.executeRaw(
            `UPDATE persistence_requests SET next_attempt_at = now() - interval '1 second' WHERE id = $1::uuid AND set_config('gbrain.persistence_protocol','2',true)='2'`,
            [admitted.id],
          );
        };

        // Attempt 1 & 2: Path A (finishUnpublishedFailure, recovery === null)
        for (const expectedCount of [1, 2]) {
          await forceNow();
          const claimed = await claimNextWrite(engine, hostId, 30_000);
          expect(claimed?.id).toBe(admitted.id);
          const after = await finishUnpublishedFailure(
            engine,
            claimed!,
            new OperationError('revision_conflict', 'The page changed during preparation.', 'Retry.'),
            'publication',
          );
          expect(after.state).toBe('queued');
          expect(after.blocked_reason).toBe('revision_changed_repreparing');
          expect(Number(after.intent?.[CONFLICT_REPREPARE_ATTEMPTS_KEY])).toBe(expectedCount);
          expect(after.next_attempt_at).not.toBeNull();
          expect(after.preparation_attempts).toBe(1); // deadline counter untouched!
        }

        // Attempt 3: Path B (filesystem-backed publishMutation -> revision_conflict -> markRecovering -> recoverPublication)
        await forceNow();
        const claimed3 = await claimNextWrite(engine, hostId, 30_000);
        expect(claimed3?.id).toBe(admitted.id);
        const prepared3 = await preparePageMutation(engine, claimed3!, config);
        // Simulate concurrent writer moving knowledge_revision between prepare and publish!
        await engine.executeRaw(
          `UPDATE pages SET knowledge_revision = $1::uuid WHERE source_id = $2 AND slug = $3`,
          [randomUUID(), sourceId, slug],
        );
        const after3 = await publishMutation(engine, claimed3!, prepared3, hostId);
        expect(after3.state).toBe('queued');
        expect(after3.blocked_reason).toBe('revision_changed_repreparing');
        expect(after3.recovery).toBeNull();
        expect(Number(after3.intent?.[CONFLICT_REPREPARE_ATTEMPTS_KEY])).toBe(3);
        expect(after3.next_attempt_at).not.toBeNull();
        expect(after3.preparation_attempts).toBe(1);

        // Attempt 4: Crash-resumed Path B! Simulate a process crash right after markRecovering persists CONFLICT_REPREPARE_PENDING_ORIGIN (before inline recoverPublication runs), then resume via recoverPublication(engine, id, hostId) with NO terminalError!
        await forceNow();
        const claimed4 = await claimNextWrite(engine, hostId, 30_000);
        expect(claimed4?.id).toBe(admitted.id);
        const filePath = join(workDir, `${slug}.md`);
        const baselineBytes = readFileSync(filePath, 'utf8');
        const prepared4 = await preparePageMutation(engine, claimed4!, config);
        await engine.executeRaw(
          `UPDATE pages SET knowledge_revision = $1::uuid WHERE source_id = $2 AND slug = $3`,
          [randomUUID(), sourceId, slug],
        );
        let crashArmed = false;
        let crashedInlineRecovery = false;
        const crashAfterMarkRecovering = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop === 'publicationJournalStore') {
              return async () => {
                const store = await target.publicationJournalStore();
                return new Proxy(store, {
                  get(sTarget, sProp, sReceiver) {
                    if (sProp === 'markRecovering') {
                      return async (...args: unknown[]) => {
                        const res = await (sTarget.markRecovering as (...a: unknown[]) => Promise<unknown>)(...args);
                        crashArmed = true;
                        return res;
                      };
                    }
                    const sv = Reflect.get(sTarget, sProp, sReceiver);
                    return typeof sv === 'function' ? sv.bind(sTarget) : sv;
                  },
                });
              };
            }
            if (prop === 'readWriteRequestById') {
              return (...args: unknown[]) => {
                if (crashArmed && !crashedInlineRecovery) {
                  crashedInlineRecovery = true;
                  return Promise.reject(new Error('simulated_crash_before_inline_recovery'));
                }
                return (target.readWriteRequestById as (...a: unknown[]) => Promise<unknown>)(...args);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        const midCrash = await publishMutation(crashAfterMarkRecovering, claimed4!, prepared4, hostId);
        expect(crashedInlineRecovery).toBe(true);
        expect(midCrash.state).toBe('recovering');
        expect(midCrash.recovery).not.toBeNull();
        expect(midCrash.error_detail).toMatchObject({ origin: CONFLICT_REPREPARE_PENDING_ORIGIN });
        // Now resume on a fresh recovery pass (no in-memory terminalError!)
        const after4 = await recoverPublication(engine, admitted.id, hostId);
        expect(after4.state).toBe('queued');
        expect(after4.blocked_reason).toBe('revision_changed_repreparing');
        expect(after4.recovery).toBeNull();
        expect(Number(after4.intent?.[CONFLICT_REPREPARE_ATTEMPTS_KEY])).toBe(4);
        expect(after4.next_attempt_at).not.toBeNull();
        expect(after4.preparation_attempts).toBe(1);
        expect(readFileSync(filePath, 'utf8')).toBe(baselineBytes);

        // Attempt 5: Path B terminal exhaustion at MAX_CONFLICT_REPREPARE_ATTEMPTS
        await forceNow();
        const claimed5 = await claimNextWrite(engine, hostId, 30_000);
        expect(claimed5?.id).toBe(admitted.id);
        const prepared5 = await preparePageMutation(engine, claimed5!, config);
        await engine.executeRaw(
          `UPDATE pages SET knowledge_revision = $1::uuid WHERE source_id = $2 AND slug = $3`,
          [randomUUID(), sourceId, slug],
        );
        const terminal = await publishMutation(engine, claimed5!, prepared5, hostId);
        expect(terminal.state).toBe('conflict');
        expect(terminal.error_code).toBe('revision_conflict');
        expect(terminal.recovery).toBeNull();
        expect(terminal.error_detail).toMatchObject({
          origin: 'conflict_reprepare_exhausted',
          attempts: MAX_CONFLICT_REPREPARE_ATTEMPTS,
          limit: MAX_CONFLICT_REPREPARE_ATTEMPTS,
        });
        const retryMs = Number((terminal.error_detail as { retry_after_ms?: unknown }).retry_after_ms);
        // gstack-timing-ok: contract asserts error_detail.retry_after_ms is clamped to jitter bounds [10, 500] ms
        expect(retryMs).toBeGreaterThanOrEqual(10);
        // gstack-timing-ok: contract asserts error_detail.retry_after_ms is clamped to jitter bounds [10, 500] ms
        expect(retryMs).toBeLessThanOrEqual(500);
        expect(terminal.preparation_attempts).toBe(1);

        // Remote MCP get_write_request polling (after write_pending) surfaces bounded exhaustion metadata & retry delay without leaking raw error_detail
        const polled = await callMcp(engine, 'get_write_request', { request_id: reqId }, { remote: true, sourceId });
        expect(polled.isError).toBe(false);
        expect(polled.json.state).toBe('conflict');
        expect(polled.json.error_detail).toBeUndefined();
        expect(polled.json.retry_after_ms).toBeNull();
        expect(polled.json.conflict_reprepare).toMatchObject({ attempts: MAX_CONFLICT_REPREPARE_ATTEMPTS, limit: MAX_CONFLICT_REPREPARE_ATTEMPTS, retry_after_ms: retryMs });
        expect(String(polled.json.suggestion)).toContain('new request_id');
        expect((polled.json.diagnosis as { code?: string })?.code).toBe('revision_conflict');
        const diagWhy = String(((polled.json.diagnosis as { fix?: { why?: string } })?.fix?.why) ?? '');
        expect(diagWhy).toContain(`all ${MAX_CONFLICT_REPREPARE_ATTEMPTS} reprepare attempts`);
        expect(diagWhy).toContain('new request_id');

        // Verify service.ts writeResponse reconstructs honest admitted/failed revision_conflict (NOT not_admitted!)
        let thrown: OperationError | null = null;
        try { writeResponse(terminal); } catch (e) { thrown = e as OperationError; }
        expect(thrown).toBeInstanceOf(OperationError);
        expect(thrown!.code).toBe('revision_conflict');
        expect(provesNotAdmitted(thrown)).toBe(false);
        expect(thrown!.detail).toContain('attempt_count=5');
        expect(thrown!.suggestion).toContain('get_write_request');
        expect(thrown!.suggestion).toContain('new request_id');
        expect(thrown!.fix?.mcp?.tool).toBe('get_write_request');

        // Replay of exhausted request_id returns the terminal conflict receipt without re-running.
        const replay = await callMcp(engine, 'edit_page', {
          slug,
          source_id: sourceId,
          request_id: reqId,
          section: { heading: 'Log', mode: 'append', content: '- Contended line' },
        }, { remote: true, sourceId });
        expect(replay.isError).toBe(true);
        expect(replay.json.code).toBe('revision_conflict');
        expect(replay.json.not_admitted).toBeUndefined();

        // Fresh request_id succeeds cleanly.
        const fresh = await callMcp(engine, 'edit_page', {
          slug,
          source_id: sourceId,
          request_id: randomUUID(),
          section: { heading: 'Log', mode: 'append', content: '- Fresh line' },
        }, { remote: true, sourceId });
        expect(fresh.isError).toBe(false);
        const snap = await engine.readPageSnapshot(slug, { sourceId });
        expect(snap!.page.compiled_truth).toContain('- Fresh line');
        expect(snap!.page.compiled_truth).not.toContain('- Contended line');
        expect(readFileSync(join(workDir, `${slug}.md`), 'utf8')).toContain('- Fresh line');

        // Non-conflict error (edit_no_match) NEVER reprepares (attempt 1 terminal, counter stays 0).
        const missReqId = randomUUID();
        const miss = await callMcp(engine, 'edit_page', {
          slug,
          source_id: sourceId,
          request_id: missReqId,
          section: { heading: 'Nonexistent Section', mode: 'append', content: '- nope' },
        }, { remote: true, sourceId });
        expect(miss.isError).toBe(true);
        expect(miss.json.code).toBe('edit_no_match');
      } finally {
        await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [sourceId]);
        rmSync(workDir, { recursive: true, force: true });
      }
    }, 60_000);

    test('multi-source twin-slug protection: omitted source_id refused across OAuth, federated stdio, and local multi-source; explicit source_id targets only intended twin', async () => {
      const twinSlug = `notes/twin-${kind}-${randomUUID().slice(0, 8)}`;
      const otherSource = `team-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb)`,
        [otherSource],
      );
      try {
        const s1 = await callMcp(engine, 'put_page', {
          slug: twinSlug,
          source_id: 'default',
          content: fm('Twin Default') + '## Status\n\n- Default origin\n',
          request_id: randomUUID(),
        }, { remote: false, sourceId: 'default' });
        expect(s1.isError).toBe(false);

        const s2 = await callMcp(engine, 'put_page', {
          slug: twinSlug,
          source_id: otherSource,
          content: fm('Twin Team') + '## Status\n\n- Team origin\n',
          request_id: randomUUID(),
        }, { remote: false, sourceId: otherSource });
        expect(s2.isError).toBe(false);

        // 1. Remote OAuth multi-source grant omitting source_id -> invalid_params
        const oauthAuth: AuthInfo = {
          token: 'test-token',
          clientId: 'client-a',
          scopes: ['read', 'write'],
          sourceId: 'default',
          allowedSources: ['default', otherSource],
          hasSourceGrant: true,
        };
        const oauthMissing = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Unscoped OAuth' },
        }, { remote: true, sourceId: 'default', auth: oauthAuth });
        expect(oauthMissing.isError).toBe(true);
        expect(oauthMissing.json.code).toBe('invalid_params');
        expect(oauthMissing.text).toContain('source_id');

        const implicitWrite = { ...oauthAuth, sourceId: undefined, allowedSources: [otherSource] };
        const beforeDefault = await engine.readPageSnapshot(twinSlug, { sourceId: 'default' });
        const beforeTeam = await engine.readPageSnapshot(twinSlug, { sourceId: otherSource });
        const appendUnscoped = (auth: AuthInfo, sourceId = 'default') => callMcp(engine, 'edit_page', {
          slug: twinSlug, request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Wrong twin' },
        }, { sourceId, auth });
        for (const sourceId of [NO_SOURCES, ALL_SOURCES]) {
          expect((await appendUnscoped({ ...oauthAuth, sourceId, allowedSources: [] }, sourceId)).isError).toBe(true);
        }
        const implicitMissing = await appendUnscoped(implicitWrite);
        const afterDefault = await engine.readPageSnapshot(twinSlug, { sourceId: 'default' });
        const afterTeam = await engine.readPageSnapshot(twinSlug, { sourceId: otherSource });
        expect({ code: implicitMissing.json.code, body: afterDefault!.page.compiled_truth, revision: afterDefault!.revision })
          .toEqual({ code: 'invalid_params', body: beforeDefault!.page.compiled_truth, revision: beforeDefault!.revision });
        expect(implicitMissing.text).toContain('source_id');
        expect(afterTeam!.revision).toBe(beforeTeam!.revision);
        const implicitSingle = await callMcp(engine, 'edit_page', {
          slug: twinSlug, request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Same source' },
        }, { sourceId: 'default', auth: { ...implicitWrite, allowedSources: ['default'] } });
        expect(implicitSingle.isError).toBe(false);

        // 2. Remote stdio federated omitting source_id -> invalid_params
        const stdioMissing = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Unscoped stdio' },
        }, { remote: true, sourceId: 'default', localFederatedSourceIds: ['default', otherSource] });
        expect(stdioMissing.isError).toBe(true);
        expect(stdioMissing.json.code).toBe('invalid_params');

        // 3a. Local CLI unsourced (outside checkout, localSourceImplicit: true) on multi-source brain -> invalid_params
        const localMissing = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Unscoped local' },
        }, { remote: false, sourceId: 'default', localSourceImplicit: true });
        expect(localMissing.isError).toBe(true);
        expect(localMissing.json.code).toBe('invalid_params');

        // 3b. Local CLI with explicit --source flag (makeContext/provider omit localSourceImplicit) succeeds on multi-source brain even when localFederatedSourceIds has multiple entries
        const localFlag = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Explicit CLI flag line' },
        }, { remote: false, sourceId: otherSource, localFederatedSourceIds: ['default', otherSource] });
        expect(localFlag.isError).toBe(false);

        // 3c. Local CLI inside source checkout (localSourceImplicit: true, localSourceFromCheckout: true) succeeds cleanly
        const localCheckout = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Local checkout line' },
        }, { remote: false, sourceId: otherSource, localSourceImplicit: true, localSourceFromCheckout: true });
        expect(localCheckout.isError).toBe(false);

        // 3d. Direct gbrain call handleToolCall path threads localSourceImplicit and refuses unqualified multi-source revision-less edit
        let callErr: unknown;
        try {
          await handleToolCall(engine, 'edit_page', {
            slug: twinSlug,
            request_id: randomUUID(),
            section: { heading: 'Status', mode: 'append', content: '- Unqualified gbrain call' },
          }, { sourceId: 'default', localFederatedSourceIds: ['default', otherSource], localSourceImplicit: true });
        } catch (err) { callErr = err; }
        expect(callErr).toBeInstanceOf(OperationError);
        expect((callErr as OperationError).code).toBe('invalid_params');

        // 3e. Split OAuth grant (reads 'default', writes otherSource) MUST refuse omitted source_id so it cannot silently append to otherSource
        const splitOauth: AuthInfo = {
          token: 'test-split',
          clientId: 'client-split',
          scopes: ['read', 'write'],
          sourceId: otherSource,
          allowedSources: ['default'],
          hasSourceGrant: true,
        };
        const splitMissing = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Split grant leak' },
        }, { remote: true, sourceId: otherSource, auth: splitOauth });
        expect(splitMissing.isError).toBe(true);
        expect(splitMissing.json.code).toBe('invalid_params');

        // 4. Single-source OAuth token CAN omit source_id (even on a multi-source brain!)
        const singleOauth: AuthInfo = {
          token: 'test-single',
          clientId: 'client-b',
          scopes: ['read', 'write'],
          sourceId: otherSource,
          allowedSources: [otherSource],
          hasSourceGrant: true,
        };
        const singleOk = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Single-grant line' },
        }, { remote: true, sourceId: otherSource, auth: singleOauth });
        expect(singleOk.isError).toBe(false);

        // 5. Explicit source_id updates ONLY the intended twin
        const explicitOk = await callMcp(engine, 'edit_page', {
          slug: twinSlug,
          source_id: otherSource,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Explicit team line' },
        }, { remote: true, sourceId: otherSource, localFederatedSourceIds: ['default', otherSource] });
        expect(explicitOk.isError).toBe(false);

        const defaultSnap = await engine.readPageSnapshot(twinSlug, { sourceId: 'default' });
        const teamSnap = await engine.readPageSnapshot(twinSlug, { sourceId: otherSource });
        expect(defaultSnap!.page.compiled_truth).not.toContain('Explicit team line');
        expect(defaultSnap!.page.compiled_truth).not.toContain('Single-grant line');
        expect(defaultSnap!.page.compiled_truth).not.toContain('Explicit CLI flag line');
        expect(defaultSnap!.page.compiled_truth).not.toContain('Local checkout line');
        expect(defaultSnap!.page.compiled_truth).not.toContain('Unqualified gbrain call');
        expect(teamSnap!.page.compiled_truth).toContain('- Explicit team line');
        expect(teamSnap!.page.compiled_truth).toContain('- Single-grant line');
        expect(teamSnap!.page.compiled_truth).toContain('- Explicit CLI flag line');
        expect(teamSnap!.page.compiled_truth).toContain('- Local checkout line');
        expect(teamSnap!.page.compiled_truth).not.toContain('Split grant leak');
      } finally {
        await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [otherSource]);
      }
    }, 30_000);

    test('mid-flight segmented (>1 MiB) promotion guard, admission segmented guard, and REVISION_BACKFILL_PENDING', async () => {
      const slug = `notes/midflight-${kind}-${randomUUID().slice(0, 8)}`;
      const seed = await callMcp(engine, 'put_page', {
        slug,
        content: fm('Midflight') + '## Notes\n\n- Small body\n',
        request_id: randomUUID(),
      }, { remote: false });
      expect(seed.isError).toBe(false);
      await disposePersistenceConsumer(engine);

      // 1. Mid-flight segmented promotion: admit while inline, flip body_storage='segmented' before prepare.
      const hostId = hostIdFor(engine);
      const pre = await preparePageAdmission({ engine, config, remote: true, sourceId: 'default', logger: { info() {}, warn() {}, error() {} }, dryRun: false }, {
        operation: 'edit_page',
        params: {
          slug,
          request_id: randomUUID(),
          section: { heading: 'Notes', mode: 'append', content: '- After growth' },
        },
      });
      const admitted = await admitWrite(engine, pre.admission!);
      const [savedInline] = await engine.executeRaw<{ compiled_truth: string; timeline: string; knowledge_revision: string }>(
        `SELECT compiled_truth, timeline, knowledge_revision::text AS knowledge_revision FROM pages WHERE source_id = 'default' AND slug = $1`,
        [slug],
      );
      await engine.executeRaw(
        `UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 2000000 WHERE source_id = 'default' AND slug = $1`,
        [slug],
      );
      try {
        // Admission-time segmented guard
        const admitRefused = await callMcp(engine, 'edit_page', {
          slug,
          request_id: randomUUID(),
          section: { heading: 'Notes', mode: 'append', content: '- Should refuse at admission' },
        }, { remote: true });
        expect(admitRefused.isError).toBe(true);
        expect(admitRefused.json.code).toBe('invalid_params');
        expect(admitRefused.text).toContain('expected_revision');

        // Prepare-time mid-flight guard
        const claimed = await claimNextWrite(engine, hostId, 30_000);
        expect(claimed?.id).toBe(admitted.id);
        let prepErr: unknown;
        try {
          await preparePageMutation(engine, claimed!, config);
        } catch (err) {
          prepErr = err;
        }
        expect(prepErr).toBeInstanceOf(OperationError);
        expect((prepErr as OperationError).code).toBe('invalid_params');
        const finished = await finishUnpublishedFailure(engine, claimed!, prepErr, 'preparation');
        expect(finished.state).toBe('failed');
        expect(finished.error_code).toBe('invalid_params');
        expect(finished.intent?.[CONFLICT_REPREPARE_ATTEMPTS_KEY]).toBeUndefined();
      } finally {
        await engine.executeRaw(
          `UPDATE pages SET body_storage = 'inline', compiled_truth = $2, timeline = $3, body_bytes = 64 WHERE source_id = 'default' AND slug = $1`,
          [slug, savedInline!.compiled_truth, savedInline!.timeline],
        );
      }

      // 2. REVISION_BACKFILL_PENDING refused (never bypassed by revision-less path)
      await engine.executeRaw(`ALTER TABLE pages DISABLE TRIGGER pages_projection_queue`);
      await engine.executeRaw(`ALTER TABLE pages ALTER COLUMN knowledge_revision DROP NOT NULL`);
      await engine.executeRaw(
        `UPDATE pages SET knowledge_revision = NULL WHERE source_id = 'default' AND slug = $1`,
        [slug],
      );
      try {
        const bf = await callMcp(engine, 'edit_page', {
          slug,
          request_id: randomUUID(),
          section: { heading: 'Notes', mode: 'append', content: '- During backfill' },
        }, { remote: true });
        expect(bf.isError).toBe(true);
        expect(bf.json.code).toBe('revision_backfill_pending');
      } finally {
        await engine.executeRaw(
          `UPDATE pages SET knowledge_revision = $2::uuid WHERE source_id = 'default' AND slug = $1`,
          [slug, savedInline!.knowledge_revision],
        );
        await engine.executeRaw(`ALTER TABLE pages ALTER COLUMN knowledge_revision SET NOT NULL`);
        await engine.executeRaw(`ALTER TABLE pages ENABLE TRIGGER pages_projection_queue`);
      }
    }, 30_000);

    test('remote transcript-fence unquoting on edit_page.section preserves callerIntent replay digest', async () => {
      const slug = `meetings/quoted-${kind}-${randomUUID().slice(0, 8)}`;
      const seed = await callMcp(engine, 'put_page', {
        slug,
        content: `---\ntitle: Team Sync\ntype: meeting\n---\n\n## Decisions\n\n- Initial decision\n`,
        request_id: randomUUID(),
      }, { remote: false });
      expect(seed.isError).toBe(false);

      const reqId = randomUUID();
      const fencedContent = fenceTranscriptText('- Shipped PR 1a safely', slug);
      const edit = await callMcp(engine, 'edit_page', {
        slug,
        request_id: reqId,
        section: { heading: 'Decisions', mode: 'append', content: fencedContent },
      }, { remote: true });
      expect(edit.isError).toBe(false);

      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      expect(snap!.page.compiled_truth).toContain('- Shipped PR 1a safely');
      expect(snap!.page.compiled_truth).not.toContain('[quoted conversation excerpt from ');

      // Replaying the EXACT same fenced payload with the same request_id must match digest cleanly!
      const replay = await callMcp(engine, 'edit_page', {
        slug,
        request_id: reqId,
        section: { heading: 'Decisions', mode: 'append', content: fencedContent },
      }, { remote: true });
      expect(replay.isError).toBe(false);
    }, 30_000);

    test('git worktree drift (expectedRevisionSet: false) + CLI auto-UUID + enforced-member label guard', async () => {
      // 1. CLI auto-generates UUID for revision-less section append, rejects missing expected_revision on replace/edits/occurrence
      const cliAppend: Record<string, unknown> = {
        slug: 'notes/example',
        section: { heading: 'Status', mode: 'append', content: '- CLI bullet' },
      };
      validateEditCliParams(cliAppend);
      expect(typeof cliAppend.request_id).toBe('string');
      expect(String(cliAppend.request_id)).toMatch(/^[0-9a-f-]{36}$/i);

      expect(() => validateEditCliParams({
        slug: 'notes/example',
        section: { heading: 'Status', mode: 'replace', content: '- Replaced' },
      })).toThrow(/expected_revision/i);

      // 2. enforced-member label check blocks privacy labels inside revision-less section edits
      expect(enforcedEditTouchesLabel('edit_page', {
        section: { heading: 'Status', mode: 'append', content: 'visibility: private' },
      })).toBe(true);
      expect(enforcedEditTouchesLabel('edit_page', {
        section: { heading: 'Status', mode: 'append', content: '- Plain handoff bullet' },
      })).toBe(false);

      // 3. Git worktree drift with expectedRevisionSet: false refuses uncommitted dirty edit with source_changed (never clobbers)
      const repoDir = mkdtempSync(join(tmpdir(), 'gbrain-pr1a-git-'));
      const sourceId = `git-${randomUUID().slice(0, 8)}`;
      const slug = `notes/git-handoff-${randomUUID().slice(0, 8)}`;
      try {
        execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
        execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
        mkdirSync(join(repoDir, 'notes'), { recursive: true });
        writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8');
        execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{"federated": false}'::jsonb)`,
          [sourceId, repoDir],
        );
        await claimWorktree(engine, sourceId, repoDir, hostIdFor(engine), undefined, { automatic: true });

        const seeded = await callMcp(engine, 'put_page', {
          slug,
          source_id: sourceId,
          content: fm('Git Handoff') + '## Status\n\n- Committed baseline\n',
          request_id: randomUUID(),
        }, { remote: false, sourceId });
        expect(seeded.isError).toBe(false);

        // Resident owner checkout helper recognizes edit_page inside this checkout
        expect(await sourceNamedByCheckout(engine, 'edit_page', repoDir, sourceId)).toBe(true);

        // Clean revision-less section append commits and writes through to git checkout
        const cleanEdit = await callMcp(engine, 'edit_page', {
          slug,
          source_id: sourceId,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Clean append' },
        }, { remote: true, sourceId });
        expect(cleanEdit.isError).toBe(false);
        const filePath = join(repoDir, `${slug}.md`);
        expect(readFileSync(filePath, 'utf8')).toContain('- Clean append');

        // Uncommitted manual edit on disk: revision-less section edit must NOT clobber the local disk edit
        const dirtyBytes = readFileSync(filePath, 'utf8') + '\n- Local uncommitted human note\n';
        writeFileSync(filePath, dirtyBytes, 'utf8');
        const dirtyEdit = await callMcp(engine, 'edit_page', {
          slug,
          source_id: sourceId,
          request_id: randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Should not clobber' },
        }, { remote: true, sourceId });
        expect(dirtyEdit.isError).toBe(true);
        expect(dirtyEdit.json.code).toBe('source_changed');
        expect(readFileSync(filePath, 'utf8')).toContain('- Local uncommitted human note');
      } finally {
        await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [sourceId]);
        rmSync(repoDir, { recursive: true, force: true });
      }
    }, 45_000);
  });
}
