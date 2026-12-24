/**
 * gbrain policy: the owner's agent policy (decision F1). Every write is owner-confirmed: a
 * terminal prompt in a process with no agent marker, or the owner session. Reads mirror the
 * policy_check and agent_policy ops.
 *
 *   gbrain policy init [--preset <name>] [--scope owner|company]
 *   gbrain policy show [--check] [--scope owner|company] [--json]
 *   gbrain policy allow|ask|deny <verb> [--amount 60 --currency USD | --amount 60USD] [--merchant <m>] [--to self|household|known|new] [--window per_action|day|week|month] [--id <rule-id>] [--note <text>] [--scope owner|company]
 *   gbrain policy edit [--scope owner|company]
 *   gbrain policy accept <revision> [--scope owner|company]
 *   gbrain policy check <verb> [--amount 60 --currency USD] [--merchant <m>] [--to <class>] [--json]
 *   gbrain policy presets [--json]
 *   gbrain policy status [--json]
 *   gbrain policy enforce advisory|enforced|host [--dry-run] (on = enforced, off = advisory)
 *   gbrain policy approve <approval_id> [--json]
 *   gbrain policy release [<number>] [--json]
 *   gbrain policy setup --harness claude-code|codex|openclaw [--preset <name>] [--dry-run] [--gbrain-bin <path>] [--json]
 *   gbrain policy test <tool> [--input <json>] [--harness claude-code|codex|openclaw] [--json]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { setCliExitVerdict, spawnCliChild } from '../core/cli-force-exit.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { writeCliError } from '../cli/cli-error.ts';
import { AGENT_VERBS, isAgentVerb, isRecipientClass } from '../core/agent-verbs.ts';
import { formatLimit, parseLimit, parsePolicyFence, POLICY_WINDOWS, renderPolicyFence, type PolicyDecision, type PolicyLimit, type PolicyRule, type PolicyWindow } from '../core/policy/fence.ts';
import { ledgerReader, usageLookup } from '../core/ledger/store.ts';
import { DEFAULT_PRESET, POLICY_PRESETS, findPreset, layerPreset } from '../core/policy/presets.ts';
import { acceptRevision, applyPolicyChange, POLICY_SCOPES, POLICY_SLUGS, renderPolicyPage, resolvePolicy, type PolicyApproval, type PolicyScope } from '../core/policy/store.ts';
import { describeMode, parseEnforcementMode, readEnforcement, setEnforcement, unverifiedFix, ENFORCEMENT_MODES } from '../core/policy/enforcement.ts';
import { approveAction, describeEffect } from '../core/policy/approvals.ts';
import { checkPolicy, describePolicy, stateFix } from '../core/policy/check.ts';
import { confirmRequiredError, terminalAuthorityProblem, type TerminalProbe } from '../core/policy/authority.ts';
import { describeRule, leftoverLine, leftoverRules, placeRule } from '../core/policy/restate.ts';
import { visibleJson, visibleText } from '../core/policy/visible-text.ts';

export function usage(): string {
  return [
    'Usage: gbrain policy <subcommand>',
    '',
    'The agent policy says when an agent may send, spend, delete, sign up, call or publish on your behalf',
    'outside this brain. Agents check it with policy_check. It is advice until you run gbrain policy enforce enforced;',
    'then gbrain refuses its own outside actions the policy denies or asks about until you approve that one action.',
    'Every change asks you, in your own terminal, to type a short code; a preset that only narrows what agents may do applies without one.',
    '',
    '  init [--preset <name>] [--scope owner|company]       write a preset (default ask-all); gbrain policy presets lists them',
    '  show [--check] [--scope owner|company] [--json]     the policy agents are served; --check validates the page',
    '  allow|ask|deny <verb> [--amount 60 --currency USD] [--merchant <m>] [--to self|household|known|new]',
    '                [--window per_action|day|week|month] [--id <rule-id>] [--note <text>] [--scope owner|company]',
    '                                                       add or replace one rule, e.g. gbrain policy allow spend --amount 25 --currency USD',
    '  edit [--scope owner|company]                         edit the rules table in $EDITOR (needs a terminal)',
    '  accept <revision> [--scope owner|company]            approve a revision changed outside gbrain, after reviewing it',
    '  check <verb> [--amount 60 --currency USD] [--merchant <m>] [--to <class>] [--json]',
    '                                                       what policy_check answers, e.g. gbrain policy check send --to new',
    '  presets [--json]                                     the named presets',
    '  status [--json]                                      the state, the enforcement mode, and when each client last fetched the policy',
    '  enforce advisory|enforced|host [--dry-run]           advisory (default) answers advice; enforced refuses gbrain\'s own denied or',
    '                                                       unapproved outside actions; host leaves your host in charge (on/off: enforced/advisory)',
    '  approve <approval_id> [--json]                       let an agent run the one action a policy_approval_required named, once, within 10 minutes',
    '  release [<number>] [--json]                          list the saved send rules gbrain holds; with a number, let that one go',
    '  setup --harness claude-code|codex|openclaw [--preset <name>] [--dry-run] [--gbrain-bin <path>] [--json]',
    '                                                       turn enforcement on for one harness: policy, its tool hooks, one code; rerun to finish',
    '  test <tool> [--input <json>] [--harness claude-code|codex|openclaw] [--json]',
    '                                                       what the harness policy hook answers for that tool call, and why',
    '',
    `Verbs: ${AGENT_VERBS.join(', ')}.`,
  ].join('\n');
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function scopeOf(args: string[]): PolicyScope {
  const s = flag(args, '--scope') ?? 'owner';
  if (!(POLICY_SCOPES as readonly string[]).includes(s)) throw opError('invalid_params', `--scope must be owner or company, not ${s}.`, 'Pass --scope owner or --scope company.');
  return s as PolicyScope;
}

/** `--amount 60 --currency USD` or one `--amount 60USD` token. */
function amountOf(args: string[]): PolicyLimit | undefined {
  const raw = flag(args, '--amount');
  if (raw === undefined) return undefined;
  const limit = parseLimit(`${raw}${flag(args, '--currency') ? ` ${flag(args, '--currency')}` : ''}`);
  if (!limit) throw opError('invalid_params', `--amount ${raw} needs a currency.`, 'Pass --amount 60 --currency USD, or one token: --amount 60USD.');
  return limit;
}

function verbOf(value: string | undefined): (typeof AGENT_VERBS)[number] {
  if (!isAgentVerb(value)) throw opError('invalid_params', `Unknown verb ${value ?? '(none)'}.`, `Pass one of: ${AGENT_VERBS.join(', ')}.`);
  return value;
}

export function ruleFromArgs(decision: PolicyDecision, args: string[]): PolicyRule {
  const verb = verbOf(args[0]);
  const to = flag(args, '--to');
  if (to !== undefined && !isRecipientClass(to)) throw opError('invalid_params', `--to must be self, household, known or new, not ${to}.`, 'Pass --to self|household|known|new.');
  const window = flag(args, '--window');
  if (window !== undefined && !(POLICY_WINDOWS as readonly string[]).includes(window)) throw opError('invalid_params', `--window must be per_action, day, week or month, not ${window}.`, 'Pass --window per_action (one action) or day, week or month (a budget) with --amount.');
  const limit = amountOf(args);
  if (window && !limit) throw opError('invalid_params', '--window needs --amount.', 'Pass --amount 60 --currency USD with --window.');
  const merchant = flag(args, '--merchant');
  const note = flag(args, '--note');
  const unattended = args.includes('--no-approval');
  if (unattended && decision !== 'allow') throw opError('invalid_params', '--no-approval goes only with gbrain policy allow.', 'Drop --no-approval, or use gbrain policy allow.');
  const id = flag(args, '--id') ?? [verb, merchant ?? '', to ?? '', limit ? `upto-${limit.amount}${limit.currency}` : '', window && window !== 'per_action' ? `per-${window}` : ''].filter(Boolean).join('-')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '');
  const rule: PolicyRule = { id, verb, decision, ...(to ? { when: to } : {}), ...(limit ? { limit } : {}), ...(window ? { window: window as PolicyWindow } : {}), ...(merchant ? { merchant } : {}), ...(note ? { note } : {}), ...(unattended ? { approval: 'none' as const } : {}) };
  const parsed = parsePolicyFence(renderPolicyFence([rule]));
  if (!parsed.ok) throw opError('invalid_params', `That rule cannot be saved: ${parsed.error.message}. Nothing was changed.`, 'Shorten --merchant or --note, or pass --id with lowercase letters, digits, - or _ (at most 64).');
  return parsed.rules[0]!;
}

/** The preset a one-rule change keeps: the same preset, minus a preset rule the owner replaced (it becomes a user rule). */
function keptPreset(approval: PolicyApproval | null, rules: readonly PolicyRule[], added: PolicyRule): PolicyApproval['preset'] {
  return approval?.preset ? { ...approval.preset, rule_ids: approval.preset.rule_ids.filter(id => id !== added.id && rules.some(r => r.id === id)) } : undefined;
}

async function startingRules(engine: BrainEngine, scope: PolicyScope): Promise<PolicyRule[]> {
  const served = await resolvePolicy(engine, scope);
  const fix = served.reapproval && served.page_revision ? stateFix(served) : null;
  if (fix) throw opError('policy_upgrade_reapproval', `The ${scope} policy's approval no longer verifies, so its rules cannot be changed one at a time: a change now would drop every rule already in it. Nothing was changed.`,
    'The owner approves the current policy first (gbrain policy show lists it), then the change can be made.', { fix });
  return served.approval?.rules ?? [];
}

async function lastFetches(engine: BrainEngine): Promise<Array<{ client: string; operation: string; last_fetched: string }> | null> {
  const rows = await engine.executeRaw<{ client: string | null; operation: string; at: Date | string }>(
    `SELECT COALESCE(agent_name, token_name, 'unnamed') AS client, operation, max(created_at) AS at FROM mcp_request_log
      WHERE operation IN ('policy_check', 'agent_policy') GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 50`).catch((err: unknown) => { rethrowCapabilityRefusal(err); return null; }); // silent-read-ok: null prints as unknown, never as no fetches
  if (!rows) return null;
  return rows.map(r => ({ client: r.client ?? 'unnamed', operation: r.operation, last_fetched: new Date(r.at).toISOString() }));
}

async function editRules(engine: BrainEngine, scope: PolicyScope): Promise<PolicyRule[]> {
  const problem = terminalAuthorityProblem();
  if (problem) throw confirmRequiredError(['gbrain', 'policy', 'edit', ...(scope === 'company' ? ['--scope', 'company'] : [])], problem,
    'policy edit opens an editor, so it needs your own terminal; from a script or agent, change one rule with gbrain policy allow|ask|deny <verb> instead.');
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-policy-'));
  const file = join(dir, 'policy.md');
  try {
    writeFileSync(file, renderPolicyPage(scope, await startingRules(engine, scope)), { mode: 0o600 });
    const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
    const status = await new Promise<number | null>(resolve => {
      const child = spawnCliChild(editor, [file], { shell: true });
      child.on('error', () => resolve(null));
      child.on('exit', code => resolve(code));
    });
    if (status !== 0) throw opError('invalid_params', `The editor (${editor}) exited with status ${status ?? 'unknown'}; nothing was changed.`, 'Run gbrain policy edit again, or use gbrain policy allow|ask|deny.');
    const parsed = parsePolicyFence(readFileSync(file, 'utf8'));
    if (!parsed.ok) throw opError('policy_malformed', `The edited policy is malformed at line ${parsed.error.line}, column ${parsed.error.column}: ${parsed.error.message}. Nothing was changed.`, 'Run gbrain policy edit again and fix the table.');
    return parsed.rules;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** After a change the harness hooks read, served.json is published again (policy/served.ts); a failure is named, never fatal. */
async function republish(engine: BrainEngine): Promise<void> {
  const published = await (await import('../core/policy/served.ts')).tryPublishServedPolicy(engine);
  if (!published.ok) process.stderr.write(`${published.code}: the harness hooks still read the previous policy (${published.message}). Run gbrain policy show to check it, or start gbrain serve, which publishes it again.\n`);
}

/** `probe` is the test seam for the owner's terminal. */
export async function runPolicy(engine: BrainEngine, args: string[], probe?: TerminalProbe): Promise<void> {
  const [sub, ...rest] = args;
  const json = rest.includes('--json');
  /** Each entry of a list prints on one line; a string is split into its lines. */
  const out = (value: unknown, text: string | string[]) => console.log(json ? visibleJson(value) : (typeof text === 'string' ? text.split('\n') : text).map(visibleText).join('\n'));
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') { console.log(usage()); return; }
  try {
    switch (sub) {
      case 'presets':
        out(POLICY_PRESETS.map(p => ({ name: p.name, summary: p.summary, rules: p.rules.length })), POLICY_PRESETS.map(p => `${p.name}${p.name === DEFAULT_PRESET ? ' (default)' : ''}: ${p.summary}`).join('\n'));
        return;
      case 'init': {
        const name = flag(rest, '--preset') ?? DEFAULT_PRESET;
        const preset = findPreset(name);
        if (!preset) throw opError('invalid_params', `Unknown preset ${name}.`, `Run gbrain policy presets; known: ${POLICY_PRESETS.map(p => p.name).join(', ')}.`);
        const scope = scopeOf(rest);
        const served = await resolvePolicy(engine, scope);
        const layered = layerPreset(preset, served.approval);
        const result = await applyPolicyChange(engine, { scope, rules: layered.rules, preset: layered.preset, narrowingOnly: true, change: `set to the ${preset.name} preset${layered.user ? ` with ${layered.user} user rule(s) kept` : ''}` });
        await republish(engine);
        out(result, result.status === 'unchanged' ? `The ${scope} policy already is ${preset.name}.`
          : `The ${scope} policy is now ${preset.name} (revision ${result.revision})${result.proof.method === 'narrowing_only' ? ', applied without a code because it only narrows what agents may do' : ''}.`);
        return;
      }
      case 'allow': case 'ask': case 'deny': {
        const scope = scopeOf(rest);
        const { rules, rule, replaced, decides, notes } = placeRule(await startingRules(engine, scope), ruleFromArgs(sub, rest), flag(rest, '--id') !== undefined);
        const change = `${describeRule(rule)}${replaced.length ? `, in place of ${replaced.map(describeRule).join(' and ')}` : ''}`;
        const result = await applyPolicyChange(engine, { scope, rules, change, details: notes, probe, preset: keptPreset((await resolvePolicy(engine, scope)).approval, rules, rule) });
        await republish(engine);
        out({ ...result, rule_id: rule.id, replaced: replaced.map(r => r.id), in_force: decides, notes },
          [result.status === 'unchanged' ? `No change: that rule is already ${decides ? 'in force' : 'saved'}.`
            : `${decides ? 'Rule in force' : 'Rule saved, but it changes no answer yet'}: ${change} (revision ${result.revision}).`, ...notes]);
        return;
      }
      case 'edit': {
        const scope = scopeOf(rest);
        const rules = await editRules(engine, scope);
        const result = await applyPolicyChange(engine, { scope, rules, change: `edited (${rules.length} rules)` });
        await republish(engine);
        out(result, result.status === 'unchanged' ? 'No change.' : `Saved and approved revision ${result.revision}.`);
        return;
      }
      case 'accept': {
        const revision = rest.find(a => !a.startsWith('-') && a !== flag(rest, '--scope'));
        if (!revision) throw opError('invalid_params', 'accept needs a revision.', 'Run gbrain policy show to see the revision, then gbrain policy accept <revision>.');
        const result = await acceptRevision(engine, scopeOf(rest), revision);
        await republish(engine);
        out(result, `Approved revision ${result.revision}; agents are served it now.`);
        return;
      }
      case 'check': {
        const verb = verbOf(rest[0]);
        const to = flag(rest, '--to');
        if (to !== undefined && !isRecipientClass(to)) throw opError('invalid_params', `--to must be self, household, known or new, not ${to}.`, 'Pass --to self|household|known|new.');
        const answer = await checkPolicy(engine, { verb, amount: amountOf(rest), merchant: flag(rest, '--merchant'), to }, ['owner', 'company'], { usage: usageLookup(engine, ledgerReader(false), new Date()) });
        out(answer, [`${answer.decision}${answer.rule_id ? ` (rule ${answer.rule_id}, ${answer.scope})` : ''}: ${answer.reason}`, ...(answer.budgets ?? []).map(b => `${b.rule_id}: ${b.advice}`), ...(answer.fix ? [`Note: ${answer.fix.why}`] : [])]);
        return;
      }
      case 'show': {
        const scopes: PolicyScope[] = rest.includes('--scope') ? [scopeOf(rest)] : ['owner', 'company'];
        const served = await Promise.all(scopes.map(s => resolvePolicy(engine, s)));
        if (rest.includes('--check')) {
          const bad = served.find(p => p.state === 'malformed');
          out(served.map(p => ({ scope: p.scope, state: p.state, parse_error: p.parse_error ?? null })),
            served.map(p => `${p.scope} (${POLICY_SLUGS[p.scope]}): ${p.state}${p.parse_error ? ` at line ${p.parse_error.line}, column ${p.parse_error.column}: ${p.parse_error.message}` : ''}`).join('\n'));
          if (bad) setCliExitVerdict(1);
          return;
        }
        await republish(engine);
        const view = await describePolicy(engine, scopes);
        const leftovers = served.map(p => leftoverRules(p.authoritative ? p.rules : []).map(leftoverLine));
        out(leftovers.some(l => l.length) ? { ...view, leftover_rules: leftovers.flat() } : view, served.flatMap((p, i) => {
          const fix = stateFix(p);
          return [...(i ? [''] : []), `${p.scope} policy (${POLICY_SLUGS[p.scope]}): ${p.state}${p.served_revision ? `, serving revision ${p.served_revision}` : ''}`,
            ...(p.authoritative ? renderPolicyFence(p.rules).split('\n').slice(1, -1) : []),
            ...(p.approval ? [`Approved by ${p.approval.proof.by} (${p.approval.proof.method}) at ${p.approval.proof.at}: ${p.approval.change}`,
              `Preset: ${p.approval.preset ? `${p.approval.preset.name} (version ${p.approval.preset.version}), with ${p.approval.rules.length - p.approval.preset.rule_ids.length} user rule(s)` : 'none (user rules only)'}`] : []),
            ...leftovers[i]!.map(l => `Check: ${l}`),
            ...(fix ? [`Next: ${fix.argv?.join(' ') ?? ''} (${fix.why})`] : [])];
        }));
        return;
      }
      case 'status': {
        const served = await Promise.all(POLICY_SCOPES.map(s => resolvePolicy(engine, s)));
        const fetches = await lastFetches(engine);
        const enforcement = await readEnforcement(engine);
        const mode = enforcement.mode;
        const reset = unverifiedFix(enforcement);
        const enforcedBy = (await import('../core/setup/policy-hook.ts')).policyHookHealth().filter(h => h.present).map(h => ({ harness: h.harness, state: h.state, last_seen: h.last_seen }));
        out({ enforcement: mode, enforced_by: enforcedBy, ...(enforcement.unverified ? { enforcement_unverified: enforcement.unverified } : {}), scopes: served.map(p => ({ scope: p.scope, state: p.state, served_revision: p.served_revision, ...(p.reapproval ? { code: 'policy_upgrade_reapproval' } : {}) })), clients: fetches },
          [`Enforcement: ${describeMode(mode)}`, ...(reset ? [`Warning: ${reset.why} Next: ${reset.argv!.join(' ')}`] : []), ...served.map(p => `${p.scope}: ${p.state}${p.served_revision ? ` (revision ${p.served_revision})` : ''}${p.reapproval ? ' (policy_upgrade_reapproval: run gbrain policy show, then accept the revision it names)' : ''}`),
            fetches === null ? 'The MCP request log could not be read, so the last fetch per client is unknown.'
              : fetches.length ? 'Last fetched by:' : 'No client has fetched the policy over MCP yet.',
            ...(fetches ?? []).map(f => `  ${f.client}: ${f.operation} at ${f.last_fetched}`),
            'Harness policy hooks on this machine:', ...enforcedBy.map(h => `  ${h.harness}: ${h.state}${h.last_seen ? `, last ran ${h.last_seen}` : ''}`)]);
        return;
      }
      case 'enforce': {
        const mode = parseEnforcementMode(rest.find(a => !a.startsWith('-')));
        if (!mode) throw opError('invalid_params', 'enforce needs a mode.', `Run gbrain policy enforce ${ENFORCEMENT_MODES.join('|')} (on and off are aliases for enforced and advisory).`);
        if (rest.includes('--dry-run')) {
          const was = (await readEnforcement(engine)).mode;
          out({ status: 'dry_run', mode, was }, `Dry run: enforcement ${was === mode ? `already is ${mode}` : `would change from ${was} to ${mode}, after you type a code`}. Nothing was changed.`);
          return;
        }
        const result = await setEnforcement(engine, mode);
        await republish(engine);
        const { hooks } = result;
        out(result, [result.status === 'unchanged' ? `Enforcement already is ${mode}.` : `Enforcement is now ${describeMode(mode)}`, ...hooks.filter(h => h.state !== 'kept').map(h => `${h.harness}: ${h.detail}.`)].join('\n'));
        if (hooks.some(h => h.state === 'failed' || (h.state === 'needs_retrust' && mode === 'enforced'))) setCliExitVerdict(1);
        return;
      }
      case 'approve': {
        const id = rest.find(a => !a.startsWith('-'));
        if (!id) throw opError('invalid_params', 'approve needs the approval id from policy_approval_required.', 'Run gbrain policy approve <approval_id>.');
        const record = await approveAction(engine, id);
        const retry = record.op.startsWith('hook:') ? 'The agent can retry now: the same tool call, once.' : `The agent can retry the same call with approval_id ${record.id} now.`;
        out({ approval_id: record.id, op: record.op, effect: record.effect, valid_until: record.valid_until }, [`Approved ${record.op} (${describeEffect(record.effect)}) once, until ${record.valid_until}. ${retry}`]);
        return;
      }
      case 'release': {
        const problem = terminalAuthorityProblem();
        if (problem) throw confirmRequiredError(['gbrain', 'policy', 'release'], problem, '', null);
        const { heldSavedRules, releaseSavedRules } = await import('../core/policy/saved-rules.ts');
        const held = await heldSavedRules(engine);
        const pick = rest.find(a => !a.startsWith('-'));
        if (pick === undefined) {
          out({ held: held.map((r, i) => ({ number: i + 1, rule: r.item.claim, decision: r.item.disposition, held_at: r.held_at })) }, held.length
            ? [...held.map((r, i) => `${i + 1}. ${r.item.claim} (${r.unreadable ? 'a copy gbrain could not read' : `${r.item.disposition}, held since ${r.held_at.slice(0, 10)}`})`), 'Let one go with gbrain policy release <number>.'].join('\n')
            : 'No saved send rules are held.');
          return;
        }
        const rule = /^\d+$/.test(pick) ? held[Number(pick) - 1] : undefined;
        if (!rule) throw opError('invalid_params', `${pick} is not the number of a held rule.`, 'Run gbrain policy release to list the held rules with their numbers.');
        const released = await releaseSavedRules(engine, [rule]);
        out({ released }, `Released: ${rule.item.claim} If it is still saved, it applies until you forget or change it.`);
        return;
      }
      case 'setup': {
        const m = await import('./policy-setup.ts');
        const { resolveGbrainBin, absoluteGbrainBin } = await import('../core/gbrain-bin.ts');
        const opts = { harness: m.harnessOf(rest, null), preset: flag(rest, '--preset'), dryRun: rest.includes('--dry-run'),
          gbrainBin: absoluteGbrainBin(flag(rest, '--gbrain-bin') ?? resolveGbrainBin()), gbrainHome: process.env.GBRAIN_HOME?.trim() || undefined };
        if (!json) process.stderr.write((await m.setupPlan(engine, opts)).map(visibleText).join('\n') + '\n');
        const result = await m.policySetup(engine, opts);
        out(result, m.describeSetup(result));
        if (!opts.dryRun && (result.protection === 'not_active' || result.protection === 'needs_retrust')) setCliExitVerdict(1);
        return;
      }
      case 'test': {
        const m = await import('./policy-setup.ts');
        const tool = rest.find((a, i) => !a.startsWith('-') && !['--input', '--harness'].includes(rest[i - 1] ?? ''));
        if (!tool) throw opError('invalid_params', 'test needs a tool name.', 'Run gbrain policy test <tool> [--input <json>], e.g. gbrain policy test Bash --input \'{"command":"gbrain delete x --purge"}\'.');
        let input: unknown = {};
        try { input = JSON.parse(flag(rest, '--input') ?? '{}'); } catch { throw opError('invalid_params', '--input is not JSON.', 'Pass the tool input as one JSON object, e.g. --input \'{"command":"ls"}\'.'); }
        const result = await m.policyTest(engine, { tool, input, harness: m.harnessOf(rest, 'claude-code') });
        out(result, m.describeTest(result));
        return;
      }
    }
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    setCliExitVerdict(writeCliError(error, 'policy', { argv: ['policy', ...args] }));
    return;
  }
  console.error(usage());
  setCliExitVerdict(2);
}
