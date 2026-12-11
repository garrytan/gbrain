/**
 * `gbrain people` (#9906): people who keep coming up in chat facts and have no page. `candidates` lists them (free,
 * read-only, computed on read), `promote` makes a private person page from one (or merges it into an existing page) and
 * moves the reviewed facts onto it, `reject` and `hold` record a verdict, `undo` reverses a promote by its receipt.
 * Brain owner at the trusted local CLI only (core/people/access.ts). Guide: docs/guides/people-from-chats.md.
 */
import type { BrainEngine } from '../core/engine.ts';
import type { OperationContext } from '../core/ops/contract.ts';
import { isValidSourceId } from '../core/source-id.ts';
import { exitCliError } from '../cli/cli-error.ts';
import { loadConfig } from '../core/config.ts';
import { assertPeopleOwner } from '../core/people/access.ts';

export const PEOPLE_USAGE = `Usage: gbrain people candidates [--source <id>] [--into-source <id>] [--json]
       gbrain people promote <candidate> [--source <id>] [--into <slug> | --slug <slug> --name "<Full Name>"]
                             [--into-source <id>] [--visibility private|world]
                             [--alias "<name>"]... [--facts <id,id,...>] (--dry-run | --expect <digest>) [--json]
       gbrain people reject <candidate> [--source <id>] [--json]
       gbrain people hold <candidate> [--source <id>] [--json]
       gbrain people undo <receipt> [--source <id>] [--json]

  candidates lists people your chat facts keep mentioning (3+ conversations, 5+ facts,
  7+ days by default) who have no page yet, with the evidence, any existing page with
  the same name, and the digest to pass to promote. Free; reads only.

  promote makes a private person page for one candidate (or adds it to an existing page
  with --into) and moves the listed facts onto it. Preview with --dry-run, then run it
  again with --expect <digest>; a changed preview refuses. Pages built from private chat
  facts stay private and in the database only. A first name or a relationship ("my
  sister") needs --slug and --name. Aliases are added only when you pass --alias.

  reject hides a candidate that is not a person worth a page. hold marks a name two
  people share: it is then promoted only with --facts naming one person's rows.
  Reverse either with gbrain dedupe undo <decision id>.

  undo reverses one promote by its receipt id: the facts it moved go back, the aliases
  it added are removed, and a page it created is deleted if unchanged since.`;

export { PEOPLE_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';
export function printUsage(): void { console.log(PEOPLE_USAGE); }

function usageError(message: string): never {
  console.error(message);
  console.error(PEOPLE_USAGE);
  process.exit(2);
}

function parseFlags(rest: string[], values: readonly string[], booleans: readonly string[]): { flags: Record<string, string[]>; on: Set<string>; positional: string[] } {
  const flags: Record<string, string[]> = {}, on = new Set<string>(), positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (booleans.includes(arg)) on.add(arg);
    else if (values.includes(arg) && rest[i + 1] !== undefined) (flags[arg] ??= []).push(rest[++i]!);
    else if (!arg.startsWith('-')) positional.push(arg);
    else usageError(`Unknown or incomplete argument: ${arg}`);
  }
  return { flags, on, positional };
}

async function sourceOf(engine: BrainEngine, flags: Record<string, string[]>): Promise<string> {
  const explicit = flags['--source']?.at(-1) ?? null;
  if (explicit && !isValidSourceId(explicit)) usageError(`Invalid source id "${explicit}".`);
  const { resolveSourceWithTier } = await import('../core/source-resolver.ts');
  return (await resolveSourceWithTier(engine, explicit)).source_id;
}

function contextFor(engine: BrainEngine, sourceId: string): OperationContext {
  const log = (level: string) => (m: string) => process.stderr.write(`[${level}] ${m}\n`);
  return { engine, config: loadConfig() || { engine: 'pglite' as const }, remote: false, dryRun: false, sourceId,
    logger: { info: log('info'), warn: log('warn'), error: log('error') } } as OperationContext;
}

const print = (json: boolean, value: unknown, text: () => string) => console.log(json ? JSON.stringify(value, null, 2) : text());

export async function runPeople(engine: BrainEngine, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || rest.includes('--help') || rest.includes('-h')) { console.log(PEOPLE_USAGE); return; }
  try {
    assertPeopleOwner({ remote: false });
    if (sub === 'candidates') return await runCandidates(engine, rest);
    if (sub === 'promote') return await runPromote(engine, rest);
    if (sub === 'reject' || sub === 'hold') return await runVerdict(engine, rest, sub);
    if (sub === 'undo') return await runUndo(engine, rest);
  } catch (e) { exitCliError(e, 'people'); }
  usageError(`Unknown people subcommand: ${sub}`);
}

async function runCandidates(engine: BrainEngine, rest: string[]): Promise<void> {
  const { flags, on, positional } = parseFlags(rest, ['--source', '--into-source'], ['--json']);
  if (positional.length) usageError(`Unknown argument: ${positional[0]}`);
  const sourceId = await sourceOf(engine, flags);
  const intoSource = flags['--into-source']?.at(-1);
  if (intoSource && !isValidSourceId(intoSource)) usageError(`Invalid target source id "${intoSource}".`);
  const { listCandidates } = await import('../core/people/candidates.ts');
  const { planPromote } = await import('../core/people/plan.ts');
  const report = await listCandidates(engine, sourceId, { targetSourceId: intoSource });
  const planned: Array<(typeof report.candidates)[number] & { digest: string | null; blocked: string | null; movable: number; ineligible: number; suggested_aliases: string[]; label: string | null }> = [];
  for (const c of report.candidates) {
    const plan = await planPromote(engine, { sourceId, intoSource, candidate: c.candidate_id, found: c });
    planned.push({ ...c, digest: plan.blocked ? null : plan.digest, blocked: plan.blocked?.reason ?? null, movable: plan.moves.length,
      ineligible: plan.ineligible.length, suggested_aliases: plan.suggested_aliases, label: plan.label });
  }
  print(on.has('--json'), { ...report, candidates: planned }, () => {
    const d = report.diagnostics;
    const lines = [`${planned.length} people candidate(s) in source ${sourceId} (at least ${report.thresholds.min_conversations} conversations, `
      + `${report.thresholds.min_facts} facts, ${report.thresholds.min_span_days} days).`];
    for (const c of planned) {
      lines.push('', `${c.name || c.key}  [${c.candidate_id}]${c.held ? '  held: name shared by two people' : ''}${c.flags.includes('assistant_name') ? '  (an assistant product name)' : ''}`,
        `  ${c.facts.length} facts in ${c.conversations.length} conversations, ${c.first_seen.slice(0, 10)} to ${c.last_seen.slice(0, 10)}; ${c.movable} movable, ${c.ineligible} not movable`);
      if (c.duplicate.pages.length) {
        const matched = c.duplicate.matches?.length ? c.duplicate.matches.map(m => m.source_id === sourceId ? m.slug : `${m.source_id}:${m.slug}`)
          : c.duplicate.source_id && c.duplicate.source_id !== sourceId ? c.duplicate.pages.map(slug => `${c.duplicate.source_id}:${slug}`) : c.duplicate.pages;
        lines.push(`  ${c.duplicate.status === 'merge_suggestion' ? 'Same name as' : 'Matches'} ${matched.join(', ')}`);
      }
      if (c.duplicate.near) lines.push(`  Similar name: ${c.duplicate.near_source_id && c.duplicate.near_source_id !== sourceId ? `${c.duplicate.near_source_id}:${c.duplicate.near}` : c.duplicate.near}`);
      if (c.label) lines.push(`  Model check says: ${c.label.replace(/_/g, ' ')} (advisory)`);
      if (c.suggested_aliases.length) lines.push(`  Suggested aliases (not applied): ${c.suggested_aliases.join(', ')}`);
      const targetFlag = intoSource ? ` --into-source ${intoSource}` : '';
      lines.push(c.digest ? `  Preview: gbrain people promote ${c.candidate_id} --source ${sourceId}${targetFlag} --dry-run   (digest ${c.digest})`
        : `  Needs options before promote (${c.blocked}): gbrain people promote ${c.candidate_id} --source ${sourceId}${targetFlag} --dry-run`);
    }
    lines.push('', `Facts read: ${d.facts_by_path.name_key} under a name with no page, ${d.facts_by_path.mention} with no person, ${d.facts_by_path.holding} on holding pages; `
      + `${d.linked_facts} already linked to a page; ${d.conversations_without_facts} conversation(s) not extracted yet; ${d.groups_below_threshold} name(s) below the thresholds; `
      + `${d.rejected} rejected; ${d.owner_excluded} owner; ${d.crowded} crowded; ${d.over_list_limit} over the list limit.`);
    if (d.bounded.length) lines.push(`The read stopped early (${d.bounded.join(', ')}); some people may be missing.`);
    return lines.join('\n');
  });
}

async function runPromote(engine: BrainEngine, rest: string[]): Promise<void> {
  const { flags, on, positional } = parseFlags(rest, ['--source', '--into', '--into-source', '--visibility', '--slug', '--name', '--alias', '--facts', '--expect'], ['--dry-run', '--json']);
  if (positional.length !== 1) usageError('Name exactly one candidate id.');
  if (flags['--into'] && (flags['--slug'] || flags['--name'])) usageError('--into merges into an existing page; it takes no --slug or --name.');
  if (!on.has('--dry-run') && !flags['--expect']) usageError('Preview first with --dry-run, then pass the digest it prints with --expect.');
  const intoSource = flags['--into-source']?.at(-1);
  if (intoSource && !isValidSourceId(intoSource)) usageError(`Invalid target source id "${intoSource}".`);
  const rawVis = flags['--visibility']?.at(-1);
  if (rawVis !== undefined && rawVis !== 'private' && rawVis !== 'world') usageError(`--visibility must be private or world; got "${rawVis}".`);
  const visibility = rawVis as 'private' | 'world' | undefined;
  const facts = flags['--facts']?.flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
  if (facts?.some(v => !/^[0-9]+$/.test(v))) usageError('--facts takes fact row ids separated by commas.');
  const sourceId = await sourceOf(engine, flags);
  const { promote } = await import('../core/people/promote.ts');
  const report = await promote(contextFor(engine, sourceId), { sourceId, candidate: positional[0]!, into: flags['--into']?.at(-1), intoSource, visibility, slug: flags['--slug']?.at(-1),
    name: flags['--name']?.at(-1), aliases: flags['--alias'], facts: facts?.map(Number), expect: flags['--expect']?.at(-1), dryRun: on.has('--dry-run') });
  print(on.has('--json'), report, () => {
    if (report.status === 'would_promote' || report.status === 'blocked') {
      const p = report.plan!;
      const targetLabel = p.target_source_id !== p.source_id ? `${p.target_source_id}:${p.target}` : p.target;
      const defaultFallbackNote = p.mode === 'into' && !intoSource && p.target_source_id !== p.source_id ? ` (resolved in source ${p.target_source_id})` : '';
      const lines = [`Preview (nothing written): ${p.mode === 'create' ? `create ${p.target_private ? 'private' : 'world'} page ${targetLabel}` : `merge into ${targetLabel}${defaultFallbackNote}`}${p.title ? ` titled "${p.title}"` : ''}, type ${p.type}.`,
        `  Moves ${p.moves.length} fact(s): ${p.moves.map(m => m.id).join(', ') || 'none'}`,
        ...(p.ineligible.length ? [`  Not movable: ${p.ineligible.map(i => `${i.id} (${i.reason})`).join(', ')}`] : []),
        ...(p.aliases.length ? [`  Aliases added: ${p.aliases.join(', ')}`] : []),
        ...(p.label ? [`  Model check says: ${p.label.replace(/_/g, ' ')} (advisory)`] : []),
        ...(p.suggested_aliases.length ? [`  Suggested aliases (pass --alias to add): ${p.suggested_aliases.join(', ')}`] : []),
        `  Conversations: ${p.conversations.length}`];
      lines.push(p.blocked ? `Cannot promote as is (${p.blocked.reason}): ${p.blocked.message} ${p.blocked.suggestion}`
        : `To apply, run the same command with --expect ${p.digest} instead of --dry-run.`);
      return lines.join('\n');
    }
    if (report.status === 'already_promoted') return `Already promoted (receipt ${report.receipt_id}): ${report.target}; nothing written.`;
    return `${report.page === 'created' ? 'Created' : 'Updated'} ${report.target} and moved ${report.moved.length} fact(s)${report.ineligible.length ? `; ${report.ineligible.length} not movable` : ''}.`
      + `${report.resumed ? ' (resumed)' : ''} Receipt ${report.receipt_id}; reverse with gbrain people undo ${report.receipt_id}.`;
  });
}

async function runVerdict(engine: BrainEngine, rest: string[], sub: 'reject' | 'hold'): Promise<void> {
  const { flags, on, positional } = parseFlags(rest, ['--source'], ['--json']);
  if (positional.length !== 1) usageError('Name exactly one candidate id.');
  const sourceId = await sourceOf(engine, flags);
  const { recordPeopleVerdict } = await import('../core/people/decisions.ts');
  const report = await recordPeopleVerdict(contextFor(engine, sourceId), sourceId, positional[0]!, sub === 'reject' ? 'not_a_page' : 'mixed_name');
  print(on.has('--json'), report, () => `${sub === 'reject' ? 'Rejected' : 'Held'} candidate ${report.candidate_id} (decision ${report.decision_id}, `
    + `${report.store === 'git' ? 'committed to the repository' : report.git_export === 'never' ? 'kept in the database only' : 'kept in the database'}). `
    + `Reverse with gbrain dedupe undo ${report.decision_id}.`);
}

async function runUndo(engine: BrainEngine, rest: string[]): Promise<void> {
  const { flags, on, positional } = parseFlags(rest, ['--source'], ['--json']);
  if (positional.length !== 1) usageError('Name exactly one receipt id.');
  const sourceId = flags['--source'] ? await sourceOf(engine, flags) : undefined;
  const { undoPromote } = await import('../core/people/promote.ts');
  const report = await undoPromote(contextFor(engine, sourceId ?? 'default'), positional[0]!, sourceId);
  print(on.has('--json'), report, () => report.status === 'already_undone' ? `Receipt ${report.receipt_id} was already undone; nothing changed.`
    : `Undid receipt ${report.receipt_id}: ${report.restored.length} fact(s) moved back${report.skipped.length ? `, ${report.skipped.length} left as they are (changed since)` : ''}; `
      + `page ${report.target} ${{ deleted: 'deleted', kept_changed: 'kept (changed since the promote)', kept_in_use: 'kept (other facts link to it now)', aliases_removed: 'aliases removed', unchanged: 'unchanged', absent: 'already gone' }[report.page]}.`);
}
