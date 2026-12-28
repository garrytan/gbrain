/**
 * W1 `belief_ledger_coverage` (docs/designs/BELIEF_LEDGER.md section 7.3):
 * per covered source, its coverage intervals with certified status, watermark
 * and baseline progress; drift (slugs whose current belief set no longer
 * hashes to their newest event's state_hash), sampled by default and complete
 * under `--tier deep`; orphan lifetimes; committed publications with no commit
 * mark; a restore whose purge replay was unavailable, partial or
 * unverified; and page transitions that left no version of the revision they
 * moved off (the preimage invariant, section 14 item 8; last 30 days unless
 * `--tier deep`).
 *
 * `--fix` appends `reconcile` events for the drifted slugs (a managed source's
 * slug interval stays uncertified) and fills the missing commit marks, then
 * reports what is left. Without `--fix` the reconcile is the `run` fix; a
 * restore finding asks the user (the purge replay needs the original brain);
 * a brain with no coverage is information, with enabling as an `ask_user` fix.
 */
import type { Check } from '../../doctor.ts';
import { agentFix, checkError, doctorVerify, infoCheck } from '../check-fix.ts';
import { connectedEngine, doctorSourceIds, type DoctorContext, type DoctorEntry } from '../context.ts';
import {
  DRIFT_SAMPLE_PAGES, coverageIntervals, coveredSources, fillCommitMarks, orphanLifetimes, reconcileBeliefDrift, scanBeliefDrift, unmarkedPublications,
} from '../../../core/belief/coverage-report.ts';
import { preimageGaps } from '../../../core/belief/preimages.ts';
import { HIDDEN_MARKS, readClosed, readClosedSources } from '../../../core/belief/closed-sources.ts';
import { listOpenReplays, readPendingPurgeReplays } from '../../../core/belief/purge-mirror.ts';

const DOCS = 'docs/designs/BELIEF_LEDGER.md#73-the-doctor-coverage-check';
const UNSAFE_REPLAY = new Set(['unavailable', 'incomplete', 'partial', 'unverified']);

async function runBeliefLedger(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    const engine = connectedEngine(ctx);
    const scope = doctorSourceIds(ctx);
    const closed = (await readClosedSources(engine)).filter(id => !scope || scope.includes(id));
    if (closed.length) {
      const hidden = await readClosed(engine).then(all => all.some(c => c.text === null), () => false);
      checks.push({ name: 'belief_ledger_coverage', status: 'warn', details: { closed_sources: closed, docs: DOCS },
        message: `Source ${closed.join(', ')} is closed after a restore: something in it may be what you purged after the backup was made. Until you open it, no other connection can read or change it, agents connected through MCP included.${hidden ? ` ${HIDDEN_MARKS}` : ''}`,
        fix: { argv: ['gbrain', 'beliefs', 'open'], consent: [], actor: 'user', ask_user: true, requires_exclusive: false, docs: DOCS,
          why: 'Shows what may be the purged text, asks once and opens the source. Only its owner can, at a terminal; gbrain beliefs hidden lists the same without the words.',
          user_message: `Your restored brain may contain something you purged after the backup was made, so source ${closed.join(', ')} is closed. Please run gbrain beliefs open in a terminal on this machine: it shows what may be purged text, how to delete it, and asks once before it opens the source.`,
          verify: doctorVerify('belief_ledger_coverage') } });
      return checks;
    }
    const pendingReplays = await readPendingPurgeReplays(engine, scope);
    if (pendingReplays.length) {
      const names = pendingReplays.map(p => p.source_id).join(', ');
      const pages = pendingReplays.reduce((n, p) => n + new Set([...p.marker.slugs, ...p.marker.unsealed]).size, 0);
      const sweeps = pendingReplays.reduce((n, p) => n + p.marker.derivationPurges.length, 0);
      checks.push({
        name: 'belief_ledger_coverage',
        status: 'warn',
        details: { pending_purge_replays: pendingReplays, docs: DOCS },
        message: `A restore-time purge replay for ${names} did not finish its post-commit chunk rebuilds (${pages} page(s)) or derivation sweeps (${sweeps} sweep(s)). Rebuilt pages may be unsealed or still hold pending derivation sweeps until replay is retried.`,
        fix: {
          argv: ['gbrain', 'doctor', '--only', 'belief_ledger_coverage', '--json'],
          consent: [],
          actor: 'user',
          ask_user: true,
          requires_exclusive: false,
          docs: DOCS,
          why: 'Re-running purge replay finishes the pending chunk projection rebuilds and segment derivation sweeps and clears the pending marker.',
          user_message: `Your restored brain (${names}) has an incomplete purge replay rebuild. Re-run gbrain beliefs replay-purges --apply (Postgres) or re-run gbrain backup restore (PGLite) to finish sealing the rebuilt pages.`,
          verify: doctorVerify('belief_ledger_coverage'),
        },
      });
      return checks;
    }
    const sources = (await coveredSources(engine)).filter(id => !scope || scope.includes(id));
    if (!sources.length) {
      const partial = await listOpenReplays(engine);
      if (partial.length) {
        checks.push({ name: 'belief_ledger_coverage', status: 'warn', details: { partial_purge_replays: partial, docs: DOCS },
          message: `This brain was restored from a backup, and GBrain could not confirm every purge made after it: ${partial.join(', ')}. What they purged may be readable again.`,
          fix: { argv: ['gbrain', 'beliefs', 'status', '--json'], consent: [], actor: 'user', ask_user: true, requires_exclusive: false, docs: DOCS,
            why: 'Only the user knows what those purges removed, and can look for it in this brain.',
            user_message: `Your restored brain may contain content you purged after the backup was made (purge ${partial.join(', ')}). Do you want to look for that text and purge it again?`,
            verify: doctorVerify('belief_ledger_coverage') } });
        return checks;
      }
      checks.push(infoCheck('belief_ledger_coverage', 'The belief ledger is off: no source records what this brain had recorded, and when.', 'disabled_by_choice',
        { argv: ['gbrain', 'beliefs', 'enable', '--source', scope?.[0] ?? 'default'], consent: [], actor: 'agent', ask_user: true, requires_exclusive: false, docs: DOCS,
          why: 'Enabling baselines every page of the source and records each later change; only a managed source is certified.',
          user_message: 'Do you want gbrain to keep a belief ledger (a recorded history of facts, takes and links) for this source?',
          verify: doctorVerify('belief_ledger_coverage') }));
      return checks;
    }
    const deep = ctx.tier === 'deep';
    const perSource = [];
    for (const sourceId of sources) {
      if (ctx.doFix && !ctx.dryRun) {
        await reconcileBeliefDrift(engine, sourceId, deep ? { op: 'doctor_fix' } : { op: 'doctor_fix', limit: DRIFT_SAMPLE_PAGES });
        await fillCommitMarks(engine, sourceId, { deep });
      }
      const intervals = await coverageIntervals(engine, sourceId);
      const drift = await scanBeliefDrift(engine, sourceId, { deep });
      const open = intervals.at(-1)!;
      perSource.push({ source_id: sourceId, recording: !open.stopped_at, certified: open.certified, watermark: open.watermark, baseline: open.baseline,
        intervals: intervals.length, drift: { checked: drift.checked, candidates: drift.candidates, exact: drift.exact, slugs: drift.drifted.slice(0, 10).map(d => d.slug), count: drift.drifted.length },
        drift_marks: open.drift.length, orphans: await orphanLifetimes(engine, sourceId, 5, { deep }), unmarked: (await unmarkedPublications(engine, sourceId, 1000, { deep })).length,
        restores: open.restores.filter(r => r.purge_replay && UNSAFE_REPLAY.has(r.purge_replay)),
        preimage_gaps: (await preimageGaps(engine, sourceId, { deep, limit: 10 })).map(g => ({ slug: g.slug, event_id: g.event_id, event_type: g.event_type, revision: g.revision })) });
    }
    const details = { sources: perSource, deep, docs: DOCS };
    const restore = perSource.find(s => s.restores.length);
    if (restore) {
      const r = restore.restores.at(-1)!;
      const unreplayed = r.replays.filter(x => x.outcome !== 'complete').map(x => x.request_id);
      checks.push({ name: 'belief_ledger_coverage', status: 'warn', details,
        message: `A backup restore of ${restore.source_id} at ${r.at} could not replay every purge made after the archive (${r.archived_at ?? 'unknown time'}): purge replay ${r.purge_replay}`
          + `${unreplayed.length ? ` for ${unreplayed.join(', ')}` : ''}. Content purged after the backup may be readable again.`,
        fix: { argv: ['gbrain', 'beliefs', 'status', '--source', restore.source_id, '--json'], consent: [], actor: 'user', ask_user: true, requires_exclusive: false, docs: DOCS,
          why: 'The replay reads the purge events of the original brain; only the user can say where it is, or whether to run those purges again.',
          user_message: `Your restored brain may contain content you purged after the backup was made (${restore.source_id}). Do you have the original brain available so the purges can be replayed, or should they be run again?`,
          verify: doctorVerify('belief_ledger_coverage') } });
      return checks;
    }
    const drifted = perSource.filter(s => s.drift.count || s.orphans.count || s.unmarked);
    if (drifted.length) {
      const first = drifted[0]!;
      checks.push({ name: 'belief_ledger_coverage', status: 'warn', details,
        message: drifted.map(s => `${s.source_id}: ${s.drift.count}${s.drift.exact ? '' : '+'} drifted slug(s)${s.drift.count ? ` (e.g. ${s.drift.slugs.slice(0, 3).join(', ')})` : ''}, `
          + `${s.orphans.count} orphan lifetime(s), ${s.unmarked} publication(s) without a commit mark`).join('; ')
          + '. A writer changed beliefs without appending; reconcile appends reconcile events and the drifted interval stays uncertified on a managed source.',
        fix: agentFix(['gbrain', 'beliefs', 'reconcile', '--source', first.source_id, '--json'],
          'Appends reconcile events (origin reconcile, honest recorded time) for the drifted slugs and fills missing commit marks; it changes no belief.', 'belief_ledger_coverage', { docs: DOCS }) });
      return checks;
    }
    const gapped = perSource.filter(s => s.preimage_gaps.length);
    if (gapped.length) {
      checks.push({ name: 'belief_ledger_coverage', status: 'warn', details,
        message: gapped.map(s => `${s.source_id}: ${s.preimage_gaps.length}${s.preimage_gaps.length === 10 ? '+' : ''} page transition(s) left no version of the revision they moved off`
          + ` (e.g. ${s.preimage_gaps.slice(0, 3).map(g => `${g.slug} at event ${g.event_id}`).join(', ')})`).join('; ')
          + '. A writer advanced a page\'s revision without versioning the page first, so page-at-time (known_as_of) discloses those bodies as version_missing; the body is not recoverable.',
        fix: agentFix(['gbrain', 'doctor', '--only', 'belief_ledger_coverage', '--tier', 'deep', '--json'],
          'Read-only: lists every such transition (slug, event id, revision) without the recency window, to report the writer.', 'belief_ledger_coverage', { docs: DOCS }) });
      return checks;
    }
    const pending = perSource.find(s => s.recording && !s.baseline.complete);
    if (pending) {
      checks.push({ name: 'belief_ledger_coverage', status: 'warn', details,
        message: `The belief ledger baseline of ${pending.source_id} is incomplete (${pending.baseline.pages_done} page(s) done, ${pending.baseline.pending ?? '?'} pending), so it has no watermark yet.`,
        fix: agentFix(['gbrain', 'beliefs', 'enable', '--source', pending.source_id, '--json'], 'Resumes the interrupted baseline; pages already baselined are skipped.',
          'belief_ledger_coverage', { docs: DOCS }) });
      return checks;
    }
    checks.push({ name: 'belief_ledger_coverage', status: 'ok', details,
      message: perSource.map(s => `${s.source_id}: ${s.recording ? `recording since ${s.watermark}` : 'stopped'}, ${s.certified ? 'certified (links: journaled publications only)' : 'uncertified'}`
        + `${s.drift_marks ? `, ${s.drift_marks} drift mark(s)` : ''}; no drift in ${s.drift.checked} slug(s)${s.drift.exact ? '' : ` of ${s.drift.candidates} (sampled; --tier deep checks all)`}`).join('; ') + '.' });
  } catch (error) {
    checks.push(checkError('belief_ledger_coverage', 'check the belief ledger coverage', error, { details: { docs: DOCS } }));
  }
  return checks;
}

export const beliefLedgerEntry: DoctorEntry = { name: 'belief_ledger_coverage', emits: ['belief_ledger_coverage'], run: runBeliefLedger };
