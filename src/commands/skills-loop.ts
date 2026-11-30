/**
 * gbrain skills check | draft | activate (skill loop v2, PR 1), and the
 * gate for the planned v2 verbs, which exit 2 with skills_subcommand_unavailable
 * instead of printing the skill list. The router (src/cli/command-route.ts,
 * SKILLS_LOOP_VERBS) sends these here before any engine or brain is touched.
 */
import { isAbsolute, resolve as resolvePath, sep } from 'node:path';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import type { RegistryCode } from '../core/error-registry.ts';
import { checkSkill, writeCheckReceipt, SkillCheckError, type CheckHarness, type CheckTarget } from '../core/skills/check.ts';
import { activateDraft, createDraft, draftsRoot, resolveDraft } from '../core/skills/drafts.ts';

const CMD = 'skills';
/** v2 verbs built so far; scripts/build-public-surface.ts lists them in the stable promise. */
export const SKILLS_LOOP_CLI = {
  check: { valued: ['--harness', '--target', '--example'], booleans: ['--json'] },
  draft: { valued: ['--description'], booleans: ['--json'] },
  activate: { valued: ['--skills-dir', '--harness'], booleans: ['--json'] },
} as const;
/** v2 verbs that later releases add: routed here so they refuse plainly instead of listing skills. */
export const SKILLS_LOOP_PLANNED = ['evolve', 'diff', 'undo', 'versions', 'retire', 'candidates', 'follow-dir', 'personal-source', 'share'] as const;

const HELP = 'Usage: gbrain skills <check|draft|activate> [options]\n\n' +
  'Test a skill before it goes live, then put it live. No brain connection or key is needed.\n\n' +
  '  gbrain skills draft <name> [--description <text>] [--json]\n' +
  '        a new draft under GBRAIN_HOME/.gbrain/skill-drafts/<name>/ (SKILL.md and .gbrain-examples.json)\n' +
  '  gbrain skills check <draft name|folder> [--harness claude-code|codex] [--target local|personal|shared]\n' +
  '        [--example "<request>"]... [--json]\n' +
  '        lint, secrets and routing against the skills the harness loads; exit 0 pass or advisory, 1 fail\n' +
  '  gbrain skills activate <draft name|folder> --skills-dir <absolute folder> [--harness <h>] [--json]\n' +
  '        checks the draft again, then puts it live in <folder>/<name>; a name that is already live is refused\n';

function fail(e: unknown, json: boolean): never {
  if (e instanceof SkillCheckError) exitCliError(opError(e.code as RegistryCode, e.message, e.fix ?? 'See gbrain skills --help.', { docs: 'docs/guides/skill-development.md#' + e.code }), CMD, { json });
  if (e instanceof OperationError) exitCliError(e, CMD, { json });
  throw e;
}

function parse(args: string[], valued: readonly string[], booleans: readonly string[]): { pos: string[]; vals: Record<string, string[]>; flags: Set<string> } {
  const pos: string[] = []; const vals: Record<string, string[]> = {}; const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') { process.stdout.write(HELP); process.exit(0); }
    if (valued.includes(a)) { const v = args[++i]; if (v === undefined || v.startsWith('--') || v === '-h') exitCliError(usageError(a + ' needs a value.', 'Pass it as ' + a + ' <value>, for example gbrain skills check weekly-report --harness claude-code.'), CMD); (vals[a] ??= []).push(v); continue; }
    if (booleans.includes(a)) { flags.add(a); continue; }
    if (a.startsWith('--')) exitCliError(usageError('Unknown flag ' + a + '.', 'Remove ' + a + '; this subcommand takes ' + [...valued, ...booleans].join(', ') + '.', { code: 'unknown_flag' }), CMD);
    pos.push(a);
  }
  return { pos, vals, flags };
}

const harnessOf = (v?: string): CheckHarness | null => {
  if (v === undefined) return process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT ? 'claude-code' : process.env.CODEX_HOME || process.env.CODEX_SANDBOX || process.env.CODEX_CI ? 'codex' : null;
  if (v === 'claude-code' || v === 'codex') return v;
  exitCliError(usageError('--harness must be claude-code or codex.', 'Pass --harness claude-code or --harness codex.'), CMD);
};

const out = (doc: unknown, json: boolean, human: string) => process.stdout.write(json ? JSON.stringify(doc) + '\n' : human + '\n');

export async function runSkillsLoop(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') { process.stdout.write(HELP); return; }
  if ((SKILLS_LOOP_PLANNED as readonly string[]).includes(sub)) exitCliError(opError('skills_subcommand_unavailable', 'gbrain skills ' + sub + ' is not in this gbrain release yet.', 'Upgrade gbrain (gbrain upgrade) and check gbrain skills --help.', { docs: 'docs/guides/skill-development.md#skills_subcommand_unavailable' }), CMD);
  if (!(sub in SKILLS_LOOP_CLI)) exitCliError(usageError('gbrain skills-loop has no subcommand "' + sub + '".', 'Use one of: ' + Object.keys(SKILLS_LOOP_CLI).join(', ') + '.'), CMD);
  const spec = SKILLS_LOOP_CLI[sub as keyof typeof SKILLS_LOOP_CLI];
  const { pos, vals, flags } = parse(rest, spec.valued, spec.booleans);
  const json = flags.has('--json');
  try {
    if (sub === 'draft') {
      if (pos.length !== 1) exitCliError(usageError('gbrain skills draft takes one name.', 'Example: gbrain skills draft weekly-report'), CMD);
      const r = createDraft(pos[0]!, { description: vals['--description']?.[0], env: process.env });
      out({ schema_version: 1, ...r }, json, 'Draft at ' + r.dir + '. Fill in SKILL.md and 3 to 5 example requests in .gbrain-examples.json, then: gbrain skills check ' + pos[0]);
      return;
    }
    if (pos.length !== 1) exitCliError(usageError('gbrain skills ' + sub + ' takes one draft name or folder.', 'Pass exactly one, for example gbrain skills ' + sub + ' weekly-report.'), CMD);
    if (sub === 'check') {
      const target = (vals['--target']?.[0] ?? 'local') as CheckTarget;
      if (!['local', 'personal', 'shared'].includes(target)) exitCliError(usageError('--target must be local, personal or shared.', 'Omit it for local.'), CMD);
      const r = await checkSkill(resolveDraft(pos[0]!, process.env), { harness: harnessOf(vals['--harness']?.[0]), target, examples: vals['--example'] ?? [], env: process.env });
      if (resolvePath(r.dir).startsWith(draftsRoot(process.env) + sep)) writeCheckReceipt(r);
      out(r, json, [
        'verdict: ' + r.verdict + (r.name ? ' (' + r.name + ')' : ''),
        'routing: ' + r.routing.routed + ' of ' + r.routing.own_phrases + ' trigger phrases' + (r.routing.phrases_skipped ? ' (' + r.routing.phrases_skipped + ' more not tested)' : '') + ', ' + r.routing.examples_routed + ' of ' + r.routing.examples + ' example requests (catalog: ' + r.catalog + ', word ranking)',
        ...r.overlap.map(o => 'nearest: ' + o.skill + ' ' + o.score + (o.stolen.length ? ', would take ' + o.stolen.length + ' of its phrases' : '')),
        r.privacy.secrets.length ? 'secrets: ' + r.privacy.secrets.map(s => s.file + ':' + s.line + ' ' + s.pattern).join(', ') : 'secrets: none',
        ...r.lint.map(l => l.level + ' ' + l.code + ': ' + l.message),
      ].join('\n'));
      if (r.verdict === 'fail') setCliExitVerdict(1);
      return;
    }
    const skillsDir = vals['--skills-dir']?.[0];
    if (!skillsDir || !isAbsolute(skillsDir)) exitCliError(usageError('gbrain skills activate needs the absolute folder to save into.', 'Pass --skills-dir <absolute folder your harness loads>, for example --skills-dir ~/.claude/skills (expanded).'), CMD, { json });
    const r = await activateDraft(pos[0]!, { skillsDir, harness: harnessOf(vals['--harness']?.[0]), env: process.env });
    out(r, json, r.event + ' ' + r.name + ' at ' + r.live_dir + ' (check: ' + r.check.verdict + ')' + (r.advisories.length ? '\n' + r.advisories.map(a => 'advisory: ' + a).join('\n') : ''));
  } catch (e) {
    fail(e, json);
  }
}
