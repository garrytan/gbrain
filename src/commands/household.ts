/**
 * gbrain household — household records (agent platform plan, lane 2, H1).
 *
 *   gbrain household due  [--window <days>] [--kinds bill,supply] [--include at_risk|due|all] [--about <slug>]
 *                         [--handled-by <who>] [--as-of YYYY-MM-DD] [--limit N] [--source <id>] [--json]
 *   gbrain household add  <kind> --title <t> [record flags] [--json]
 *   gbrain household mark <slug> <event> [--on YYYY-MM-DD] [--due YYYY-MM-DD] [--note <text>] [--json]
 *   gbrain household list [--source <id>] [--json]
 *   gbrain household replace [--about <slug> [--role <role>]] [--source <id>] [--json]
 *   gbrain household template [...]   H2's household template (household-template.ts)
 *
 * Every path dispatches through the trusted-local op layer (handleToolCall, remote: false), so the CLI and MCP share
 * one behavior. GBrain never acts: nothing here buys, pays, books, calls or sends.
 */
import type { BrainEngine } from '../core/engine.ts';
import { handleToolCall } from '../mcp/server.ts';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { HOUSEHOLD_SUBCOMMANDS, ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';
import { HOUSEHOLD_EVENTS } from '../core/ops/household.ts';
import { HOUSEHOLD_KINDS } from '../core/household/record.ts';
import { runHouseholdTemplate } from './household-template.ts';

export { HOUSEHOLD_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

const ADD_SHAPES: Record<string, string> = {
  bill: 'gbrain household add bill --title "Water" --due 2026-12-03 --recurs monthly --amount 60 USD',
  supply: 'gbrain household add supply --title "Coffee beans" --cadence 14d --last-done 2026-11-20',
  birthday: 'gbrain household add birthday --title "Alice birthday" --on 03-14 --about people/alice-example',
  deadline: 'gbrain household add deadline --title "Field trip form" --due 2026-12-02 --school --about people/robin-example --child',
  appointment: 'gbrain household add appointment --title "Dentist" --cadence 6m --last-done 2026-06-15',
  return: 'gbrain household add return --title "Winter boots" --due 2026-12-03',
  credit: 'gbrain household add credit --title "Store credit" --due 2027-01-31 --amount 25 USD',
  renewal: 'gbrain household add renewal --title "Streaming plan" --cancel-by 2026-12-04 --renews-on 2026-12-05 --recurs monthly --amount 15 USD',
};

export function printUsage(): void {
  process.stdout.write([
    'gbrain household — bills, supplies, birthdays, school deadlines, returns, credits and renewals, at home or for a team',
    '  due     [--window <days>] [--kinds bill,supply] [--include at_risk|due|all] [--about <slug>] [--handled-by <who>]',
    '          [--as-of YYYY-MM-DD] [--limit N] [--source <id>] [--json]     what is overdue, at risk or coming up',
    '  add     <kind> --title <title> [--due D] [--recurs none|weekly|monthly|quarterly|yearly] [--cadence 30d] [--last-done D]',
    '          [--on MM-DD] [--lead-days N] [--amount N CUR] [--about slug,slug] [--about-role adult|child|helper|pet|home|other]',
    '          [--child] [--handled-by who] [--gift none|ideas|bought|given] [--proposed-verb v] [--proposed-note text]',
    '          [--cancel-by D] [--renews-on D] [--team <group>] [--audience adults|team] [--school] [--note text] [--slug name] [--source <id>] [--json]',
    `  mark    <slug> <event> [--on D] [--due D] [--note text] [--json]   events: ${HOUSEHOLD_EVENTS.join(', ')}`,
    '  list    [--source <id>] [--json]                                     every record, ranked',
    '  replace [--about slug,slug [--role adult|child|helper|pet|home|other]] [--source <id>] [--json]',
    '          recompute record readers from the placement table; --about narrows the records about a subject to adults first',
    '  template [--household-members role:id,...|none] [--owner <id>] [--source <id>] [--harness <h>] [--yes] [--json]',
    '          the household template (members, groups, folder rules, one 0600 key file per member); preview first, --yes applies',
    '  template --status [--receipt <id>] | --resume <receipt id> --yes      the run\'s receipt with a read proof per member; finish a run',
    '',
    `Kinds: ${HOUSEHOLD_KINDS.join(', ')}. One example per kind:`,
    ...Object.values(ADD_SHAPES).map(s => `  ${s}`),
    'A team record (read by the owner and the team\'s access group, under team/<group>/due/): add --team <group>, e.g.',
    '  gbrain household add deadline --title "Quarterly report" --due 2026-12-03 --team team-a',
    'What needs you this week at home and on your teams: gbrain at-risk [--audience home|team|all] [--team <group>] [--window-days N]',
    '',
    'GBrain never buys, pays, books, calls or sends: every proposed action needs your yes. Docs: docs/guides/household.md',
  ].join('\n') + '\n');
}

/** Every flag the household subcommands read, and the op param each one fills. */
const FLAGS: Readonly<Record<string, string>> = {
  '--title': 'title', '--slug': 'slug', '--about': 'about', '--about-role': 'about_role', '--child': 'child', '--handled-by': 'handled_by',
  '--due': 'due', '--recurs': 'recurs', '--cadence': 'cadence', '--last-done': 'last_done', '--on': 'on', '--lead-days': 'lead_days',
  '--amount': 'amount', '--gift': 'gift', '--proposed-verb': 'proposed_verb', '--proposed-note': 'proposed_note', '--audience': 'audience',
  '--school': 'school', '--note': 'note', '--source': 'source_id', '--request-id': 'request_id', '--window': 'window_days', '--kinds': 'kinds',
  '--include': 'include', '--as-of': 'as_of', '--limit': 'limit', '--role': 'role', '--cancel-by': 'cancel_by', '--renews-on': 'renews_on', '--team': 'team',
};
const BOOLEAN_FLAGS = new Set(['child', 'school']);
const NUMBER_FLAGS = new Set(['lead_days', 'amount', 'window_days', 'limit']);
const LIST_FLAGS = new Set(['about', 'kinds']);
const ADD_PARAMS = ['title', 'slug', 'about', 'about_role', 'child', 'handled_by', 'due', 'recurs', 'cadence', 'last_done', 'on', 'lead_days', 'amount',
  'currency', 'gift', 'proposed_verb', 'proposed_note', 'audience', 'school', 'note', 'source_id', 'request_id', 'cancel_by', 'renews_on', 'team'];

/** Op params from the flags (--amount takes an optional currency after it), and the bare words in order. */
function parseFlags(args: string[]): { values: Record<string, unknown>; words: string[] } {
  const values: Record<string, unknown> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) { words.push(a); continue; }
    const name = FLAGS[a];
    if (!name) throw usageError(`Unknown flag for gbrain household: ${a}.`, `Use one of: ${Object.keys(FLAGS).join(', ')}, --json.`, { code: 'unknown_flag' });
    if (BOOLEAN_FLAGS.has(name)) { values[name] = true; continue; }
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw usageError(`${a} needs a value.`, `Pass the value right after the flag, e.g. ${ADD_SHAPES.bill}`);
    i++;
    values[name] = NUMBER_FLAGS.has(name) ? Number(value) : name === 'about' ? value.split(',').map(s => s.trim()) : LIST_FLAGS.has(name) ? value.split(',').map(s => s.trim()).filter(Boolean) : value;
    if (name === 'amount' && args[i + 1] && /^[A-Za-z]{3}$/.test(args[i + 1]!)) values.currency = args[++i]!;
  }
  return { values, words };
}

const TEMPLATE_VALUES = new Set(['--household-members', '--owner', '--source', '--harness', '--receipt', '--resume']);
const TEMPLATE_SWITCHES = new Set(['--yes', '--status', '--json']);

const pick = (values: Record<string, unknown>, allowed: readonly string[]) => Object.fromEntries(Object.entries(values).filter(([k]) => allowed.includes(k)));

function print(json: boolean, result: unknown, human: string): void {
  process.stdout.write(json ? JSON.stringify(result, null, 2) + '\n' : human + '\n');
}

export async function runHousehold(engine: BrainEngine, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const json = args.includes('--json');
  if (!sub || subcommandHelpRequested(args, ROUTERS.household)) { printUsage(); return; }
  if (sub === 'template') {
    try {
      const value = (flag: string): string | undefined => { const i = rest.indexOf(flag); return i < 0 ? undefined : rest[i + 1]; };
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (TEMPLATE_SWITCHES.has(a)) continue;
        if (!TEMPLATE_VALUES.has(a)) throw usageError(`Unknown flag for gbrain household template: ${a}.`, `Use one of: ${[...TEMPLATE_VALUES, ...TEMPLATE_SWITCHES].join(', ')}.`, { code: 'unknown_flag' });
        const v = rest[++i];
        if (v === undefined || v.startsWith('--')) throw usageError(`${a} needs a value.`, 'For example: gbrain household template --household-members adult:adult-b,helper:helper,chat:family-chat');
      }
      await runHouseholdTemplate(engine, rest, json, value);
    } catch (e) {
      exitCliError(e, 'household', { json });
    }
    return;
  }
  try {
    const { values, words } = parseFlags(rest.filter(a => a !== '--json'));
    if (typeof values.source_id === 'string' && !values.source_id.trim()) {
      throw usageError('gbrain household: --source must not be blank.', 'Pass a source id after --source, e.g. --source default, or omit --source.');
    }
    if (sub === 'due' || sub === 'list') {
      if (sub === 'due') {
        if (Array.isArray(values.about)) {
          if (!values.about.length || values.about.some(s => !s)) {
            throw usageError('household_due: --about must not be blank.', 'Pass a subject page slug after --about, e.g. gbrain household due --about people/alice-example, or omit --about.');
          }
          if (values.about.length > 1) {
            throw usageError('household_due: --about accepts one subject slug.', 'Pass a single subject page slug after --about, e.g. gbrain household due --about people/alice-example.');
          }
        }
        if (typeof values.handled_by === 'string' && !values.handled_by.trim()) {
          throw usageError('household_due: --handled-by must not be blank.', 'Pass a person after --handled-by, e.g. gbrain household due --handled-by alice-example, or omit --handled-by.');
        }
      }
      const p = sub === 'list' ? { include: 'all', window_days: 366, limit: 100, ...pick(values, ['source_id']) }
        : { ...pick(values, ['window_days', 'kinds', 'include', 'handled_by', 'as_of', 'limit', 'source_id']), ...(Array.isArray(values.about) ? { about: values.about[0] } : {}) };
      const result = await handleToolCall(engine, 'household_due', p) as { text: string; timezone: string };
      print(json, result, result.text);
      return;
    }
    if (sub === 'add') {
      const kind = words[0];
      if (!kind || !(HOUSEHOLD_KINDS as readonly string[]).includes(kind)) {
        throw usageError(`gbrain household add needs a kind: ${HOUSEHOLD_KINDS.join(', ')}.`, `Example: ${ADD_SHAPES.bill}`);
      }
      if (typeof values.about_role === 'string' && !values.about_role.trim()) {
        throw usageError('household_add: --about-role must not be blank.', 'Pass a role after --about-role (adult, child, helper, pet, home, other), or omit --about-role.');
      }
      if (typeof values.handled_by === 'string' && !values.handled_by.trim()) {
        throw usageError('household_add: --handled-by must not be blank.', 'Pass a person after --handled-by, or omit --handled-by.');
      }
      const result = await handleToolCall(engine, 'household_add', { kind, ...pick(values, ADD_PARAMS) }) as { slug: string; audience: string; team?: string; records_replaced: string[] };
      print(json, result, `Added ${result.slug} (readable by ${result.audience === 'team' ? `team ${result.team}` : result.audience === 'adults' ? 'adults only' : 'adults, helpers and family chats'}).`
        + (result.records_replaced.length ? ` Re-placed ${result.records_replaced.length} record(s) about the same subject.` : ''));
      return;
    }
    if (sub === 'mark') {
      const [slug, event] = words;
      if (!slug || !event) throw usageError('gbrain household mark needs a record slug and an event.', `Usage: gbrain household mark <slug> <event>; events: ${HOUSEHOLD_EVENTS.join(', ')}.`);
      const result = await handleToolCall(engine, 'household_mark', { slug, event, ...pick(values, ['on', 'due', 'note', 'source_id', 'request_id']) }) as { slug: string; on: string; status: string; next_due?: string | null; settled?: string | null };
      print(json, result, result.settled === null
        ? `Noted ${result.slug} ${event} on ${result.on}, but no further date was settled: that period was settled before and ${result.next_due} is still open. If this was for ${result.next_due}, run it again with --due ${result.next_due}.`
        : `Marked ${result.slug} ${event} on ${result.on} (now ${result.status}${result.next_due ? `, next due ${result.next_due}` : ''}).`);
      return;
    }
    if (sub === 'replace') {
      if (typeof values.role === 'string' && !values.role.trim()) {
        throw usageError('household_replace: --role must not be blank.', 'Pass a role after --role (adult, child, helper, pet, home, other), or omit --role.');
      }
      const result = await handleToolCall(engine, 'household_replace', pick(values, ['source_id', 'about', 'role'])) as { checked: number; replaced: string[] };
      print(json, result, `Checked ${result.checked} household record(s); re-placed ${result.replaced.length}.`);
      return;
    }
    throw usageError(`Unknown household subcommand: ${sub}.`, 'Use one of: gbrain household due, add, mark, list, replace or template.', { code: 'unknown_command' });
  } catch (e) {
    exitCliError(e, 'household', { json });
  }
}
