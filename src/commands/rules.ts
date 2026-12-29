/**
 * gbrain rules (agent platform C2): standing rules saved by gbrain correct or the correct op.
 *
 *   gbrain rules list [--source <id>] [--json]          every rule, its status, revision and whether it is confirmed
 *   gbrain rules show <id> [--source <id>] [--json]
 *   gbrain rules approve <id>@<revision> [--source <id>] the owner confirms that exact revision at their own terminal
 *   gbrain rules retire <id> [--source <id>]            it stops loading at once and is never revived
 *   gbrain rules check [<id>] [--source <id>] [--json]  keyless regression check (doctor rules_regression reads it)
 *
 * Runs on the brain host only: approval needs the owner's terminal, and a remote agent changes rules only through
 * the correct op.
 */
import type { BrainEngine } from '../core/engine.ts';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';
import { listRulePages } from '../core/rules/section.ts';
import { approveRule, retireRule } from '../core/rules/correct.ts';
import { runRulesCheck, type RulesCheckReport } from '../core/rules/check.ts';
import { readRule, ruleSlugOf } from '../core/rules/record.ts';
import { OperationError } from '../core/ops/contract.ts';
import { ALL_SOURCES } from '../core/source-id.ts';
import { currentSource } from '../cli/current-source.ts';

export { RULES_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export function printUsage(): void {
  process.stdout.write([
    'gbrain rules — standing rules your agents load (saved with gbrain correct or the correct tool)',
    '  list    [--source <id>] [--json]                every rule: status, revision, confirmed',
    '  show    <id> [--source <id>] [--json]           one rule and the command that approves it',
    '  approve <id>@<revision> [--source <id>]         confirm that exact revision (asks for a short code)',
    '  retire  <id> [--source <id>]                    stop loading it; a retired rule is never revived',
    '  check   [<id>] [--source <id>] [--json]         keyless regression check of confirmed rules',
    '',
    'Docs: docs/guides/standing-rules.md',
  ].join('\n') + '\n');
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** The other sources in which the rule `typed` (`<id>` or `<id>@<revision>`) exists and isn't retired. */
async function sourcesWithRule(engine: BrainEngine, typed: string | undefined, sourceId: string): Promise<string[]> {
  const slug = typed ? ruleSlugOf(typed.split('@')[0]!) : null;
  if (!slug) return [];
  const others = (await engine.listAllSources()).filter(source => source.id !== sourceId);
  const applies = await Promise.all(others.map(async ({ id }) => {
    const page = await engine.getPage(slug, { sourceId: id });
    const rule = page && readRule({ ...page, source_id: id });
    return rule ? rule.status !== 'retired' : false;
  }));
  return others.filter((_, i) => applies[i]).map(source => source.id);
}

/** A refusal in the current source, with the command for the source that does have the rule. */
const orElsewhere = (sourceId: string, commands: string) => (error: unknown): never => {
  if (!commands || !(error instanceof OperationError) || !['page_not_found', 'rule_revision_stale'].includes(error.code)) throw error;
  throw new OperationError(error.code, `${error.message} That is source ${sourceId}.`, `If you mean the rule in another source, run ${commands}.`);
};

/** `rules check` without `--source`: the rules of every source, as doctor checks them, so a failing rule never goes unseen. */
async function checkEverySource(engine: BrainEngine, sourceId: string, id: string | undefined): Promise<RulesCheckReport> {
  const elsewhere = id === undefined ? (await engine.listAllSources()).map(source => source.id).filter(other => other !== sourceId) : await sourcesWithRule(engine, id, sourceId);
  const slug = id === undefined ? null : ruleSlugOf(id);
  const here = !elsewhere.length || id === undefined || (slug !== null && await engine.getPage(slug, { sourceId }) !== null);
  const reports: RulesCheckReport[] = [];
  for (const source of here ? [sourceId, ...elsewhere] : elsewhere) reports.push(await runRulesCheck(engine, { sourceId: source, id }));
  const results = reports.flatMap(report => report.results);
  const notChecked = reports.find(report => report.not_checked)?.not_checked;
  return { checked: results.length, failed: results.filter(result => !result.pass).length, results, ...(notChecked && !results.length ? { not_checked: notChecked } : {}) };
}

export async function runRules(engine: BrainEngine, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const json = args.includes('--json');
  if (!sub || subcommandHelpRequested(args, ROUTERS.rules)) { printUsage(); return; }
  const words = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--source');
  const print = (result: unknown, text: string) => process.stdout.write((json ? JSON.stringify(result, null, 2) : text) + '\n');
  try {
    // A rule belongs to one source, so under GBRAIN_SOURCE=__all__ this still means `default`.
    const named = flag(rest, '--source');
    const current = named ?? (await currentSource(engine, sub === 'approve' || sub === 'retire' ? { name: `rules ${sub}`, mutating: true } : undefined)).sourceId;
    const sourceId = !named && current === ALL_SOURCES ? 'default' : current;
    // The same words give a rule the same id in every source, so a command that names no source says where else that rule applies.
    const elsewhere = named || !['show', 'approve', 'retire'].includes(sub) ? [] : await sourcesWithRule(engine, words[0], sourceId);
    const commands = elsewhere.map(id => `gbrain rules ${sub} ${words[0]} --source ${id}`).join(' or ');
    if (sub === 'list' || sub === 'show') {
      const rows = await listRulePages(engine, sourceId);
      const view = rows.map(r => ({ id: r.rule.id, scope: r.rule.scope, status: r.rule.status, revision: r.revision, confirmed: r.confirmed, rule: r.rule.text,
        attribution: r.rule.attribution, ...(r.rule.corrects ? { corrects: r.rule.corrects } : {}), checks: r.rule.checks.length }));
      if (sub === 'list') { print({ rules: view }, view.length ? view.map(v => `${v.id}  ${v.status}${v.confirmed ? ', confirmed' : ''}  @${v.revision}  ${v.rule}`).join('\n') : `No standing rules yet in source ${sourceId}. Save one with gbrain correct.`); return; }
      const slug = words[0] ? ruleSlugOf(words[0]) : null;
      const one = view.find(v => `rules/${v.id}` === slug);
      if (!one) throw usageError(`No standing rule ${words[0] ?? '(none given)'}${elsewhere.length ? ` in source ${sourceId}` : ''}.`, commands ? `Run ${commands}.` : 'gbrain rules list shows each rule\'s id.');
      const approve = !one.confirmed && one.status !== 'retired' ? `gbrain rules approve ${one.id}@${one.revision}${named ? ` --source ${named}` : ''}` : null;
      print({ ...one, ...(approve ? { approve } : {}) }, [`${one.id} (${one.scope}, ${one.status}${one.confirmed ? ', confirmed' : ''}) @${one.revision}`, one.rule, one.attribution,
        ...(approve ? [`Approve: ${approve}`] : [])].filter(Boolean).join('\n'));
      return;
    }
    if (sub === 'approve') {
      if (!words[0]) throw usageError('gbrain rules approve needs <id>@<revision>.', 'gbrain rules list shows each rule\'s id and revision.');
      const r = await approveRule(engine, words[0], { sourceId }).catch(orElsewhere(sourceId, commands));
      print(r, r.approved ? `Approved ${r.rule_id} at revision ${r.revision}; your agents load it in their standing rules.` : `Not approved: ${JSON.stringify(r.receipt)}`);
      if (!r.approved) setCliExitVerdict((r.receipt as { state?: string } | undefined)?.state === 'pending' ? 10 : 1);
      return;
    }
    if (sub === 'retire') {
      if (!words[0]) throw usageError('gbrain rules retire needs a rule id.', 'gbrain rules list shows each rule\'s id.');
      const r = await retireRule(engine, words[0], { sourceId }).catch(orElsewhere(sourceId, commands));
      print({ ...r, ...(elsewhere.length ? { still_applies_in: elsewhere } : {}) }, `Retired ${r.rule_id}${r.unchanged ? ' (it already was)' : ''}${commands ? ` in source ${sourceId}. It still applies in ${elsewhere.join(', ')}: ${commands}` : ''}.${r.still_held ? ' Its saved send rule still applies until you let it go with gbrain policy release.' : ''}`);
      return;
    }
    if (sub === 'check') {
      const r = named ? await runRulesCheck(engine, { sourceId, id: words[0] }) : await checkEverySource(engine, sourceId, words[0]);
      print(r, r.not_checked ? `Not checked: ${r.not_checked.rule_id}: ${r.not_checked.why}.`
        : r.checked ? [`Checked ${r.checked}, failed ${r.failed}.`, ...r.results.filter(x => !x.pass).map(x => `  ${!named && x.source_id !== sourceId ? `${x.source_id}:` : ''}${x.rule_id}: ${x.problems.join('; ')}`)].join('\n') : 'No confirmed active rules to check.');
      if (r.failed || r.not_checked) setCliExitVerdict(1);
      return;
    }
    throw usageError(`Unknown rules subcommand: ${sub}.`, 'Use one of: gbrain rules list, show, approve, retire or check.', { code: 'unknown_command' });
  } catch (e) {
    exitCliError(e, 'rules', { json });
  }
}
