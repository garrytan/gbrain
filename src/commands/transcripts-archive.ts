/**
 * gbrain transcripts archive — the day-sliced conversation archive (GST-2768). On by default on a personal brain, offered on a shared one.
 *
 *   run                          archive the last few local days from every readable harness
 *   backfill --from D [--to D]   archive a date range, newest first, capped per run; embedding held for approval
 *   status                       readers as of the last run, pinned timezone, archived and held days (reads no session)
 *   adopt-legacy --dir <folder>  list the days an old archive folder covers (--apply records them so backfill skips them)
 *   allow <slug>                 let the archive save a day again whose page was deleted
 *   on | off                     turn the archive on or off for this brain
 *   setup-import ...             the history import gbrain setup offers on a new personal install (transcripts-archive-setup-import.ts)
 *
 * Core: src/core/transcripts/archive.ts. Trusted local CLI only; no MCP operation.
 */

import type { BrainEngine } from '../core/engine.ts';
import type { CliDispatchContext } from '../cli/command-table.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { unreadMessage } from '../core/transcripts/archive-unread.ts';

const HELP = `Usage:
  gbrain transcripts archive run [--dry-run] [--embed] [--include-guardian] [--quiet-minutes N] [--max-bytes N] [--source S] [--json]
  gbrain transcripts archive backfill --from YYYY-MM-DD [--to YYYY-MM-DD] [--dry-run] [--include-guardian] [--max-bytes N] [--source S] [--json]
  gbrain transcripts archive status [--source S] [--json]
  gbrain transcripts archive adopt-legacy --dir <folder> [--dry-run | --apply] [--source S] [--json]
  gbrain transcripts archive allow <slug> [--source S] [--json]   (save a day again whose page you deleted)
  gbrain transcripts archive on | off [--json]
  gbrain transcripts archive setup-import receipt|preview|run|decline|card ...   (the history import gbrain setup offers; --help)

Writes one redacted page per conversation per local day (conversations/<harness>/<day>/...) plus a day index
(conversations/days/<day>) into the archive source (default "conversations"). On by default on a personal brain,
where the maintenance pass runs it; "gbrain transcripts archive off" stops it, and a shared brain turns it on with
"gbrain transcripts archive on". Backfilled pages are found by their words at first. Ordinary embed runs embed them
by themselves while all of it costs at most $5 (or sync.cost_gate_min_usd, if you set it); above that they wait for
your yes ("gbrain embed --held --dry-run" shows the cost, "gbrain embed --held" approves it).
Pass --max-bytes N (e.g. 1gb, 2gb, up to 16gb) or set transcripts.archive.max_bytes to raise the Hermes SQLite store cap (Claude Code and Codex sessions have no size limit; other JSONL transcripts stay capped at 50 MiB).
Guide: docs/guides/conversation-archive.md`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function runTranscriptsArchive(engine: BrainEngine, args: string[], dispatch: Pick<CliDispatchContext, 'makeContext'> = {}): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  const json = rest.includes('--json');
  const sourceId = flag(rest, '--source');
  const out = (doc: unknown, human: () => void) => { if (json) console.log(JSON.stringify(doc, null, 2)); else human(); };
  const archive = await import('../core/transcripts/archive.ts');

  if (sub === 'setup-import') {
    const { runSetupImport } = await import('./transcripts-archive-setup-import.ts');
    return runSetupImport(engine, rest, dispatch);
  }

  if (!sub || sub === '--help' || sub === '-h' || rest.includes('--help') || rest.includes('-h')) {
    console.log(HELP);
    if (sub && sub !== '--help' && sub !== '-h' && !rest.includes('--help') && !rest.includes('-h')) setCliExitVerdict(2);
    return;
  }

  if (sub === 'on' || sub === 'off') {
    await archive.setArchiveEnabled(engine, sub === 'on');
    out({ enabled: sub === 'on' }, () => console.log(sub === 'on'
      ? 'conversation archive: on. Run "gbrain transcripts archive run" now, or "gbrain transcripts archive backfill --from <day>" for history.'
      : 'conversation archive: off. Pages already written stay; nothing new is archived.'));
    return;
  }

  if (sub === 'status') {
    const status = await archive.archiveStatus(engine, { sourceId });
    const { resolveArchiveEnabled } = await import('../core/transcripts/archive-default.ts');
    const { loadConfig } = await import('../core/config.ts');
    const why = json ? null : await resolveArchiveEnabled(engine, { config: (() => { try { return loadConfig(); } catch { return null; } })() }).then(e => e.reason, () => null);
    const upkeepOff = !json && status.enabled && !await (await import('../core/maintenance/run.ts')).upkeepEnabled(engine);
    out(status, () => {
      console.log('conversation archive: ' + (status.enabled ? 'on' : 'off') + ' (source: ' + status.source_id + ', timezone: ' + (status.timezone ?? status.configured_timezone + ', pinned at the first run') + ')');
      if (why) console.log('  why: ' + why);
      for (const h of status.harnesses) {
        const read = h.read_at ? h.conversations + ' conversation(s) read by the last ' + (h.read_mode ?? 'run') + ' (' + h.read_at + '), newest session day ' + (h.newest_session_day ?? '-') : 'not read by an archive run yet';
        console.log('  ' + h.reader.padEnd(18) + ' ' + (h.info ?? read + ', newest archived day ' + (h.newest_archived_day ?? '-')));
        const unread = unreadMessage(h.harness, h.unread);
        if (unread) console.log('    ' + unread);
      }
      console.log('  archived days: ' + status.archived_days + (status.archived_entries !== status.archived_days ? ' (' + status.archived_entries + ' entries)' : '') + (status.legacy_days ? ', covered by a legacy archive: ' + status.legacy_days : ''));
      for (const h of status.held) console.log('  held: ' + h.harness + ' ' + h.day + ' (' + h.code + ')');
      for (const d of status.deleted) if (!status.still_there.includes(d.slug)) console.log('  deleted by you, not saved again: ' + d.slug);
      for (const slug of status.still_there) {
        console.log('  purged by you, saved again since and still there: ' + slug);
        console.log('    read it first; it can be a copy of your own or hold notes of yours: gbrain get ' + slug + ' --source-id ' + status.source_id);
        console.log('    if you want it as it is, leave it: the archive doesn\'t change it');
        console.log('    to remove it for good, with anything written on it: gbrain delete ' + slug + ' --purge --source-id ' + status.source_id + ' --dry-run (prints the command)');
        console.log('    to let the archive write the whole day again in its place, what you purged included: gbrain pages unpurge ' + slug + ' --source ' + status.source_id);
      }
      for (const e of status.errors) console.log('  error on the last run' + (e.at ? ' (' + e.at + ')' : '') + ': ' + e.reader + ' ' + e.code + ': ' + e.message);
      if (status.rescope) console.log('  not kept to the owner yet (' + status.rescope.code + '): ' + status.rescope.message);
      if (upkeepOff) console.log('  maintenance.auto is false, so free upkeep does not archive by itself (an installed autopilot still does); archive now with "gbrain transcripts archive run"');
    });
    if (status.errors.length) setCliExitVerdict(1);
    return;
  }

  if (sub === 'allow') {
    const slug = rest.find((arg, i) => !arg.startsWith('--') && rest[i - 1] !== '--source');
    const { allowDeletedDay } = await import('../core/transcripts/archive-deleted.ts');
    const allowed = slug ? await allowDeletedDay(engine, (await archive.archiveStatus(engine, { sourceId, readers: [] })).source_id, slug) : null;
    if (!allowed || allowed.purged) {
      const { exitCliError, usageError } = await import('../cli/cli-error.ts');
      exitCliError(!slug ? usageError('allow needs the slug of the deleted page.', 'Run gbrain transcripts archive allow <slug>.')
        : allowed ? usageError(slug + ' was purged, so nothing changed.', 'Run gbrain pages unpurge ' + allowed.purged + ' --source ' + allowed.source_id + ' to let the archive save it again.')
        : usageError('The archive has no deleted day with the page ' + slug + ', so nothing changed.', 'gbrain transcripts archive status lists the deleted days.'), 'transcripts', { json });
      return;
    }
    out(allowed, () => console.log('The archive may save ' + allowed.slug + ' again. Save it now with "gbrain transcripts archive backfill --from ' + allowed.day + ' --to ' + allowed.day + '" while the chat file still exists.'));
    return;
  }

  if (sub === 'adopt-legacy') {
    const dir = flag(rest, '--dir');
    if (!dir) {
      const { exitCliError, usageError } = await import('../cli/cli-error.ts');
      exitCliError(usageError('adopt-legacy needs --dir <folder>.', 'Run gbrain transcripts archive adopt-legacy --dir <old archive folder> --dry-run.'), 'transcripts', { json });
      return;
    }
    const result = await archive.adoptLegacyArchive(engine, { dir, apply: rest.includes('--apply'), sourceId });
    out(result, () => {
      console.log((result.applied ? 'adopted' : 'would adopt (dry run; pass --apply to record)') + ' ' + result.covered.length + ' day(s) from ' + result.dir);
      for (const [h, n] of Object.entries(result.by_harness)) console.log('  ' + (h === '*' ? 'every harness' : h).padEnd(14) + ' ' + n + ' day(s)');
      console.log('The old files are left as they are. Remove the old scheduled script yourself, then run "gbrain transcripts archive backfill --from <day>" for the gap.');
    });
    return;
  }

  if (sub !== 'run' && sub !== 'backfill') {
    console.log(HELP);
    setCliExitVerdict(2);
    return;
  }
  const dryRun = rest.includes('--dry-run');
  const embed = rest.includes('--embed');
  if (embed && sub === 'backfill') {
    const { exitCliError, usageError } = await import('../cli/cli-error.ts');
    exitCliError(usageError('--embed is only supported on "gbrain transcripts archive run", not backfill.', 'Run "gbrain transcripts archive backfill" first, then approve cost with "gbrain embed --held --dry-run".'), 'transcripts', { json });
    return;
  }
  const hasQuietFlag = rest.includes('--quiet-minutes');
  const quietRaw = flag(rest, '--quiet-minutes');
  let quietMinutes: number | undefined;
  if (hasQuietFlag) {
    const trimmed = quietRaw?.trim() ?? '';
    const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      const { exitCliError, usageError } = await import('../cli/cli-error.ts');
      exitCliError(usageError(`--quiet-minutes must be a non-negative integer (got '${quietRaw ?? ''}').`, 'Pass an integer >= 0 (e.g. --quiet-minutes 0).'), 'transcripts', { json });
      return;
    }
    quietMinutes = parsed;
  }
  const hasMaxBytesFlag = rest.includes('--max-bytes');
  let maxBytes: number | undefined;
  if (hasMaxBytesFlag) {
    const { parseTranscriptMaxBytes } = await import('../core/transcripts/byte-cap.ts');
    const parsed = parseTranscriptMaxBytes(flag(rest, '--max-bytes'), '--max-bytes');
    if (!parsed.ok) {
      const { exitCliError, usageError } = await import('../cli/cli-error.ts');
      exitCliError(usageError(parsed.error, 'Pass a valid size such as --max-bytes 1gb or --max-bytes 2gb (up to 16gb).'), 'transcripts', { json });
      return;
    }
    maxBytes = parsed.bytes;
  }
  const makeContext = dispatch.makeContext;
  const includeGuardian = rest.includes('--include-guardian');
  const result = await archive.runTranscriptArchive(engine, {
    mode: sub, dryRun, sourceId,
    ...(embed ? { embed: true } : {}),
    ...(includeGuardian ? { includeGuardian: true } : {}),
    ...(quietMinutes !== undefined ? { quietMinutes } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(makeContext ? { makeContext: (source: string) => makeContext(engine, { source }) } : {}),
    ...(sub === 'backfill' ? { from: flag(rest, '--from'), to: flag(rest, '--to') } : {}),
  });
  out(result, () => {
    if (result.message) console.log(result.message);
    if (result.fix?.argv) console.log('  next: ' + result.fix.argv.join(' '));
    if (!result.enabled && !result.dry_run) return;
    console.log('conversation archive ' + sub + (result.dry_run ? ' (dry run)' : '') + ': ' + result.from + ' to ' + result.to + ' in ' + result.timezone + ', source ' + result.source_id + ' (' + result.write_mode + ')');
    console.log('  days written ' + result.written + ', unchanged ' + result.unchanged + ', held ' + result.held + ', planned ' + result.planned + ', covered by legacy ' + result.skipped_legacy);
    const redacted = result.days.filter(d => (d.redactions ?? 0) > 0);
    if (redacted.length) console.log('  redacted values on ' + redacted.length + ' page(s): ' + redacted.map(d => d.slug + ' (' + d.redactions + ')').join(', '));
    for (const d of result.days.filter(d => d.status === 'held')) console.log('  held: ' + d.harness + ' ' + d.day + ' (' + d.code + ')');
    for (const line of result.info) console.log('  ' + line);
    for (const [harness, unread] of Object.entries(result.unread ?? {})) console.log('  ' + unreadMessage(harness, unread));
    for (const e of result.errors) console.log('  error: ' + (e.reader ?? e.harness + (e.day ? ' ' + e.day : '')) + ' ' + e.code + ': ' + e.message);
    if (result.embedded) {
      const suffix = result.embedded.aborted
        ? ' (aborted)'
        : result.embedded.failed
          ? ' (' + result.embedded.failed + ' batch failure(s))'
          : '';
      console.log(result.embedded.skipped
        ? '  embedding skipped (' + result.embedded.skipped + ')'
        : '  embedded ' + result.embedded.pages + ' page(s), ' + result.embedded.chunks + ' chunk(s)' + suffix);
    }
    if (sub === 'backfill' && result.written) console.log('  backfilled pages are found by their words for now; the next embed runs embed them by themselves while all of it costs at most $5 (or sync.cost_gate_min_usd), and ask first above that; see the cost with: gbrain embed --held --dry-run');
  });
  if (result.errors.length) setCliExitVerdict(1);
}
