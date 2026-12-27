/**
 * `gbrain notices mute <code>` / `unmute <code>` / `list [--json]` /
 * `week1 <dismiss|later|status> [--json]` (agent contract v1, A6). The trusted
 * local owner's mutes and week-1 discovery controls run engine-free so they
 * never contend with a resident PGLite `gbrain serve`.
 */
import { jsonRequested, writeStdoutFinal, setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { mutedNoticeCodes, setNoticeMuted, unmuteNoticeForOwner } from '../../core/notice-ledger.ts';
import { MUTEABLE_NOTICE_CODES } from '../../core/ops/notices.ts';
import { opError } from '../../core/ops/contract.ts';
import { usageError, writeCliError } from '../cli-error.ts';
import { dismissWeek1Discovery, snoozeWeek1Discovery, week1DiscoveryStatus } from '../../core/onboard/week1-discovery.ts';

const HELP = `Usage:
  gbrain notices <mute|unmute> <code> [--json]
  gbrain notices list [--json]
  gbrain notices week1 <dismiss|later|status> [--json]

Mute a coaching or info notice (or the first_run_decisions ask) for every
agent connected to this brain. Unmute clears the owner's mute and the one set
through mute_notice on the stdio MCP pipe. Other safety, degraded and ask
notices always show.
week1 manages the one-time week-one terminal discovery tip engine-free:
  dismiss  Permanently dismiss the tip for this brain (idempotent)
  later    Snooze the tip once for 7 days
  status   Inspect whether the tip is eligible, shown, snoozed, dismissed, or muted
Muteable codes: ${MUTEABLE_NOTICE_CODES.join(', ')}
`;

const HELP_SUGGESTION = 'Run: gbrain notices --help';

function failUsageJson(message: string): void {
  setCliExitVerdict(writeCliError(usageError(message, HELP_SUGGESTION), 'notices', { json: true }));
}

export async function run(args: string[]): Promise<void> {
  const [sub, arg2] = args.filter(a => !a.startsWith('-'));
  const json = jsonRequested(args);
  if (args.includes('--help') || args.includes('-h')) {
    await writeStdoutFinal(HELP);
    return;
  }
  if (!sub) {
    if (json) {
      failUsageJson('Missing notices subcommand.');
      return;
    }
    await writeStdoutFinal(HELP);
    setCliExitVerdict(2);
    return;
  }
  if (sub === 'list') {
    const muted = [...mutedNoticeCodes('stdio')].sort();
    await writeStdoutFinal(json ? `${JSON.stringify({ muted, muteable: MUTEABLE_NOTICE_CODES }, null, 2)}\n` : `${muted.length ? muted.join('\n') : '(no muted notices)'}\n`);
    return;
  }
  if (sub === 'week1') {
    if (arg2 === 'status') {
      const s = week1DiscoveryStatus();
      if (json) {
        await writeStdoutFinal(`${JSON.stringify(s, null, 2)}\n`);
      } else {
        const lines = [
          `Week-one discovery: ${s.eligible ? 'eligible' : `off (${s.reason})`}`,
          `Age: ${s.age_days === null ? 'unknown' : `${s.age_days}d${s.age_source ? ` (${s.age_source})` : ''}`}; shown: ${s.shown_count}; snoozes: ${s.snooze_count}/1`,
          ...(s.snoozed_until ? [`Snoozed until: ${s.snoozed_until}`] : []),
          ...(s.dismissed_at ? [`Dismissed at: ${s.dismissed_at}`] : []),
          `Muted: ${s.muted ? 'yes' : 'no'}`,
        ];
        await writeStdoutFinal(`${lines.join('\n')}\n`);
      }
      return;
    }
    if (arg2 === 'dismiss') {
      const r = dismissWeek1Discovery();
      if (!r.ok) {
        setCliExitVerdict(writeCliError(opError(r.code, r.message, r.suggestion, {
          why: r.why,
          fix: { argv: r.fix_command.split(' '), consent: [], actor: 'user', requires_exclusive: false, why: r.why },
        }), 'notices', { json, extra: { side_effect: r.side_effect, recovery: r.fix_command } }));
        return;
      }
      await writeStdoutFinal(json
        ? `${JSON.stringify(r, null, 2)}\n`
        : `Week-one discovery tip dismissed${r.already ? ' (already dismissed)' : ''}.\n`);
      return;
    }
    if (arg2 === 'later') {
      const r = snoozeWeek1Discovery();
      if (!r.ok) {
        setCliExitVerdict(writeCliError(opError(r.code, r.message, r.suggestion, {
          why: r.why,
          fix: { argv: r.fix_command.split(' '), consent: [], actor: 'user', requires_exclusive: false, why: r.why },
        }), 'notices', { json, extra: { side_effect: r.side_effect, recovery: r.fix_command } }));
        return;
      }
      await writeStdoutFinal(json
        ? `${JSON.stringify(r, null, 2)}\n`
        : `Week-one discovery tip snoozed for 7 days (until ${r.snoozed_until}).\n`);
      return;
    }
    if (json) {
      failUsageJson(arg2 ? `Unknown week1 action: ${arg2}.` : 'Missing week1 action.');
      return;
    }
    console.error(`Unknown week1 action. ${HELP}`);
    setCliExitVerdict(2);
    return;
  }
  const code = arg2;
  if ((sub !== 'mute' && sub !== 'unmute') || !code || !MUTEABLE_NOTICE_CODES.includes(code)) {
    if (json) {
      const msg = (sub !== 'mute' && sub !== 'unmute')
        ? `Unknown notices subcommand: ${sub}.`
        : !code
          ? `Missing notice code for '${sub}'.`
          : `Unknown notice code: ${code}.`;
      failUsageJson(msg);
      return;
    }
    console.error(`Unknown notice or subcommand. ${HELP}`);
    setCliExitVerdict(2);
    return;
  }
  const muted = sub === 'mute' ? setNoticeMuted(code, true) : unmuteNoticeForOwner(code);
  await writeStdoutFinal(json ? `${JSON.stringify({ code, muted: sub === 'mute', muted_codes: muted }, null, 2)}\n` : `${sub === 'mute' ? 'Muted' : 'Unmuted'} ${code}.\n`);
}
