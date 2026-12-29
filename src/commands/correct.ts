/**
 * gbrain correct (agent platform C2): the CLI form of the correct op.
 *
 *   gbrain correct "<rule>" [--fact-id N] [--corrected-fact "<text>"] [--entity <slug>] [--scope me|team]
 *                  [--question "<q>" --expect a,b --reject c] [--source <id>] [--request-id <id>] [--json]
 *   gbrain correct --scoped "<correction>" [--sends draft-only|ask-first|never] [--replaces <fact number>] [--entity <slug>] [--provenance "<where>"] [--source <id>] [--json]
 *   gbrain correct status <receipt>
 *   gbrain correct resume <receipt>
 *
 * Trusted local op dispatch (handleToolCall). Run by the owner at a terminal with no agent marker, it asks for a
 * short code and the rule joins the standing-rules section at once; otherwise the rule is saved active and the
 * receipt names the gbrain rules approve command.
 */
import type { BrainEngine } from '../core/engine.ts';
import { handleToolCall } from '../mcp/server.ts';
import { unlessNamed } from '../cli/current-source.ts';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { rustNextRefusal } from '../core/rust-next/refusal.ts';
import { ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';

export { CORRECT_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export function printUsage(): void {
  process.stdout.write([
    'gbrain correct — save the user\'s correction as a standing rule and fix the fact it corrects',
    '  correct "<rule>" [--fact-id N] [--corrected-fact "<text>"] [--entity <slug>] [--scope me|team]',
    '                   [--question "<q>" --expect a,b --reject c] [--source <id>] [--request-id <id>] [--json]',
    '      writes the rule (proposed), supersedes fact N with --corrected-fact or withdraws it (never purges),',
    '      then makes the rule active; at your own terminal it asks for a short code so your agents load it',
    '  correct --scoped "<correction>" [--sends draft-only|ask-first|never] [--replaces <fact number>] [--entity <slug>] [--provenance "<where>"] [--json]',
    '      your own brain only: once you type the short code, later Claude Code and Codex prompts it fits show it',
    '      with its date and source; --sends also holds matching sends, --replaces retires the saved correction you name',
    '  correct status <receipt> [--json]   where a correction stands and what is next',
    '  correct resume <receipt> [--json]   run the steps a stopped correction has not committed',
    '  correct explain [--project <id>] [--entity <slug>] [--room <key>] [--action <class>] [--limit N] [--json]',
    '      local-only diagnostics: active correction_mode, owner-direct scoped rules, and shadow telemetry counters',
    '',
    'Docs: docs/guides/standing-rules.md',
  ].join('\n') + '\n');
}

const CORRECT_FLAGS: Readonly<Record<string, string>> = {
  '--fact-id': 'fact_id', '--corrected-fact': 'corrected_fact', '--entity': 'entity', '--scope': 'scope', '--question': 'question',
  '--expect': 'expect', '--reject': 'reject', '--source': 'source_id', '--request-id': 'request_id', '--provenance': 'provenance',
};

const SCOPED_FLAGS: Readonly<Record<string, string>> = {
  '--entity': 'entity', '--provenance': 'provenance', '--source': 'source_id', '--request-id': 'request_id', '--sends': 'sends', '--replaces': 'replaces',
};

const EXPLAIN_FLAGS: Readonly<Record<string, string>> = {
  '--source': 'source_id', '--entity': 'entity', '--project': 'project_id', '--room': 'room_key', '--action': 'action_class', '--limit': 'limit',
};

function parse(args: string[], allowedFlags: Readonly<Record<string, string>>): { values: Record<string, string>; words: string[] } {
  const values: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) { words.push(a); continue; }
    const name = allowedFlags[a];
    if (!name) throw usageError(`Unknown flag for gbrain correct: ${a}.`, `Use one of: ${Object.keys(allowedFlags).join(', ')}, --json.`, { code: 'unknown_flag' });
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) throw usageError(`${a} needs a value.`, 'Example: gbrain correct "Alice-example is VP Engineering; never call her the CTO." --fact-id 42 --corrected-fact "Alice-example is VP Engineering."');
    values[name] = v; i++;
  }
  return { values, words };
}

function firstPositionalWord(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) return a;
    if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) i++;
  }
  return undefined;
}

function humanExplain(r: Record<string, any>): string {
  const shadow = r.shadow_telemetry ?? {};
  const lines = [
    ...(r.eligible ? [] : [`This brain isn't eligible for private owner corrections, because ${r.ineligible_why}. None are saved or shown here.`]),
    `Correction mode: ${r.mode} (source: ${r.source_id}, personal_tenancy_ok: ${r.personal_tenancy_ok})`,
    `Active corrections: ${r.active_rule_count ?? 'not counted'}${r.diagnostic ? ` (${r.diagnostic})` : ''}`,
    `Shadow telemetry: turns=${shadow.total_turns ?? 0} would_inject=${shadow.would_inject_turns ?? 0} silent=${shadow.silent_turns ?? 0} wrong_room=${shadow.wrong_room_blocked_turns ?? 0} non_personal=${shadow.non_personal_blocked_turns ?? 0} degraded=${shadow.degraded_turns ?? 0} p95_ms=${shadow.p95_duration_ms ?? 0}`,
  ];
  for (const rule of Array.isArray(r.active_rules) ? r.active_rules : []) {
    lines.push(`- [fact #${rule.fact_id} · ${rule.disposition}] ${rule.claim} (${rule.provenance_display})`);
  }
  return lines.join('\n');
}

export function human(r: Record<string, any>): string {
  const lines = [`Correction ${r.receipt_id}: ${r.state}${r.step ? ` at the ${r.step} step` : ''}. Rule ${r.rule_id} is ${r.effect?.rule}; fact ${r.effect?.fact}.`];
  if (r.scoped) lines.push(r.scoped.saved ? `Later Claude Code and Codex sessions show it with ${r.scoped.shown_with} (fact ${r.scoped.fact_id}). Undo: ${r.scoped.undo.join(' ')}` : 'It is not shown to your agents until you approve it.');
  if (r.effect?.standing) lines.push('Your agents load it in their standing rules.');
  if (r.next) lines.push(`Next (${r.next.who}): ${r.next.argv?.join(' ') ?? ''}${r.next.why ? ` — ${r.next.why}` : ''}`);
  return lines.join('\n');
}

/** `call` runs `correct` where there is no SQL engine. */
export async function runCorrectCli(engine: BrainEngine | null, args: string[], call?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<void> {
  const json = args.includes('--json');
  if (!args.length || subcommandHelpRequested(args, ROUTERS.correct)) { printUsage(); return; }
  let invokeStartedAt: number | null = null;
  let isStatusRead = false;
  try {
    const isScoped = args.includes('--scoped');
    const filtered = args.filter(a => a !== '--json' && !(isScoped && a === '--scoped'));
    const isExplain = firstPositionalWord(filtered) === 'explain';
    const { values, words } = parse(filtered, isExplain ? EXPLAIN_FLAGS : isScoped ? SCOPED_FLAGS : CORRECT_FLAGS);
    let params: Record<string, unknown>;
    const other = isExplain ? 'explain' : isScoped ? '--scoped' : words[0] === 'resume' ? 'resume' : values.question !== undefined ? '--question' : undefined;
    if (call && other) throw rustNextRefusal(`\`gbrain correct ${other}\``);
    if (words[0] === 'explain') {
      let parsedLimit: number | undefined;
      if (values.limit !== undefined) {
        if (!/^\d+$/.test(values.limit)) {
          throw usageError(`--limit must be a positive integer (got "${values.limit}").`, 'Example: gbrain correct explain --limit 50 --json');
        }
        parsedLimit = Number.parseInt(values.limit, 10);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
          throw usageError(`--limit must be a positive integer (got "${values.limit}").`, 'Example: gbrain correct explain --limit 50 --json');
        }
      }
      const explainParams: Record<string, unknown> = {
        ...(values.source_id ? { source_id: values.source_id } : {}),
        ...(values.project_id ? { project_id: values.project_id } : {}),
        ...(values.entity ? { entity_slug: values.entity } : {}),
        ...(values.room_key ? { room_key: values.room_key } : {}),
        ...(values.action_class ? { action_class: values.action_class } : {}),
        ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
      };
      const result = await handleToolCall(engine!, 'correct_explain', explainParams, await unlessNamed(engine!, values.source_id)) as Record<string, unknown>;
      process.stdout.write((json ? JSON.stringify(result, null, 2) : humanExplain(result)) + '\n');
      return;
    }
    if (isScoped) {
      const correction = words.join(' ').trim();
      if (!correction) throw usageError('gbrain correct --scoped needs the correction in your words.', 'Example: gbrain correct --scoped "Prepare the weekly update as a draft only, never send it automatically."');
      params = { correction, ...values };
    } else if (words[0] === 'status' || words[0] === 'resume') {
      if (!words[1]) throw usageError(`gbrain correct ${words[0]} needs a receipt id.`, `Usage: gbrain correct ${words[0]} <receipt>`);
      isStatusRead = words[0] === 'status';
      params = { receipt_id: words[1], ...(words[0] === 'resume' ? { resume: true } : {}) };
    } else {
      const rule = words.join(' ').trim();
      if (!rule) throw usageError('gbrain correct needs the rule text.', 'Example: gbrain correct "Never call alice-example the CTO." --fact-id 42');
      const { question, expect, reject, ...rest } = values;
      const list = (s?: string) => (s ?? '').split(',').map(x => x.trim()).filter(Boolean);
      params = { rule, ...rest, ...(question ? { checks: [{ question, expect: list(expect), reject: list(reject) }] } : {}) };
    }
    invokeStartedAt = Date.now();
    // A receipt carries its own source, so status and resume never need the current one.
    const operation = isScoped ? 'save_scoped_correction' : 'correct';
    const source = call || params.receipt_id ? undefined : await unlessNamed(engine!, values.source_id, { name: operation, mutating: true });
    const result = call ? await call(params) : await handleToolCall(engine!, operation, params, source) as Record<string, unknown>;
    process.stdout.write((json ? JSON.stringify(result, null, 2) : human(result)) + '\n');
    const enforced = process.env.GBRAIN_ENFORCED_MEMBER !== undefined;
    if (!enforced && engine) {
      await import('../core/episodes/live-hooks.ts').then((m) => m.recordCorrectCliEpisodeOutcome({
        enforced: false,
        engine,
        startedAtMs: invokeStartedAt!,
        isStatusRead,
        ok: true,
        result,
      })).catch(() => undefined); // silent-read-ok: best-effort CLI hook
    }
  } catch (e) {
    if (engine && invokeStartedAt !== null && process.env.GBRAIN_ENFORCED_MEMBER === undefined) {
      await import('../core/episodes/live-hooks.ts').then(async (m) => {
        m.recordCorrectCliEpisodeOutcome({
          enforced: false,
          engine,
          startedAtMs: invokeStartedAt!,
          isStatusRead,
          ok: false,
          error: e,
        });
        await m.drainPersonalEpisodeHooks(500);
      }).catch(() => undefined); // silent-read-ok: best-effort CLI error hook
    }
    exitCliError(e, 'correct', { json });
  }
}
