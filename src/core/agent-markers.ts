/**
 * The one builder for `[AGENT] … [/AGENT]` blocks with an optional fenced
 * `[SHOW USER] … [/SHOW USER]` relay (agent operator contract v1, A6
 * markers). Every other module asks this one for marker text, so the format
 * cannot fork; a grep test pins that markers come only from here.
 *
 * Every interpolated value passes through inertText(): newlines flatten and
 * marker tokens lose their opening bracket, so a page title or model name
 * cannot open or close a block. Field names come from the fixed vocabulary.
 */
import { actionSteps, commandUnavailable, inertText, invalidArgument, MAX_USER_MESSAGE, shellQuote, type Decision, type DecisionOption, type RenderedAction, type RenderedNotice } from './agent-output.ts';

/** What a capped line prints instead of a command that does not fit whole (GCH5-05: never a cut command). */
export const COMMAND_TOO_LONG = '(the command is too long for this line; read it from --json)';

/**
 * GCH5-05: `prefix` plus the whole command when the line fits in `max`, else `prefix` plus COMMAND_TOO_LONG. A
 * command is built by shellQuote, so inertText leaves it unchanged; the only thing that could change it is a cut.
 */
export function commandField(prefix: string, command: string, max: number = MAX_FIELD): string {
  return prefix.length + command.length <= max ? `${prefix}${command}` : `${prefix}${COMMAND_TOO_LONG}`;
}

/** The command text for argv a renderer did not build: the unavailable sentence for argv no shell can carry. */
export function argvCommand(argv: readonly string[]): { command: string } | { unavailable: string } {
  const bad = invalidArgument(argv);
  return bad ? { unavailable: commandUnavailable(bad) } : { command: shellQuote(argv) };
}

/** A rendered action's command for a capped line: whole, the too-long note, or the unavailable note when argv has no command. */
export function actionCommandField(prefix: string, fix: Pick<RenderedAction, 'argv' | 'command'>, max: number = MAX_FIELD): string | undefined {
  if (fix.command) return commandField(prefix, fix.command, max);
  if (fix.argv?.length) return `${prefix}(command unavailable; why says which argument, --json shows the exact argv)`;
  return undefined;
}

/** One decision option line body: `<id>: <label>`, plus the command that applies it. */
function optionText(o: DecisionOption): string {
  const head = `${inertText(o.id, 80)}: ${inertText(o.label, MAX_FIELD)}`;
  if (!o.argv?.length) return head;
  const run = argvCommand(o.argv);
  return `${head} (run: ${'command' in run ? commandField('', run.command) : inertText(run.unavailable, MAX_FIELD)})`;
}

export const AGENT_FIELDS = ['ask', 'why', 'risk', 'consent', 'actor', 'next', 'if_yes', 'if_no', 'verify'] as const;
export type AgentField = (typeof AGENT_FIELDS)[number];

const MAX_FIELD = 1_000;
/** The cap agentBlock puts on each field; a caller that fits a command into a field budgets against it. */
export const AGENT_FIELD_MAX = MAX_FIELD;
const MAX_SHOW_USER = MAX_USER_MESSAGE;

const BARE_PROTOCOL_NEXT = /^(?:ask_user|tell_user_to_run|run|wait|report)$/;
const PROTOCOL_NEXT_PREFIX = /^(?:ask_user|tell_user_to_run|run|wait|report):\s*/;

/** `[AGENT]` block, fields in vocabulary order, empty ones skipped; the relay text is fenced inside it. */
export function agentBlock(fields: Partial<Record<AgentField, string>>, opts: { showUser?: string; decisions?: readonly Decision[] } = {}): string {
  const lines = ['[AGENT]'];
  for (const name of AGENT_FIELDS) {
    const value = fields[name];
    if (value) lines.push(`${name}: ${inertText(value, MAX_FIELD)}`);
  }
  (opts.decisions ?? []).forEach((d, i) => {
    lines.push(`${i + 1}. ${inertText(d.question, MAX_FIELD)} (id: ${inertText(d.id, 80)})`);
    for (const o of d.options) lines.push(`   - ${optionText(o)}`);
    if (d.recommended) lines.push(`   recommended: ${inertText(d.recommended, 80)}`);
    lines.push(`   default: ${inertText(d.default, 80)} — ${inertText(d.default_reason, MAX_FIELD)}`);
  });
  if (opts.showUser) lines.push('[SHOW USER]', inertText(opts.showUser, MAX_SHOW_USER), '[/SHOW USER]');
  lines.push('[/AGENT]');
  return `${lines.join('\n')}\n`;
}

/** Lossless plain-text rendering of a directive for an interactive human terminal (no `[AGENT]` or `[SHOW USER]` tags). */
export function humanBlock(fields: Partial<Record<AgentField, string>>, opts: { showUser?: string; decisions?: readonly Decision[] } = {}): string {
  const lines: string[] = [];
  const showUser = opts.showUser ? inertText(opts.showUser, MAX_SHOW_USER) : '';
  const ask = fields.ask ? inertText(fields.ask, MAX_FIELD) : '';
  if (showUser) lines.push(showUser);
  if (ask && ask !== showUser) lines.push(ask);
  if (fields.why) {
    const why = inertText(fields.why, MAX_FIELD);
    lines.push(lines.length > 0 ? `  Why: ${why}` : why);
  }
  if (fields.risk) lines.push(`  Risk: ${inertText(fields.risk, MAX_FIELD)}`);
  if (fields.consent) {
    const trimmedConsent = fields.consent.trim();
    const noneDetail = /^none\s*\((.+)\)$/i.exec(trimmedConsent);
    if (noneDetail) {
      lines.push(`  Cost/effects: ${inertText(noneDetail[1], MAX_FIELD)}`);
    } else if (!/^none$/i.test(trimmedConsent)) {
      const consentLabel = /^run(?::|$)/.test(fields.next?.trim() ?? '') ? 'Cost/effects' : 'Requires approval';
      lines.push(`  ${consentLabel}: ${inertText(fields.consent, MAX_FIELD)}`);
    }
  }
  if (fields.next) {
    const rawNext = inertText(fields.next, MAX_FIELD).trim();
    if (rawNext && !BARE_PROTOCOL_NEXT.test(rawNext)) {
      lines.push(`  Next: ${rawNext.replace(PROTOCOL_NEXT_PREFIX, '')}`);
    }
  }
  if (fields.if_yes) lines.push(`  To proceed: ${inertText(fields.if_yes, MAX_FIELD)}`);
  if (fields.if_no) lines.push(`  If declined: ${inertText(fields.if_no, MAX_FIELD)}`);
  if (fields.verify) lines.push(`  Verify: ${inertText(fields.verify, MAX_FIELD)}`);
  (opts.decisions ?? []).forEach((d, i) => {
    lines.push(`${i + 1}. ${inertText(d.question, MAX_FIELD)}`);
    for (const o of d.options) lines.push(`   - ${optionText(o)}`);
    if (d.recommended) lines.push(`   recommended: ${inertText(d.recommended, 80)}`);
    lines.push(`   default: ${inertText(d.default, 80)} — ${inertText(d.default_reason, MAX_FIELD)}`);
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** Render `humanBlock` for an interactive human terminal, or `agentBlock` for non-TTY / agent callers. */
export function directiveBlock(
  fields: Partial<Record<AgentField, string>>,
  opts: { showUser?: string; decisions?: readonly Decision[]; human?: boolean } = {},
): string {
  return opts.human ? humanBlock(fields, opts) : agentBlock(fields, opts);
}

/**
 * CLI notice channel (A6): TTY → readable stderr lines; non-TTY human → one
 * `[AGENT]` block per notice (stdout, or stderr when the command's stdout is
 * data); `--json` → the caller puts the rendered notices under `notices` in
 * its final document (nothing is written here).
 */
export function renderCliNotices(notices: readonly RenderedNotice[], opts: { json: boolean; tty: boolean; stdoutIsData?: boolean }):
  { stdout?: string; stderr?: string; json?: RenderedNotice[] } {
  if (notices.length === 0) return {};
  if (opts.json) return { json: [...notices] };
  if (opts.tty) {
    const lines = notices.flatMap(n => {
      const steps = n.fix ? actionSteps(n.fix) : [];
      // No cap on a TTY line, so each command prints whole; argv with no command says so (GCH5-05).
      const unavailable = steps.length === 0 && n.fix ? actionCommandField('  Fix: ', n.fix, Infinity) : undefined;
      return [
        `Note [${n.code}]: ${n.why}`,
        ...(steps.length > 0 ? [`  Fix: ${steps[0]}`, ...steps.slice(1).map(s => `  Then: ${s}`)] : unavailable ? [unavailable] : []),
        ...(n.decisions ?? []).flatMap(d => [
          `  ${inertText(d.question, MAX_FIELD)} (default: ${inertText(d.default, 80)}${d.recommended ? `, recommended: ${inertText(d.recommended, 80)}` : ''})`,
          ...d.options.map(o => `    - ${optionText(o)}`),
        ]),
      ];
    });
    return { stderr: `${lines.join('\n')}\n` };
  }
  const blocks = notices.map(n => {
    const steps = n.fix ? actionSteps(n.fix) : [];
    const cmdText = steps.join(' && ');
    // A capped line prints the chained command whole or the too-long note, never a cut command (GCH5-05).
    const next = !n.fix ? undefined
      : cmdText ? commandField(`${n.fix.next}: `, cmdText)
      : actionCommandField(`${n.fix.next}: `, n.fix) ?? n.fix.next;
    return agentBlock({
      why: `[${n.code}] ${n.why}`,
      next,
      consent: n.fix?.consent.length ? n.fix.consent.join(', ') : undefined,
      actor: n.fix?.actor,
    }, { showUser: n.user_message, decisions: n.decisions });
  }).join('');
  return opts.stdoutIsData ? { stderr: blocks } : { stdout: blocks };
}
