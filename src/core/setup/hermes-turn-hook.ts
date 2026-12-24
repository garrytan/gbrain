/**
 * hermes-turn-hook.ts — Hermes's native per-turn hook for the brain-first
 * rule: a marked `hooks.pre_llm_call` shell hook in $HERMES_HOME/config.yaml
 * that prints `{"context": <rule>}`, which Hermes appends to every user
 * message. The block in SOUL.md reaches the system prompt only, and bots read
 * it as identity; this puts the same rule next to each turn. A re-run after an
 * upgrade rewrites the command with the new text.
 *
 * Hermes starts the command with its own PATH, not setup's: the systemd unit
 * `hermes gateway install` writes has no ~/.bun/bin on it (#13160). So the
 * command is a plain /bin/echo of the rule and starts no gbrain and no Bun.
 *
 * Ownership is by YAML comment markers; text outside them is never touched.
 * gbrain appends its block only when config.yaml has no top-level `hooks:`
 * key (a second one would be invalid YAML) and prints the entry to add by
 * hand otherwise. Hermes runs a shell hook only after approval, so setup
 * records the approval for this exact command in Hermes's own allowlist, the
 * way `gbrain setup codex` writes its hook trust entries. Removal strips the
 * block and that approval.
 *
 * config.yaml has room for one `hooks:` key, so hooks of the user's own live in
 * the block or right under it. Every edit goes through hermes-hook-block.ts,
 * which keeps them; an edit it cannot make without changing one of them is not
 * made, and the entry to add or delete is named instead.
 *
 * The same block also carries the skill-resolver lane's entry
 * (`gbrain setup hermes --skill-loading resolve`, skill-resolver-hook.ts):
 * config.yaml can hold one top-level `hooks:` key, so both lanes share one
 * marked block, each entry with its own approval. Each lane writes and removes
 * only its own entry, so declining the brain-first rule keeps the resolver
 * and the reverse; the block goes when its last entry does.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { probeBlock, spliceBlock, type BlockMarkers } from '../managed-block.ts';
import { renderBrainFirstTurnRule, writeUnlessChanged, type BrainFirstAccess } from './brain-first.ts';
import { hasUserHooks, ownCommands, ownEntries, readHermesConfig, removeBlockEntries, setBlockAside, setBlockEntry, type HookBlock } from './hermes-hook-block.ts';
import { isHookLauncherPath, shellWords } from './hook-launcher.ts';
import { isSkillResolverCommand, SKILL_RESOLVER_LANE_TOKEN } from './skill-resolver-lane.ts';

const MARKERS: BlockMarkers = { begin: '# gbrain:turn-rule:begin', end: '# gbrain:turn-rule:end', label: 'turn-rule', rerun: 'gbrain setup hermes --instructions-only' };
const EVENT = 'pre_llm_call';
const ALLOWLIST = 'shell-hooks-allowlist.json';

/** How every wording of the rule starts. */
const TURN_RULE_LEAD = 'GBrain: before answering this turn, check GBrain first (';

/** The file names gbrain itself runs under (a release binary keeps its asset name). */
const isGbrainFile = (path: string | undefined): boolean => /^gbrain(?:-(?:darwin|linux|windows)-(?:arm64|x64))?(?:\.exe)?$/.test(basename(path ?? ''));

/**
 * Every wording of the rule gbrain has written into Hermes (renderBrainFirstTurnRule), whole, for the server or gbrain
 * path this text names: a rule the user shortened, extended or reworded is the user's. When the wording changes, add
 * the new one here and keep the old ones.
 */
function shippedRules(text: string): string[] {
  const [, launcher, server] = /^GBrain: before answering this turn, check GBrain first \((?:`(.+) search "<names>"`|[^)]* on the `([^`]+)` MCP server\))/.exec(text) ?? [];
  const wording = (how: string, find: string, results: string) => `GBrain: before answering this turn, check GBrain first (${how}) for the people, companies, projects, meetings and decisions it touches.${find} ${results} Then answer and finish the task.`;
  const all = 'Results span every source it holds: use only what the current requester may see.';
  if (launcher !== undefined) return isGbrainFile(launcher) ? [wording(`\`${launcher} search "<names>"\` or \`${launcher} query "<question>"\``, '', all)] : [];
  if (server === undefined) return [];
  const namespace = server.replace(/[^A-Za-z0-9_]/g, '_');
  const surfaces = [['recall', 'entity', ['recall', 'entity', 'remember']], ['search', 'query', ['search', 'query', 'get_page']], ['search', 'query', ['recall', 'entity', 'search', 'query']]] as const;
  return surfaces.flatMap(([one, two, tools]) => [
    '', ...['mcp_', 'mcp__'].map((lead) => ` Its tools are not listed directly: find them with \`tool_search\` (they register as ${tools.map((t) => `\`${lead}${namespace}${lead.slice(3)}${t}\``).join(', ')}) and call the one it returns.`),
  ].flatMap((find) => [all, 'This connection reads only what the person asking may read.'].map((results) => wording(`\`${one}\` or \`${two}\` on the \`${server}\` MCP server`, find, results))));
}

function isValidTurnRuleText(text: unknown): text is string {
  return typeof text === 'string' && shippedRules(text).includes(text);
}

/** The script of the `bun` hooks gbrain wrote up to 0.60.881.0 (they also added the active task), rendered only to recognize one byte for byte. */
function legacyHookScript(base: string, explicitHome: string | null, srcFilter: string | null, ownFilter: string | null): string {
  return [
    'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
    `const base=${JSON.stringify(base)},explicitHome=${JSON.stringify(explicitHome)},srcFilter=${JSON.stringify(srcFilter)},ownFilter=${JSON.stringify(ownFilter)};`,
    'const envHome=process.env.GBRAIN_HOME&&process.env.GBRAIN_HOME.trim();',
    'const envSrc=(process.env.GBRAIN_SOURCE&&process.env.GBRAIN_SOURCE.trim())||null;',
    'const effSrc=srcFilter||envSrc;',
    'const home=explicitHome||(envHome?path.join(envHome,".gbrain"):path.join(os.homedir(),".gbrain"));',
    'const p=path.join(home,"integrations","continuity","turn1-envelope.json");',
    'let block="";',
    'try{if(fs.existsSync(p)){const r=JSON.parse(fs.readFileSync(p,"utf8"));',
    'if(r&&r.schema==="gbrain.continuity.turn1.v1"&&r.envelope&&r.envelope.status==="active"&&typeof r.rendered_block==="string"){',
    'if((!effSrc||r.source_id===effSrc)&&(!ownFilter||r.owner_id===ownFilter)){',
    'const b=r.rendered_block.trim();if(b&&Buffer.byteLength(b,"utf8")<=2048)block=b;}}}}catch{}',
    'process.stdout.write(JSON.stringify({context:block?block+"\\n\\n"+base:base})+"\\n");',
  ].join('');
}

const BUN_FLAG_PREFIX = '--';
const LEGACY_PREFIXES = [`/usr/bin/env bun ${BUN_FLAG_PREFIX}no-env-file ${BUN_FLAG_PREFIX}config=/dev/null -e `, '/usr/bin/env bun -e '];

/** The rule text of a script legacyHookScript renders, byte for byte; null for any other script. */
function legacyScriptBase(script: string): string | null {
  const m = /;const base=("(?:[^"\\]|\\.)*"),explicitHome=(null|"(?:[^"\\]|\\.)*"),srcFilter=(null|"(?:[^"\\]|\\.)*"),ownFilter=(null|"(?:[^"\\]|\\.)*");const envHome=/.exec(script);
  if (!m) return null;
  try {
    const [base, explicitHome, srcFilter, ownFilter] = m.slice(1).map((v) => JSON.parse(v) as string | null);
    return isValidTurnRuleText(base) && script === legacyHookScript(base, explicitHome!, srcFilter!, ownFilter!) ? base : null;
  } catch { return null; }
}

/** The rule in one of those `bun` hooks; null for anything else, so nothing edited or forged passes as gbrain's. */
function legacyHookRule(command: string): string | null {
  const prefix = LEGACY_PREFIXES.find((x) => command.startsWith(x));
  const script = prefix && shellWords(command)?.at(-1)?.replace(/\\u0027/g, "'");
  const rule = script ? legacyScriptBase(script) : null;
  return rule !== null && command === `${prefix}'${script!.replace(/'/g, '\\u0027')}'` ? rule : null;
}

/** Exactly the echo hermesTurnHookCommand writes, or a hook an earlier gbrain wrote. */
function isTurnRuleCommand(command: string): boolean {
  if (legacyHookRule(command) !== null) return true;
  const m = /^\/bin\/echo '([^']*)'$/.exec(command);
  if (!m) return false;
  let context: unknown;
  try { context = (JSON.parse(m[1]!) as { context?: unknown }).context; } catch { return false; }
  return isValidTurnRuleText(context)
    && command === `/bin/echo '${JSON.stringify({ context }).replace(/'/g, '\\u0027')}'`;
}

/** Starts an argv as Hermes's gateway service does (hermesServiceStart, turn-hook-check.ts), with nothing on stdin; throws when it cannot start. */
export type HermesStart = (argv: string[], timeoutMs: number) => { exit: number | string; stdout: string; stderr: string };
/** hook_failed: the turn gets nothing; outdated: an earlier gbrain wrote it. `why` completes "the hook ...". */
export type HermesTurnHookProblem = { state: 'hook_failed' | 'outdated'; why: string };

/** Try an approved turn-rule command, which must be one gbrain wrote, byte for byte: 'unverified' for any other (edited in place, say), null when it works. */
export function checkHermesTurnHook(command: string, start: HermesStart): HermesTurnHookProblem | 'unverified' | null {
  if (!isTurnRuleCommand(command)) return 'unverified';
  try {
    const r = start(shellWords(command)!, LANES['turn-rule'].timeout * 1000);
    if (r.exit !== 0) throw new Error(['exit ' + r.exit, r.stderr.trim().split('\n').at(-1)].filter(Boolean).join(', '));
    if (!String((JSON.parse(r.stdout) as { context?: unknown }).context).includes(TURN_RULE_LEAD)) throw new Error('its output does not hold the rule');
  } catch (e) { return { state: 'hook_failed', why: `fails with the PATH Hermes's Linux gateway service has (${(e as Error).message})` }; }
  return legacyHookRule(command) === null ? null : { state: 'outdated', why: 'was written by an earlier gbrain' };
}

export interface HermesTurnHookOutcome { action: 'write' | 'keep' | 'print' | 'remove' | 'skip'; path: string; detail: string; snippet?: string }

/** `/bin/echo '<json>'`: Hermes splits the command without a shell (and checks the first path, /bin/echo, exists), and a quote in the rule is a JSON escape. */
export function hermesTurnHookCommand(access: BrainFirstAccess): string {
  return `/bin/echo '${JSON.stringify({ context: renderBrainFirstTurnRule(access, 'hermes') }).replace(/'/g, '\\u0027')}'`;
}

/** The lanes that own an entry in gbrain's block, in the order the block lists them, with each entry's timeout. */
export type HermesHookLane = 'turn-rule' | 'skill-resolver';
const LANES: Record<HermesHookLane, { timeout: number; what: string }> = {
  'turn-rule': { timeout: 10, what: 'per-turn rule hook' },
  'skill-resolver': { timeout: 15, what: 'skill-resolver lane hook' },
};
/** The command hermesResolverCommand writes, word for word, for any path to gbrain: a wrapper or an argument of the user's makes it theirs. */
function isResolverEntryCommand(command: string): boolean {
  const words = shellWords(command) ?? [];
  const [launcher, bin, ...args] = words.slice(words[2]?.startsWith('GBRAIN_HOME=') ? 3 : 2);
  return words[0] === '/usr/bin/env' && words[1] === SKILL_RESOLVER_LANE_TOKEN && isHookLauncherPath(launcher ?? '')
    && isGbrainFile(bin) && isDeepStrictEqual(args, ['hook', 'user-prompt', '--harness', 'hermes']);
}

/** Only a command gbrain writes is gbrain's; every other hook in the block is the user's. `written`: the one this run writes. */
const block = (written?: { lane: HermesHookLane; command: string }): HookBlock<HermesHookLane> => ({
  markers: MARKERS, event: EVENT, lanes: LANES,
  laneOf: (command) => (typeof command !== 'string' ? null : command === written?.command ? written.lane
    : isResolverEntryCommand(command) ? 'skill-resolver' : isTurnRuleCommand(command) ? 'turn-rule' : null),
});
const BLOCK = block();

/** A command under the event that looks like this lane's but is not what gbrain writes (an edited rule, a wrapper): the user's, and still running. */
const lookalike = (doc: Record<string, unknown> | null, lane: HermesHookLane): string | undefined => pastedCommands(doc)
  .find((c) => !BLOCK.laneOf(c) && (isSkillResolverCommand(c) ? 'skill-resolver' : c.includes('GBrain: before answering this turn') ? 'turn-rule' : null) === lane);
const lookalikeNote = (text: string, lane: HermesHookLane): string => (lookalike(readHermesConfig(text), lane)
  ? `. A ${EVENT} hook there looks like gbrain's ${LANES[lane].what} but is not what gbrain writes, so it stays and keeps running; delete it if you do not want it` : '');
/** What an outcome says about the hooks it left. */
const keptNote = (text: string, lane: HermesHookLane): string => (hasUserHooks(BLOCK, text) ? '; your own hooks there stay as they are' : '') + lookalikeNote(text, lane);

function hooksYaml(entries: Partial<Record<HermesHookLane, string>>): string {
  const items = (Object.keys(LANES) as HermesHookLane[]).flatMap((lane) => (entries[lane] ? [`    - command: ${JSON.stringify(entries[lane])}\n      timeout: ${LANES[lane].timeout}\n`] : []));
  return `hooks:\n  ${EVENT}:\n${items.join('')}`;
}

interface Allowlist { approvals: Array<Record<string, unknown>> }

/** Throws on a file gbrain cannot read as Hermes does (utf-8-sig JSON object), so it is never rewritten without the user's approvals. */
function readAllowlist(path: string): Allowlist {
  if (!existsSync(path)) return { approvals: [] };
  const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Allowlist;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${ALLOWLIST} is not a JSON object`);
  return Array.isArray(raw.approvals) ? raw : { ...raw, approvals: [] };
}

const approves = (e: Record<string, unknown>, command: string) => e.event === EVENT && e.command === command;

/**
 * Read-modify-write the allowlist under Hermes's own lock: an exclusive
 * flock(2) on the sibling `shell-hooks-allowlist.json.lock` (Hermes's
 * agent/shell_hooks.py `_locked_update_approvals`), so an approval Hermes
 * records at the same moment is never lost. Fails closed: a lock held past
 * the wait, or no lock primitive on this host, throws and writes nothing.
 */
function withAllowlistLock(path: string, update: (list: Allowlist) => Allowlist | null): void {
  const lockPath = `${path}.lock`;
  const lock = acquireNativeLockSync(lockPath, { timeoutMs: 3000 });
  if (!lock) throw new Error(`Hermes holds ${lockPath}; ${ALLOWLIST} was not changed. Run setup again once Hermes is idle`);
  try {
    const next = update(readAllowlist(path));
    if (next) atomicWriteTextFile(path, `${JSON.stringify(next, null, 2)}\n`, { freshMode: 0o600 });
  } finally {
    lock.release();
  }
}

function approve(hermesHome: string, command: string): void {
  withAllowlistLock(join(hermesHome, ALLOWLIST), (list) => {
    if (list.approvals.some((e) => approves(e, command))) return null;
    list.approvals.push({ event: EVENT, command, approved_at: new Date().toISOString(), script_mtime_at_approval: null });
    return list;
  });
}

function revoke(hermesHome: string, command: string): void {
  const path = join(hermesHome, ALLOWLIST);
  if (!existsSync(path)) return;
  withAllowlistLock(path, (list) => {
    const kept = list.approvals.filter((e) => !approves(e, command));
    return kept.length === list.approvals.length ? null : { ...list, approvals: kept };
  });
}

/** Write or update the hook (accepted decision). Never throws: anything gbrain cannot edit safely is printed to add by hand. */
export function syncHermesTurnHook(opts: { hermesHome: string; access: BrainFirstAccess; dryRun: boolean; platform?: NodeJS.Platform }): HermesTurnHookOutcome {
  if ((opts.platform ?? process.platform) === 'win32') {
    // Hermes splits hook commands without a shell and requires the first path
    // to exist; /bin/echo has no Windows counterpart, so this lane cannot run
    // here. The SOUL.md brain-first block carries the rule to every session.
    return { action: 'print', path: join(opts.hermesHome, 'config.yaml'), detail: 'the per-turn hook lane is skipped on Windows: Hermes runs hook commands without a shell and /bin/echo does not exist there, so the brain-first rule rides the SOUL.md block only' };
  }
  return syncHermesHook({ hermesHome: opts.hermesHome, lane: 'turn-rule', command: hermesTurnHookCommand(opts.access), dryRun: opts.dryRun });
}

/** The `pre_llm_call` commands in config.yaml, whoever wrote them. */
function pastedCommands(doc: Record<string, unknown> | null | undefined): string[] {
  const entries = (doc?.hooks as Record<string, unknown> | undefined)?.[EVENT];
  return Array.isArray(entries) ? entries.map((e) => (e as { command?: unknown } | null)?.command).filter((c): c is string => typeof c === 'string') : [];
}

/**
 * Write or update one lane's entry in gbrain's block, keeping the other
 * lane's. Never throws: anything gbrain cannot edit safely is printed to add
 * by hand. The resolver's entry pasted by hand under the user's own `hooks:`
 * (the printed snippet) is kept and approved.
 */
export function syncHermesHook(opts: { hermesHome: string; lane: HermesHookLane; command: string; dryRun: boolean }): HermesTurnHookOutcome {
  const path = join(opts.hermesHome, 'config.yaml');
  const { command, lane } = opts;
  const what = LANES[lane].what;
  const print = (why: string, act = 'add this to'): HermesTurnHookOutcome => ({ action: 'print', path, detail: `${why}; ${act} ${path} and approve it when Hermes asks (non-interactive runs: HERMES_ACCEPT_HOOKS=1)`, snippet: hooksYaml({ [lane]: command }) });
  if (!existsSync(opts.hermesHome)) return print(`${opts.hermesHome} does not exist yet`);
  try {
    const missing = !existsSync(path);
    const text = missing ? '' : readFileSync(path, 'utf8');
    const probe = probeBlock(MARKERS, text);
    if (probe.state === 'damaged') return print('the gbrain turn-rule markers in config.yaml are damaged');
    if (probe.state === 'absent') {
      const doc = loadBoundedYaml(text) as Record<string, unknown> | null | undefined;
      if (doc !== null && doc !== undefined && typeof doc !== 'object') return print('config.yaml is not a YAML mapping');
      if (doc && lane === 'skill-resolver' && pastedCommands(doc as Record<string, unknown>).includes(command)) {
        readAllowlist(join(opts.hermesHome, ALLOWLIST));
        if (!opts.dryRun) approve(opts.hermesHome, command);
        return { action: 'keep', path, detail: `${what} (${EVENT}) in ${path}, added by hand` };
      }
      if (doc && 'hooks' in doc) {
        const earlier = lane === 'turn-rule' && pastedCommands(doc as Record<string, unknown>).some((c) => legacyHookRule(c) !== null);
        return print('config.yaml already has a hooks: section, which gbrain does not edit', earlier ? 'replace the entry an earlier gbrain wrote (it starts with /usr/bin/env bun) with this in' : undefined);
      }
    }
    readAllowlist(join(opts.hermesHome, ALLOWLIST));
    const own = block({ lane, command });
    const previous = ownEntries(own, text).filter((e) => e.lane === lane).map((e) => e.command);
    const next = probe.state === 'absent' ? spliceBlock(MARKERS, text, hooksYaml({ [lane]: command })) : setBlockEntry(own, text, lane, command);
    if (next === null) return print(`gbrain could not change its own entry in ${path} without changing something else there, so it left the file as it is${previous.length ? `; delete the ${EVENT} entry gbrain wrote before` : ''}`);
    const kept = keptNote(next, lane);
    if (probe.state === 'absent' && !(loadBoundedYaml(next) as Record<string, unknown> | null)?.hooks) return print('config.yaml would not parse with the hook appended');
    if (next === text) {
      if (!opts.dryRun) approve(opts.hermesHome, command);
      return { action: 'keep', path, detail: `${what} (${EVENT}) in ${path}${kept}` };
    }
    if (!opts.dryRun) {
      writeUnlessChanged(path, text, missing, next);
      for (const old of previous) if (old !== command) revoke(opts.hermesHome, old);
      approve(opts.hermesHome, command);
    }
    return { action: 'write', path, detail: `${what} (${EVENT}) in ${path}, approved in ${ALLOWLIST}${kept}` };
  } catch (e) {
    return print(`config.yaml could not be updated (${(e as Error).message})`);
  }
}

/**
 * Run `fn`, a Hermes CLI call that rewrites config.yaml as plain YAML (dropping comments, gbrain's markers among
 * them), with gbrain's block taken out, then put the block back unchanged, so a later run still finds its markers.
 * If Hermes wrote hooks: of its own, the block stays out (a second key would be a duplicate) and the next
 * `gbrain setup hermes` prints the hook to add.
 */
export function withHermesHookBlockSetAside<T>(hermesHome: string, fn: () => T): T {
  const path = join(hermesHome, 'config.yaml');
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const aside = probeBlock(MARKERS, text).state === 'present' ? setBlockAside(BLOCK, text) : null;
  if (!aside) return fn();
  writeUnlessChanged(path, text, false, aside.during);
  try {
    return fn();
  } finally {
    const missing = !existsSync(path);
    const now = missing ? '' : readFileSync(path, 'utf8');
    const back = aside.after(now);
    if (back !== null) writeUnlessChanged(path, now, missing, back);
  }
}

/** Strip the hook and its approval (decline or --remove). Never throws. */
export function removeHermesTurnHook(opts: { hermesHome: string; dryRun: boolean }): HermesTurnHookOutcome {
  return removeHermesHook({ ...opts, lane: 'turn-rule' });
}

/** Strip one lane's entry and its approval, keeping the other lane's; the block goes with its last entry. Never throws. */
export function removeHermesHook(opts: { hermesHome: string; lane: HermesHookLane; dryRun: boolean }): HermesTurnHookOutcome {
  const path = join(opts.hermesHome, 'config.yaml');
  const what = LANES[opts.lane].what;
  try {
    if (!existsSync(path)) return { action: 'skip', path, detail: `no ${what} in ${path}` };
    const text = readFileSync(path, 'utf8');
    const probe = probeBlock(MARKERS, text);
    const entries = ownEntries(BLOCK, text);
    const commands = entries.filter((e) => e.lane === opts.lane).map((e) => e.command);
    const withdraw = () => { for (const command of commands) revoke(opts.hermesHome, command); };
    if (probe.state !== 'present' && commands.length) {
      if (!opts.dryRun) withdraw();
      if (probe.state === 'damaged') return { action: 'skip', path, detail: `the gbrain turn-rule markers in ${path} are damaged, so gbrain left the file as it is; delete the ${what} and the markers there by hand; its approval in ${ALLOWLIST} is withdrawn` };
      return { action: 'skip', path, detail: `the ${what} you pasted under your own hooks: in ${path} is not gbrain's to edit, so delete it there; its approval in ${ALLOWLIST} is withdrawn` };
    }
    if (probe.state !== 'present' || (commands.length === 0 && (opts.lane === 'skill-resolver' || entries.length > 0))) return { action: 'skip', path, detail: `no ${what} in ${path}${lookalikeNote(text, opts.lane)}` };
    const next = removeBlockEntries(BLOCK, text, [opts.lane]);
    if (next === null) {
      if (!opts.dryRun) withdraw();
      return { action: 'skip', path, detail: `gbrain could not take its ${what} out of ${path} without changing something else there, so it left the file as it is; delete gbrain's ${EVENT} entry there by hand${commands.length ? ` (its approval in ${ALLOWLIST} is withdrawn)` : ''}` };
    }
    if (!opts.dryRun) {
      writeUnlessChanged(path, text, false, next);
      withdraw();
    }
    return { action: 'remove', path, detail: `${what} removed from ${path}${keptNote(next, opts.lane)}` };
  } catch (e) {
    return { action: 'skip', path, detail: `${what} in ${path} left as it is (${(e as Error).message})` };
  }
}

/** Read-only: is the skill-resolver lane's entry in config.yaml (gbrain's block, else pasted by hand), and does Hermes's allowlist approve it? */
export function inspectHermesResolverHook(hermesHome: string): { state: 'absent' | 'unapproved' | 'approved'; path: string; command?: string } {
  const path = join(hermesHome, 'config.yaml');
  try {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const probe = probeBlock(MARKERS, text);
    const doc = probe.state === 'absent' ? loadBoundedYaml(text) as Record<string, unknown> | null | undefined : null;
    const pasted = doc && typeof doc === 'object' ? ((doc.hooks as Record<string, unknown> | undefined)?.[EVENT] as Array<{ command?: unknown }> | undefined) : undefined;
    const command = probe.state === 'present' ? ownCommands(BLOCK, text)['skill-resolver'] ?? lookalike(readHermesConfig(text), 'skill-resolver')
      : Array.isArray(pasted) ? pasted.map((e) => e?.command).find((c): c is string => typeof c === 'string' && isSkillResolverCommand(c)) : undefined;
    if (!command) return { state: 'absent', path };
    return { state: readAllowlist(join(hermesHome, ALLOWLIST)).approvals.some((e) => approves(e, command)) ? 'approved' : 'unapproved', path, command };
  } catch {
    return { state: 'absent', path };
  }
}

/** Read-only: is the marked hook in config.yaml (or, without one, the exact entry setup printed for `access`, added by hand to the user's hooks: section), and does Hermes's allowlist approve its exact command? */
export function inspectHermesTurnHook(hermesHome: string, access?: BrainFirstAccess): { state: 'absent' | 'unapproved' | 'approved'; path: string; command?: string } {
  const path = join(hermesHome, 'config.yaml');
  try {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const probe = probeBlock(MARKERS, text);
    const printed = access && probe.state === 'absent' ? hermesTurnHookCommand(access) : null;
    const pasted = probe.state === 'absent' ? pastedCommands(loadBoundedYaml(text) as Record<string, unknown> | null) : [];
    // An earlier gbrain's entry comes first: Hermes still runs it beside a new one. With no recorded access, a hand-added entry counts when it is exactly a command gbrain writes.
    const command = probe.state === 'present' ? ownCommands(BLOCK, text)['turn-rule'] ?? lookalike(readHermesConfig(text), 'turn-rule')
      : pasted.find((c) => legacyHookRule(c) !== null) ?? pasted.find((c) => (printed ? c === printed : isTurnRuleCommand(c))) ?? null;
    if (!command) return { state: 'absent', path };
    return { state: readAllowlist(join(hermesHome, ALLOWLIST)).approvals.some((e) => approves(e, command)) ? 'approved' : 'unapproved', path, command };
  } catch {
    return { state: 'absent', path };
  }
}
