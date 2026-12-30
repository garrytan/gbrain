/**
 * v0.45.7 ambient recall — the serve-side context_pack IPC handler, extracted
 * from startMcpServer's closure so it is directly testable against a real
 * engine (ship coverage audit: the closure form was only ever exercised via
 * canned mock handlers).
 *
 * The RUNTIME owns the intelligence — entity resolution (request entities +
 * window extraction + the session row's banked set), the since-cursor, and
 * cursor advancement — the hook just fires the event and injects stdout.
 * The brain owner's own Claude Code and Codex sessions get the owner's private
 * notes (own-session.ts); every other request, OpenClaw's included, is
 * world-only, because other people can read along there. Fail-open:
 * session-state trouble degrades to a stateless pack, never an error.
 */

import { readPressureGate } from '../core/context/pressure.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { withStrictWorldAccess } from '../core/context/context-pack-bounded.ts';
import { OpenNotes } from '../core/context/own-notes.ts';
import { withTimeout } from '../core/timeout.ts';
import type { ContextPackHandler } from '../core/context/resolve-ipc.ts';
import { CONTEXT_PACK_SERVER_BUDGET_MS } from '../core/context/resolve-ipc.ts';
import { assembleContextPack } from '../core/context/turn-context.ts';
import { extractCandidatesFromWindow } from '../core/context/entity-salience.ts';
import {
  getCheckpointManifest,
  getSessionContextStateWithManifest, sessionStateUnread,
  upsertSessionContextState,
} from '../core/context/session-state.ts';
import { scheduleCheckpointHarvest, type HarvestAck } from '../core/context/checkpoint-harvest.ts';
import { corpusSpoolDir, parseWbFileName, sessionSourceFileName } from '../core/context/corpus-segments.ts';
import { sessionCorpusDirs } from '../core/context/session-corpus-dirs.ts';
import { freezeSessionSource, resolveCorpusFileSource } from '../core/context/corpus-source.ts';
import { loadCoreBlock } from '../core/core-memory.ts';
import { opError } from '../core/ops/contract.ts';
import { atRiskLineFromEngine, coreTrustIdentity, isV2CoreIdentity, learnedLineFromEngine } from '../core/context/openclaw-core.ts';
import type { TurnContextResult } from '../core/context/turn-context.ts';
import { attachBrief, briefEnabled, resetBriefLedger, sessionStartBrief, SESSION_BRIEF_CUTOFF_MS, withBriefDeadline } from '../core/context/proactive-brief.ts';
import { proactiveEligibility } from '../core/eligibility/registry.ts';
import { fitSessionStartSections, type SessionStartSection } from '../core/context/session-start-sections.ts';
import type { FirstSessionLane } from '../core/onboard/first-session.ts';
import { ownSessionNote, privateNotesEnabled, withHookSession } from '../core/context/own-session.ts';
import { OWN_SESSION_CUE } from '../core/context/turn-context-envelope.ts';

/** The at_risk session-start section for the local (owner's) hook, or null when it is off or nothing needs the user. */
async function atRiskSessionSection(engine: BrainEngine, sourceId: string, own: boolean): Promise<SessionStartSection | null> {
  const rendered = await (await import('../core/household/at-risk.ts')).atRiskOwnerSection(engine, sourceId, { ownSession: own });
  return rendered ? { name: 'at_risk', text: rendered.text, fallback: rendered.fallback } : null;
}

/** Tighter entity-card fan-out on the PUSH path (eng 4A): the server budget
 * can't absorb the pull path's 8-card ceiling on a cold cache. */
export const PUSH_PACK_MAX_ENTITIES = 4;

/** What the check for private notes leaves of the budget, so that a slow one never cuts the owner's own pack. */
const OPEN_CHECK_MARGIN_MS = 50;

/** Segment basenames only: no separators, no traversal, `.txt` suffix. */
const SAFE_CORPUS_BASENAME = /^[A-Za-z0-9._-]{1,240}\.txt$/;

/** The corpus folder holding `name`, in its spool or at its top level: the setting's folder, or the one the hook writes to (#13376). The first folder when neither has it, null when this brain has no folder. */
async function serveCorpusDir(engine: BrainEngine, name: string): Promise<string | null> {
  const dirs = await sessionCorpusDirs(engine);
  return dirs.find(dir => existsSync(join(corpusSpoolDir(dir), name)) || existsSync(join(dir, name))) ?? dirs[0] ?? null;
}

/** The session's core block for the push path; null on any failure (fail-open, never blocks a pack). */
async function coreForSession(engine: BrainEngine, sourceId: string, own = false): Promise<TurnContextResult['core'] | null> {
  try {
    const block = await loadCoreBlock(engine, { sessionSourceId: sourceId, excludePrivate: true, ...(own ? { forCaller: true, remote: true } : {}) });
    return { text: block.text, revision: block.revision, chars_used: block.chars_used, chars_limit: block.chars_limit, truncated: block.truncated, pages: block.pages.map((p) => ({ source_id: p.source_id, slug: p.slug, chars: p.chars })) };
  } catch {
    return null;
  }
}

/**
 * Onboarding PR 2: the first-session section for a startup session that declared it composes sections, or why it
 * gets none. Only the owner lane reserves; every other lane is answered without touching the record.
 */
async function firstSessionFor(engine: BrainEngine, req: { trigger?: string; harness?: string }, sourceId: string, sessionId: string | null, lane: FirstSessionLane | undefined):
  Promise<{ section?: SessionStartSection; state: { due: boolean; reason?: string } }> {
  if (lane !== 'owner') return { state: { due: false, reason: 'not_personal' } };
  if (req.trigger !== 'session-start:startup') return { state: { due: false, reason: 'not_startup' } };
  if (!sessionId || sessionId === 'unknown') return { state: { due: false, reason: 'no_session' } };
  try {
    const { firstSessionSectionFor } = await import('../core/onboard/first-session.ts');
    const got = await firstSessionSectionFor(engine, { sourceId, sessionId, harness: req.harness === 'codex' ? 'codex' : 'claude-code', lane });
    return 'text' in got ? { section: { name: 'first_session', text: got.text, receipt: got.token }, state: { due: true } } : { state: { due: false, reason: got.reason } };
  } catch {
    return { state: { due: false, reason: 'failed' } };
  }
}

export function makeContextPackIpcHandler(
  engine: BrainEngine,
  defaultSource: string,
  opts: { firstSessionLane?: FirstSessionLane; deadlineMs?: number; stdioMember?: string } = {},
): ContextPackHandler {
  const assembles = (req: Parameters<ContextPackHandler>[0]) => !req.librarySlugsOnly && !req.coreOnly && !req.manifestOnly && !req.bankOnly;
  const scoped = (fn: (own: boolean, unsure: boolean, worldTools: boolean, ...args: Parameters<ContextPackHandler>) => ReturnType<ContextPackHandler>): ContextPackHandler =>
    (req, progress) => withEngineScope(engine, async () => withHookSession(engine, assembles(req) && req.ownSession, opts.firstSessionLane, async (own, unsure, worldTools) => fn(own, unsure, worldTools, req, progress)));
  return scoped(async (own, unsure, worldTools, req, progress) => {
    const startedAt = Date.now();
    const sessionId =
      typeof req.sessionId === 'string' && req.sessionId.trim() ? req.sessionId : null;

    if (req.librarySlugsOnly === true) {
      const { readHostLibrarySlugs } = await import('../core/libraries/host-access.ts');
      const librarySlugs = await readHostLibrarySlugs(engine, {
        ...(opts.stdioMember ? { stdioMember: opts.stdioMember } : {}),
        ...(typeof req.enforcedMember === 'string' ? { enforcedMember: req.enforcedMember } : {}),
      });
      const access = req.libraryAccess === true
        ? { libraryAccess: await (await import('../core/engine-sql/libraries.ts')).readLibraryAccessDigests(engine) }
        : {};
      return { text: '', pointers: [], factsCount: 0, mode: 'pack' as const, librarySlugs, ...access };
    }

    // Cathedral 5 — read-only manifest poll (OpenClaw assemble): no assembly,
    // no cursor advance, no banking. One SELECT. A FAILED read omits the
    // checkpointLinks field entirely — the engine's capability probe treats
    // that as "unavailable" and keeps its retry budget, whereas an empty
    // array is a CONFIRMED empty manifest and settles the poll.
    const sessionSource = typeof req.sourceId === 'string' && req.sourceId.trim() ? req.sourceId : defaultSource;
    if (req.coreOnly === true) {
      // #5575 ENG-11 + sb2-01 A1: the v2 trust identity (brain, sources, trust
      // policy generation/eligibility, and world withdrawal digest) is read
      // before the core content; a client memo whose v2 identity still matches
      // is revalidated without assembly, and an unreadable identity fails closed.
      // The OpenClaw lane reads the pressure gate and optional metadata concurrently with the trust identity;
      // core content is still read strictly after the identity check (#5575 ENG-11).
      const [identity, pressure, learned, atRisk] = await Promise.all([
        coreTrustIdentity(engine, sessionSource),
        readPressureGate(engine, true).catch(() => null),
        learnedLineFromEngine(engine, sessionSource),
        req.atRisk === true && opts.firstSessionLane === 'owner' ? atRiskLineFromEngine(engine, sessionSource) : Promise.resolve(null),
      ]);
      const base = { text: '', pointers: [], factsCount: 0, mode: 'pack' as const, ...(pressure ? { pressure } : {}), ...(learned ? { learned } : {}), ...(atRisk ? { atRisk } : {}) };
      if (identity === null) return base;
      if (isV2CoreIdentity(identity) && identity === req.coreIdentity) return { ...base, coreTrust: { identity, unchanged: true } };
      const core = await coreForSession(engine, sessionSource);
      return { ...base, ...(core ? { core } : {}), ...(core ? { coreTrust: { identity, unchanged: false } } : {}) };
    }
    // #6268: the transport's bound-source check [CX2-10] already refuses a
    // foreign sourceId; the handler refuses too (direct callers), never
    // rerouting a session's manifest, state or harvest to another source.
    if (sessionSource !== defaultSource) {
      throw opError('source_mismatch', `source_mismatch: this serve is bound to source "${defaultSource}", not "${sessionSource}"`,
        "Send the session's requests to the serve bound to its own source; nothing was rerouted.",
        { why: "A session's manifest, state and harvest belong to the source it was captured under." });
    }
    if (req.bankOnly === true && req.sectionAck) {
      // Onboarding PR 2: the hook's emission receipt (its final payload held the section and was written).
      const { section, receipt } = req.sectionAck;
      if (opts.firstSessionLane !== 'owner' || section !== 'first_session' || typeof receipt !== 'string') {
        return { text: '', pointers: [], factsCount: 0, mode: 'pack' as const, sectionAck: { recorded: 'refused' as const, reason: 'not_owner_lane' } };
      }
      const { acknowledgeFirstSession, markFirstSessionDelivered } = await import('../core/onboard/first-session.ts');
      const ack = await acknowledgeFirstSession(engine, { token: receipt });
      if (ack.ok && ack.recorded === 'new') markFirstSessionDelivered();
      return { text: '', pointers: [], factsCount: 0, mode: 'pack' as const, sectionAck: ack.ok ? { recorded: ack.recorded } : { recorded: 'refused' as const, reason: ack.reason } };
    }
    if (req.manifestOnly === true) {
      const links = sessionId
        ? await getCheckpointManifest(engine, sessionSource, null, sessionId)
        : [];
      return {
        text: '', pointers: [], factsCount: 0, mode: 'pack' as const,
        ...(links !== null ? { checkpointLinks: links } : {}),
      };
    }
    // Merge: fresh request entities first, then window-extracted candidates,
    // then the session row's banked standing set.
    const fromReq = Array.isArray(req.entities)
      ? req.entities.filter((e): e is string => typeof e === 'string' && !!e.trim())
      : [];
    let fromWindow: string[] = [];
    try {
      if (Array.isArray(req.window) && req.window.length) {
        fromWindow = extractCandidatesFromWindow(req.window).map((c) => c.query);
      }
    } catch { /* extraction is best-effort */ }
    // #6268: an unpinned session (no sourceId) resolves to this serve's own
    // binding; an UNRESOLVED corpus record it already wrote is frozen to it,
    // so its unresolved-stamped files follow the source this lane serves.
    if (sessionId && !req.sourceId) {
      try {
        const dir = await serveCorpusDir(engine, sessionSourceFileName(sessionId));
        if (dir) freezeSessionSource(dir, sessionId, sessionSource, 'serve', { onlyExisting: true });
      } catch { /* best effort */ }
    }
    if (req.bankOnly === true) {
      const bankState = sessionId
        ? await getSessionContextStateWithManifest(engine, sessionSource, null, sessionId)
        : null;
      const bankEntities = Array.from(new Set([...fromReq, ...fromWindow, ...(bankState?.state?.standing_entities ?? [])]));
      // PreCompact banking: persist the standing set for the post-compaction
      // SessionStart; no assembly, empty block.
      // A failed read must not replace what is banked with the little this request named.
      if (sessionId && bankEntities.length && !sessionStateUnread(bankState)) {
        await upsertSessionContextState(engine, sessionSource, null, sessionId, {
          standingEntities: bankEntities.slice(0, PUSH_PACK_MAX_ENTITIES * 2),
        });
      }
      // Cathedral 5 — flushCorpusFile companion: schedule a prompt harvest of
      // the segment the hook just banked. Fire-and-forget (the ack never
      // waits on the LLM); every failure is a typed skip — the sweep backstop
      // extracts the segment later regardless.
      let checkpointFlush: HarvestAck | undefined;
      if (typeof req.flushCorpusFile === 'string' && req.flushCorpusFile) {
        const base = req.flushCorpusFile;
        if (!SAFE_CORPUS_BASENAME.test(base) || base.includes('..')) {
          checkpointFlush = { status: 'skipped', reason: 'bad_basename' };
        } else if (!sessionId) {
          checkpointFlush = { status: 'skipped', reason: 'no_session' };
        } else {
          const dir = await serveCorpusDir(engine, base);
          // #6268: stamped files live in the spool; a pre-stamp hook flushes a top-level name.
          const location = !dir ? null : existsSync(join(corpusSpoolDir(dir), base)) ? 'spool' as const : existsSync(join(dir, base)) ? 'legacy' as const : null;
          const fileSource = dir && location ? await resolveCorpusFileSource(engine, dir, base, location).catch(() => null) : null;
          if (!dir || !location) {
            checkpointFlush = { status: 'skipped', reason: 'not_found' };
          } else if (!fileSource || !fileSource.ok) {
            checkpointFlush = { status: 'skipped', reason: fileSource ? fileSource.reason : 'corpus_source_error' };
          } else if (fileSource.sourceId !== sessionSource) {
            // Refuse, never reroute: this serve harvests only its own source;
            // the sweep files the segment under its stamped source.
            checkpointFlush = { status: 'skipped', reason: 'source_mismatch' };
          } else {
            // Ambient-writeback turn files ride the SAME bank lane with a
            // basename-derived lane tag (WP4): `.wb-<hash>` files get the
            // serve-side auto_writeback gate, the salient notability filter,
            // and no manifest publish. Lane derivation uses the ONE parser
            // (corpus-segments.ts) — a hand-rolled regex here could drift
            // from the writer's naming and silently route wb files down the
            // compact lane, past the writeback gate.
            const lane = parseWbFileName(base) !== null ? ('writeback' as const) : ('compact' as const);
            checkpointFlush = scheduleCheckpointHarvest({
              engine, sourceId: fileSource.sourceId, sourceIncarnation: fileSource.incarnation, sessionId,
              corpusDir: location === 'spool' ? corpusSpoolDir(dir) : dir, file: base, lane,
            });
          }
        }
      }
      return {
        text: '', pointers: [], factsCount: 0, mode: 'pack' as const,
        ...(checkpointFlush ? { checkpointFlush } : {}),
      };
    }

    const isSessionStart = typeof req.trigger === 'string' && req.trigger.startsWith('session-start');
    const wantsSections = isSessionStart && Array.isArray(req.sections);
    // Read session state + checkpoint manifest in one round-trip alongside the first-session reservation.
    // Onboarding PR 2: the first-session section is reserved before assembly and seeds the transport's budget answer, so a
    // cold assembly that runs past the budget still delivers it; it counts only after the hook's receipt, as before.
    const [sessionRead, first] = await Promise.all([
      sessionId ? getSessionContextStateWithManifest(engine, sessionSource, null, sessionId) : Promise.resolve(null),
      wantsSections && req.sections!.includes('first_session')
        ? firstSessionFor(engine, req, sessionSource, sessionId, opts.firstSessionLane).then((f) => {
            if (progress && f && !progress.timedOut && !progress.assembled) {
              const seededSections = f.section ? fitSessionStartSections([f.section]).kept : [];
              progress.assembled = { text: '', pointers: [], factsCount: 0, mode: 'pack', sections: seededSections, firstSession: f.state };
            }
            return f;
          })
        : Promise.resolve(null),
    ]);
    const state = sessionRead?.state ?? null;
    const banked = state?.standing_entities ?? [];
    const entitiesUnread = sessionStateUnread(sessionRead);
    const entities = Array.from(new Set([...fromReq, ...fromWindow, ...banked]));
    const firstSections = first?.section ? fitSessionStartSections([first.section]).kept : [];
    const deadlineAt = startedAt + (opts.deadlineMs ?? CONTEXT_PACK_SERVER_BUDGET_MS);
    const checkpointLinks = sessionId ? (sessionRead?.checkpointLinks ?? []) : undefined;

    const packOpts: Parameters<typeof assembleContextPack>[1] = {
      sourceId: sessionSource,
      // Only the names this pack looks up, each once: the rest of the bank is mostly words of the conversation, and the pack would count them as not loaded (#13257).
      entities: [...new Map(entities.map((name) => [name.trim().toLowerCase(), name])).values()].slice(0, PUSH_PACK_MAX_ENTITIES),
      sessionId: sessionId ?? undefined,
      since: state?.last_wake_at ?? undefined,
      maxEntities: PUSH_PACK_MAX_ENTITIES,
      ...(entitiesUnread ? { entitiesUnread } : {}),
      deadlineAt,
      // #8377 (decision A): injected into a model's context, so hot and entity facts below the owner's tier are quoted.
      untrusted: true,
      ...(typeof req.project === 'string' && req.project.trim() ? { project: req.project.trim() } : {}),
      ownSession: own,
      // Cathedral 5: banked checkpoint links ride the assembled pack so the
      // post-compaction SessionStart renders them (fail-open []; links that
      // missed this pack surface on the next boundary — at-least-once).
      ...(checkpointLinks !== undefined ? { checkpointLinks } : {}),
    };
    // The pack as any other reader gets it: what differs is a private note, and the session is then kept private. It is read
    // beside the owner's own, so a session start waits for one pack and not for two; on a single connection it comes after
    // the owner's reads, so that it never uses up their time.
    const readOpenPack = () => withStrictWorldAccess(async () => {
      const notes = new OpenNotes(engine);
      await notes.check((checkpointLinks ?? []).map((link) => ({ source_id: sessionSource, slug: link.slug })));
      const links = checkpointLinks?.filter((link) => notes.isOpen({ source_id: sessionSource, slug: link.slug }));
      return assembleContextPack(engine, { ...packOpts, ownSession: false, ...(links ? { checkpointLinks: links } : {}) });
    }).catch(() => null); // silent-read-ok: without this answer the notes count as private
    const besides = own && !engine.capabilities?.has('single_owner');
    const openPackEarly = besides ? readOpenPack() : null;
    const result = await assembleContextPack(engine, packOpts);
    // An answer that is cut short, or whose check below fails, counts as one with private notes.
    if (own) result.privateNotes = true;
    if (result.bounded_memory?.outcome === 'opaque_unknown') {
      if (progress && !progress.timedOut) progress.assembled = result;
      return result;
    }
    if (isSessionStart && (unsure || (req.ownSessionUnsure === true && await privateNotesEnabled(engine)))) result.ownSessionNote = ownSessionNote(req.harness, unsure && opts.firstSessionLane === 'owner');
    const packText = result.text;
    if (worldTools && result.text) result.text += `\n\n${OWN_SESSION_CUE.replaceAll('below', 'above')}`;
    if (first) {
      result.sections = firstSections;
      result.firstSession = first.state;
    }
    // If the IPC backstop already fired before this pack was assembled, the caller never received it:
    // skip trailing session-state writes so stale standingEntities cannot overwrite newer compact-bank
    // writes and lastWakeAt never advances past undelivered changes.
    if (progress?.timedOut) return result;
    // The transport's backstop returns this pack if the work below runs past it (core lands on it when it arrives).
    if (progress) progress.assembled = result;

    // Run independent post-pack session-state persistence and session-start section reads in parallel
    // so remote Postgres pays 1 wave instead of 5 serial waves without starving assembleContextPack.
    const corePromise = isSessionStart
      ? coreForSession(engine, sessionSource, own).then((core) => {
          if (core && !progress?.timedOut) result.core = core;
          return core;
        })
      : Promise.resolve(null);
    // Bank the standing set; advance the wake cursor only on a COMPLETE
    // pack — a deadline-partial pack may have dropped the delta section,
    // and advancing past it would lose those changes. (A client-side drop
    // after a complete server response can still skip one delta window —
    // known at-most-once edge of the push path; the pull `delta` verb is
    // the lossless channel.) The cursor upsert is monotonic (GREATEST), so
    // an interleaved delta advance is never rewound.
    const upsertPromise = sessionId
      ? upsertSessionContextState(engine, sessionSource, null, sessionId, {
          // A failed read must not replace what is banked with the little this request named.
          ...(entitiesUnread ? {} : { standingEntities: entities.slice(0, PUSH_PACK_MAX_ENTITIES * 2) }),
          ...(result.degradedReason ? {} : { lastWakeAt: new Date().toISOString() }),
        })
      : Promise.resolve(null);
    // Nightly learning: one count line per session (a compaction re-entry is the same session, so it gets none).
    const learnedPromise = isSessionStart && req.trigger !== 'session-start:compact'
      ? learnedLineFromEngine(engine, sessionSource)
      : Promise.resolve(null);
    // Three-features PR 1: what needs the user this week (on unless context.at_risk is off). Only the owner's lane gets it
    // (a member-bound, read-only or HTTP binding gets nothing pushed, as with first_session); private records come only
    // with the owner's own session; it reads only the session's source and the proactive trust floor, and every counted item is read
    // again before it is shown.
    const atRiskPromise = wantsSections && req.sections!.includes('at_risk') && opts.firstSessionLane === 'owner'
      ? atRiskSessionSection(engine, sessionSource, own).catch(() => null)
      : Promise.resolve(null);
    // C2: confirmed standing rules, only while the owner switched them on (rules.session_start, off until the eval passes).
    const rulesPromise = wantsSections && req.sections!.includes('standing_rules')
      ? import('../core/rules/section.ts')
          .then(({ rulesSectionFor, rulesSessionStartEnabled }) =>
            rulesSessionStartEnabled(engine).then((on) => on ? rulesSectionFor(engine, { remote: false, sourceId: sessionSource }) : null))
          .catch(() => null)
      : Promise.resolve(null);

    const readOpen = () => withStrictWorldAccess(() => Promise.all([
      openPackEarly ?? readOpenPack(),
      isSessionStart ? coreForSession(engine, sessionSource, true) : null,
      wantsSections ? atRiskPromise.then((mine) => (mine ? atRiskSessionSection(engine, sessionSource, true) : null)) : null,
      rulesPromise.then(async (mine) => (mine ? (await import('../core/rules/section.ts')).rulesSectionFor(engine, { remote: true, sourceId: sessionSource }) : null)),
    ])).catch(() => null); // silent-read-ok: without this answer the notes count as private
    const openEarly = besides ? readOpen() : null;

    const [core, , learned, atRisk, rules] = await Promise.all([
      corePromise,
      upsertPromise,
      learnedPromise,
      atRiskPromise,
      rulesPromise,
    ]);
    // A compaction or /clear re-entry is a context reset, so clear the in-memory brief ledger even if
    // the post-pack wave ran past the IPC transport backstop.
    if (isSessionStart && (req.trigger === 'session-start:compact' || req.trigger === 'session-start:clear')) {
      resetBriefLedger(sessionSource, sessionId ?? undefined);
    }
    if (progress?.timedOut) return result;
    if (core) result.core = core;
    // Named sections (onboarding PR 2): a hook that declares `sections` composes them itself under one shared byte
    // budget in priority order and acknowledges the first-session section; an older hook keeps the learned line in the text.
    const sections: SessionStartSection[] = [];
    if (learned && wantsSections) sections.push({ name: 'nightly_learning', text: learned.text });
    else if (learned) result.text = result.text ? `${learned.text}\n\n${result.text}` : learned.text;
    if (wantsSections) {
      if (first?.section) sections.push(first.section);
      if (atRisk) sections.push(atRisk);
      if (rules) sections.push({ name: 'standing_rules', text: rules.text });
      result.sections = fitSessionStartSections(sections).kept;
    }
    if (own) {
      const open = await withTimeout(openEarly ?? readOpen(), deadlineAt - OPEN_CHECK_MARGIN_MS - Date.now(), 'context_pack open notes')
        .catch(() => null); // silent-read-ok: not answered in time, the notes count as private and the pack goes out whole
      if (open?.[0] && !open[0].degradedReason) result.privateNotes = open[0].text !== packText || open[1]?.text !== core?.text || open[2]?.text !== atRisk?.text || open[3]?.text !== rules?.text;
      if (progress?.timedOut) return result;
    }
    // Wave 5 D5 "Before you start" (default off): SessionStart only, after the
    // pack, inside what is left of a request-start cutoff.
    if (isSessionStart && await briefEnabled(engine)) {
      const clock = { now: Date.now(), stopAt: startedAt + SESSION_BRIEF_CUTOFF_MS };
      const brief = await withBriefDeadline(proactiveEligibility({ engine }, 'context_pack').then((eligibility) =>
        sessionStartBrief(engine, { sourceId: sessionSource, sessionId: sessionId ?? undefined, eligibility, clock })), clock);
      return attachBrief(own && brief ? { ...result, privateNotes: true } : result, brief);
    }
    return result;
  });
}
