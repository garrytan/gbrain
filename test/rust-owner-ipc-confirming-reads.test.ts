/**
 * A call sent to the Rust brain's owner whose answer never came back (cancel, deadline, owner gone) may still commit,
 * so its error names the read that confirms the write instead of advising a rerun (owner-ipc/confirming-reads.ts and
 * routes.ts confirmingReadAdvice). These tests pin that every forwarded write has such a read, that each read named
 * is a member that only reads, and the three errors' answers before and after the send.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { membersWaitingFor, OWNER_IPC_CONFIRMING_READS, OWNER_IPC_LOCAL_ONLY_READS, OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED } from '../src/core/rust-engine/owner-ipc/confirming-reads.ts';
import {
  OWNER_IPC_REMOTE_READS, OWNER_IPC_ROUTES, confirmingReadAdvice, ownerBusy, ownerCallCancelled, ownerCallTimeout, ownerGone, ownerIpcProtocol,
  ownerMemberOnlyReads, ownerPeerRefused,
} from '../src/core/rust-engine/owner-ipc/routes.ts';
import { cliRenderContext, toAgentError } from '../src/core/agent-output.ts';
import { CODES } from '../src/core/error-registry.ts';
import { WRITE_MEMBERS } from '../src/core/rust-engine/member-access.ts';
import { HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE } from '../src/core/engine-sql/version-prune.ts';
import { LARGE_PAGE_VERSIONS_KEPT } from '../src/core/page-body/limits.ts';

const forwarded = Object.entries(OWNER_IPC_ROUTES).filter(([, route]) => route === 'forward').map(([member]) => member);
const writes = forwarded.filter(member => !ownerMemberOnlyReads(member));

describe('the confirming read for each forwarded write', () => {
  // Value: protects=a new write routed over the owner socket gets a named confirming read; fails_when=a forwarded
  // write has no entry, or a read or unknown member has one; why_new=the table is new; seam=none; no_claim=the read
  // finds every row the write changed
  test('every forwarded write has an entry, and no read or unknown member has one', () => {
    expect(writes.filter(member => !(member in OWNER_IPC_CONFIRMING_READS))).toEqual([]);
    expect(Object.keys(OWNER_IPC_CONFIRMING_READS).filter(member => !writes.includes(member) && OWNER_IPC_ROUTES[member as keyof typeof OWNER_IPC_ROUTES] === 'forward')).toEqual([]);
  });

  test('each member an entry names exists and only reads', () => {
    const named = Object.values(OWNER_IPC_CONFIRMING_READS).flatMap(read => read.match(/\b[a-z]+[A-Z]\w*\b/g) ?? []);
    expect(named.length).toBeGreaterThan(50);
    expect(named.filter(member => !(member in RUST_ENGINE_MEMBERS) || (!ownerMemberOnlyReads(member) && !WRITE_MEMBERS.has(member)))).toEqual([]);
  });

  test('C1a reads are read-only routes and retrieval accounting remains a write', () => {
    for (const member of ['findPagesByTitles', 'probeTargetRows', 'hasGuestSource', 'readExactSnippetChunks', 'listExactRescanChunks', 'resolveFrozenHits']) {
      expect(OWNER_IPC_ROUTES[member as keyof typeof OWNER_IPC_ROUTES]).toBe('forward');
      expect(ownerMemberOnlyReads(member)).toBe(true);
    }
    expect(ownerMemberOnlyReads('bumpPageRetrievals')).toBe(false);
    expect(WRITE_MEMBERS.has('bumpPageRetrievals')).toBe(true);
    expect(OWNER_IPC_CONFIRMING_READS.bumpPageRetrievals).toContain('getPage');
  });

  test('transaction-opening reads use the writer gate', () => {
    expect(OWNER_IPC_LOCAL_ONLY_READS.has('readWriteWatermarkRow')).toBe(false);
    expect(OWNER_IPC_LOCAL_ONLY_READS.has('readLedgerSource')).toBe(false);
    expect(ownerMemberOnlyReads('readWriteWatermarkRow')).toBe(false);
    expect(ownerMemberOnlyReads('readLedgerSource')).toBe(false);
  });

  // Value: protects=all Part 6 owner calls are classified by their actual storage semantics: the six scoped data and
  // aggregate reads may cross for a remote caller, diagnostics stay local, and every mutation or lock has a useful
  // post-loss confirmation; fails_when=a new Part 6 member silently becomes remotely callable or retry-safe; seam=the
  // three owner IPC registries; no_claim=that a diagnostic read is safe for an untrusted caller
  test('Part 6 has 32 reads and 16 writes with the intended remote boundary', () => {
    const remote = ['readChatUsage', 'probePageTypes', 'readLongPageSizes', 'listPageStatusByRef', 'readPageReferenceDate', 'readVolunteerUsage'];
    const local = ['readDoctorSources', 'countDefaultSourceFiles', 'countOffGridTakeWeights', 'countZeroWeightWithTakes', 'edgeValidityCounts',
      'hasOAuthBoundSourceColumn', 'linkRelationshipKeysForPages', 'listAdoptedSkillPackSourceIds', 'listAttendedOriginSlugs', 'listCatalogForeignKeys',
      'listCheckoutRoots', 'listDanglingOAuthClients', 'listGuestSourceRows', 'listHeldFenceTakeRows', 'listMalformedReaderPages', 'listPageAccessKeys',
      'listPendingRoster', 'listRecentReaderNarrowings', 'listStaleSyncSourceIds', 'listTakeRowsForPage', 'listTrustClaimTargets', 'listUnknownReaders',
      'readSoleSourceId', 'readSourceChunkerVersion', 'readTakeRowTrust', 'staleLinkRelationshipKeys'];
    const writes = ['renameSource', 'advanceSourceCommit', 'recordHeldGenerationRow', 'writeLinkRelationshipState', 'writeManualLinkTransitions',
      'backfillSearchVectors', 'deleteVolunteerEventsOlderThan', 'ensureFactsKeywordIndex', 'insertVolunteerEvents', 'lockAllSourceRows', 'logChatUsage',
      'moveTwinRelationships', 'removeManualLinkTransitions', 'replaceSearchVectorTriggerFunction', 'setSourceChunkerVersion', 'writeSourceUpstreamObservation'];
    expect(remote).toHaveLength(6);
    expect(local).toHaveLength(26);
    expect(writes).toHaveLength(16);
    expect(remote.filter(member => !OWNER_IPC_REMOTE_READS.has(member))).toEqual([]);
    expect(local.filter(member => !OWNER_IPC_LOCAL_ONLY_READS.has(member))).toEqual([]);
    expect(writes.filter(member => !(member in OWNER_IPC_CONFIRMING_READS))).toEqual([]);
    expect([...remote, ...local].filter(member => member in OWNER_IPC_CONFIRMING_READS)).toEqual([]);
  });

  test('insertFact names the facts read for that entity; a read says a rerun is safe', () => {
    expect(confirmingReadAdvice('insertFact')).toBe(
      'Before you rerun insertFact, run listFactsByEntity for that entity to see whether it committed; rerun it only if it did not.'
      + ' The owner answers that read only after the earlier insertFact call has ended, so what it finds is final.');
    expect(confirmingReadAdvice('getPage')).toBe('Before you rerun getPage: it only reads, so nothing was written and running it again is safe.');
    expect(confirmingReadAdvice('lockPageKeys')).toContain('there is nothing: the lock is released');
  });

  const OPERATOR_HELD_READS: Record<string, string[]> = {
    insertPeoplePromotionReceipt: ['readPeoplePromotionReceipt'],
    patchPeoplePromotionReceipt: ['readPeoplePromotionReceipt'],
    acquirePeoplePromotionLease: ['readPeoplePromotionReceipt'],
    releasePeoplePromotionLease: ['readPeoplePromotionReceipt'],
    settleNoopEmbeddingRows: ['readNoopEmbeddingCandidates'],
  };
  test('Own-33 and Exact-21 writes without a public confirmation read require operator inspection and never promise a retry', () => {
    expect(OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED.size).toBe(48);
    for (const member of OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED) {
      expect(writes).toContain(member);
      expect(OWNER_IPC_CONFIRMING_READS[member]).toBe('operator inspection required');
      const advice = confirmingReadAdvice(member);
      expect(advice).toContain(`Do not retry ${member}`);
      expect(advice).toContain('no public confirming-read member verifies every affected row and the lost response');
      expect(advice).toContain('Wait until the earlier owner call has ended before an operator inspects the durable store state');
      expect(advice).not.toContain('The owner answers that read');
      expect(advice).not.toContain('rerun it only if it did not');
      // Only the five writes whose row a served read still shows hold that read back (as on master); every other
      // operator-inspection write holds nothing.
      expect([...membersWaitingFor(member)]).toEqual(OPERATOR_HELD_READS[member] ?? []);
    }
  });

  // A lost purge replay or Chronicle judge reservation has no request-specific read: a newer purge of the same source
  // and content hash makes a rerun overwrite its tombstone, and the sliding 24-hour reservation count moves while the
  // caller waits, so neither may promise a safe rerun or a confirming count.
  test('a purge replay and a Chronicle judge reservation require operator inspection', () => {
    for (const member of ['replayPagePurges', 'reserveChronicleJudgeSlot']) {
      expect(OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED.has(member), member).toBe(true);
      expect(OWNER_IPC_CONFIRMING_READS[member]).toBe('operator inspection required');
      expect(confirmingReadAdvice(member)).toContain(`Do not retry ${member}`);
    }
  });

  test('every advice row is either operator inspection, a safe rerun, or names real read members', () => {
    const MEMBER_TOKEN = /\b[a-z]+[A-Z]\w*\b/g;
    const allReads = new Set([...Object.keys(OWNER_IPC_LOCAL_ONLY_READS), ...Object.keys(RUST_ENGINE_MEMBERS)]);
    for (const [member, advice] of Object.entries(OWNER_IPC_CONFIRMING_READS)) {
      if (advice.startsWith('nothing:')) continue;
      if (advice === 'operator inspection required') {
        // The wording describes the operator set exactly: it must be in it (and the set's own test checks the reverse).
        expect(OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED.has(member), `${member} says 'operator inspection required' but is not in the operator set`).toBe(true);
        continue;
      }
      // Master's legacy rows that predate the operator set: they tell the operator what to inspect or
      // recover, or describe a generic read (a SELECT, a keyword search, the doctor report), naming
      // the object instead of a member. Everything else must name at least one real read member.
      if (advice.includes('ask the operator to inspect') || advice.includes('ask the operator to recover')
        || advice.startsWith('inspect ') || advice.startsWith('a read of') || advice.startsWith('a keyword search')
        || advice.startsWith('a SELECT of') || advice.startsWith('the brain schema version')
        || advice.startsWith('the trigger state') || advice.startsWith('transaction-local only')) continue;
      const named = [...advice.matchAll(MEMBER_TOKEN)].map((m) => m[0]).filter((token) => allReads.has(token));
      expect(named.length, `${member}'s advice names no read member: ${advice}`).toBeGreaterThan(0);
      for (const read of named) expect(OWNER_IPC_LOCAL_ONLY_READS.has(read) || read in RUST_ENGINE_MEMBERS, `${member}'s advice names ${read}, which is not a member`).toBe(true);
    }
  });

  // A prune deletes at most HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE versions a call, so a rerun of one that committed can
  // delete more (first-day-fact-bindings parity: a second prune deletes 1 after the first deleted the cap). The advice
  // must not promise a rerun deletes nothing more, and must say why no rerun is needed.
  test('the holding-page prune advice states the per-call cap instead of promising a rerun deletes nothing more', () => {
    const advice = confirmingReadAdvice('pruneHoldingPageVersions');
    expect(advice).not.toContain('deletes nothing more');
    expect(advice).toContain('there is nothing:');
    expect(advice).toContain(`at most ${HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE} versions a call`);
    expect(advice).toContain(`never one of the newest ${LARGE_PAGE_VERSIONS_KEPT}`);
  });

  test('Own-33 idempotent and served-read advice names only recoverable output limits', () => {
    // A purge replay does not converge when a newer purge of the same source and content hash lands first, so its
    // advice never promises a safe rerun.
    const replay = confirmingReadAdvice('replayPagePurges');
    expect(replay).toContain('Do not retry replayPagePurges');
    expect(replay).not.toContain('there is nothing');
    expect(replay).not.toContain('affected-row count');
    const restore = confirmingReadAdvice('restoreArchivedSource');
    expect(restore).toContain('run getSource for that source id');
    expect(restore).toContain('not the lost call\'s changed boolean');
    const tombstones = confirmingReadAdvice('writeReasonPurgeTombstones');
    expect(tombstones).toContain('duplicate source, commit and path rows conflict-do-nothing');
    expect(tombstones).toContain('returned new-insert count is not recoverable');
  });
});

describe('a sent call whose answer never came back', () => {
  // Value: protects=a sent write's timeout or owner exit is not reported as safe to retry; fails_when=the sent timeout
  // keeps code timeout or retryable true, or owner-gone keeps retryable true for a write; why_new=finding 4 covered only
  // the cancel; seam=none; no_claim=how long the owner takes to finish the call
  test('cancel, deadline and owner exit after the send: unknown, retryable only for a read, with the confirming read', () => {
    for (const error of [ownerCallCancelled('insertFact', true), ownerCallTimeout('insertFact', 300, 'sent'), ownerGone('insertFact', 42, true)]) {
      expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
      expect(error.suggestion).toContain('run listFactsByEntity for that entity to see whether it committed');
      expect(error.suggestion).not.toContain('Retry the same call');
    }
    for (const error of [ownerCallCancelled('getPage', true), ownerCallTimeout('getPage', 300, 'sent'), ownerGone('getPage', 42, true)]) {
      expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: true });
    }
  });

  test('before the send nothing ran, so the answers stay as they were', () => {
    expect(ownerCallCancelled('insertFact', false)).toMatchObject({ code: 'cancelled' });
    expect(ownerCallTimeout('insertFact', 300, 'not_sent')).toMatchObject({ code: 'timeout', reason: 'not_sent', retryable: true });
    expect(ownerCallTimeout('insertFact', 300, 'queued')).toMatchObject({ code: 'timeout', reason: 'not_started', retryable: true });
    expect(ownerGone('insertFact', 42, false)).toMatchObject({ code: 'owner_unavailable', reason: 'not_sent', retryable: true });
  });
});

describe('the decide queue writes, whose confirming reads list only due rows', () => {
  // Value: protects=the advice for the two decide queue writes says what a due-only read can and cannot prove;
  // fails_when=the note is dropped, or the sweep note stops saying that a defer of a fact with no row is never
  // listed; why_new=the decide store members are new on the owner socket; seam=none; no_claim=the read finds rows
  // that are not yet due
  test('applyDecideReviewQueue and applyDecideSweepDeferred name the due-only rule', () => {
    const review = confirmingReadAdvice('applyDecideReviewQueue');
    expect(review).toContain('run listDueDecideReviewQueue for that kind and source');
    expect(review).toContain('That read lists only due rows: a defer or clear that committed takes the row out of it, so a row still listed means the call did not commit');
    const sweep = confirmingReadAdvice('applyDecideSweepDeferred');
    expect(sweep).toContain('run listDueDecideSweepDeferred for that source');
    expect(sweep).toContain('A defer of a fact that had no row is never listed, so the read cannot tell');
    expect(sweep).toContain('only adds one attempt and pushes the next try back');
    expect(confirmingReadAdvice('insertFact')).not.toContain('due rows');
  });
});

describe('the owner errors render a read-only fix and redact host details over HTTP', () => {
  // Value: protects=owner_busy, owner_ipc_peer_refused and owner_ipc_protocol carry a default fix an agent can run,
  // and the HTTP view never shows the socket path or the owner pid; fails_when=the registry row has no fix, the fix
  // is not read-only, or an HTTP envelope keeps a path or pid; why_new=the plan's two partial items; seam=none;
  // no_claim=what doctor prints
  test('each error renders gbrain doctor --json as its fix, appended to the suggestion', () => {
    const errors = [
      ownerBusy('queue_full', 'getPage', 8), ownerPeerRefused('peer_uid', 'peer_uid=1001 owner_uid=1000'),
      ownerIpcProtocol('version_mismatch', null, 'client_version=2 owner_version=1'),
    ];
    for (const error of errors) {
      expect(error.fix?.argv).toEqual(['gbrain', 'doctor', '--json']);
      expect(error.fix?.consent).toEqual([]);
      expect(String(error.fix?.why)).toStartWith('Read-only:');
      const env = toAgentError(error, { transport: 'cli', command: 'gbrain query', render: cliRenderContext() });
      expect(env.fix?.command).toBe('gbrain doctor --json');
      expect(env.suggestion).toContain('Next: gbrain doctor --json');
    }
    for (const code of ['owner_busy', 'owner_ipc_peer_refused', 'owner_ipc_protocol'] as const) {
      expect(CODES[code].fix.argv).toEqual(['gbrain', 'doctor', '--json']);
    }
  });

  test('over HTTP the socket path and the owner pid are redacted', () => {
    const socket = '/home/user-example/.gbrain/brain/.gbrain-owner.sock';
    const errors = [
      ownerPeerRefused('socket_owner', `socket=${socket} socket_uid=1001`),
      ownerGone('insertFact', 4242, true),
    ];
    for (const error of errors) {
      const env = toAgentError(error, { transport: 'http', op: 'put_page', render: cliRenderContext() });
      const text = JSON.stringify(env);
      expect(text).not.toContain('/home/user-example');
      expect(text).not.toContain('4242');
    }
    // The CLI view keeps them: the local user can act on them.
    expect(JSON.stringify(toAgentError(errors[0]!, { transport: 'cli', render: cliRenderContext() }))).toContain('/home/user-example');
  });
});

describe('the docs list the members the owner socket refuses', () => {
  const refused = Object.entries(OWNER_IPC_ROUTES).filter(([, route]) => route === 'refuse').map(([member]) => member).sort();
  const named = (text: string) => [...new Set([...text.matchAll(/`(\w+)`/g)].map(m => m[1]!).filter(name => name in OWNER_IPC_ROUTES))].sort();
  const doc = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');

  // Value: protects=the two design docs name every member routes.ts refuses; fails_when=a member is added to the REFUSE set and
  // either doc still lists the old members (the owner socket's refusals are read from these two paragraphs); why_new=worktreeClaimStore
  // and writerAdminStore joined the set after the docs were written; seam=none; no_claim=the rest of either paragraph
  test('RUST_ENGINE.md and the key-files entry name exactly the refused members', () => {
    expect(refused).toContain('worktreeClaimStore');
    expect(refused).toContain('writerAdminStore');
    const design = doc('internal/docs/designs/RUST_ENGINE.md');
    const sentence = design.slice(design.indexOf('So `transaction`, `transactionDirect`'), design.indexOf('`owner-ipc/whole-op.ts` can send the four'));
    expect(sentence.length).toBeGreaterThan(200);
    expect(named(sentence)).toEqual(refused);
    const keyFiles = doc('docs/architecture/key-files/engines-2-more.md');
    const list = keyFiles.slice(keyFiles.indexOf('`refuse` (`transaction`'), keyFiles.indexOf('or `forward` (everything else'));
    expect(list.length).toBeGreaterThan(200);
    expect(named(list)).toEqual(refused);
  });
});
