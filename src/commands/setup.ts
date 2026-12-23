/**
 * `gbrain setup <harness>` (D8): one command from an installed CLI to a
 * harness with memory. An orchestrator over the existing pieces, never a new
 * installation system:
 *
 *   - target first: resolve the brain (existing local, hosted, or a new
 *     keyless PGLite brain through `gbrain init --pglite --no-embedding`), the
 *     source, the transport, the absolute launcher and the registration owner,
 *     print them, and refuse (coded) before any write when another owner holds
 *     the target: a live PGLite server, an unowned entry, another install, the
 *     bootstrap harness lane, or a hosted connection (never a new local brain);
 *   - consent as three recorded decisions: wiring scope, automatic capture and
 *     provider use. Memory-only (the default) installs the read-context hooks
 *     SessionStart and UserPromptSubmit only; Stop/SessionEnd capture and
 *     provider use need `--capture` / `--providers`; existing opt-outs win;
 *   - hash-keyed ownership through the connection receipt
 *     (src/core/setup/claude-code.ts), so a resume never duplicates an entry
 *     and `--remove` deletes only unchanged owned entries;
 *   - verify through the `harness_wiring` smoke (spawn the registered argv,
 *     initialize + tools/list + recall), reporting configured /
 *     connection-verified / native-pending / native-verified.
 *
 * Engine-free: setup never opens the database itself.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { removeHermesTurnHook, syncHermesTurnHook } from '../core/setup/hermes-turn-hook.ts';
import { hermesMcpStep } from './setup-hermes-mcp.ts';
import { removeOpenclawTurnPlugin, syncOpenclawTurnPlugin } from '../core/setup/openclaw-turn-plugin.ts';
import { describeOpenclawSkill, operatorRuleProblem, readOpenclawSkillState, removeOpenclawSkillPlugin, syncOpenclawSkillPlugin, type OpenclawSkillResult, type OpenclawSkillTuning, type OpenclawSuggestClass } from '../core/setup/openclaw-skill-plugin.ts';
import { parseSendGuardFlags, validateSendGuardAllow } from '../core/setup/openclaw-send-guard.ts';
import { runOpenclawSendGuardStatus } from './setup-openclaw-status.ts';
import { describePiSkill, readPiSkillState, removePiSkillExtension, syncPiSkillExtension } from '../core/setup/pi-skill-extension.ts';
import { hasTurnRuleHook, isTurnRuleHarness, removeTurnRuleHook, syncTurnRuleHook, type TurnHookOutcome, type TurnRuleHarness } from '../core/setup/turn-hook.ts';
import { inspectTurnHook, TURN_HOOK_NATIVE_INSPECT, turnHookFix, verifyTurnHook, type TurnHookVerdict } from '../core/setup/turn-hook-check.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { cliRenderContext, docsUrl, renderCliError, renderNotice, shellQuote as shellQuoteArgv, type Action, type Notice } from '../core/agent-output.ts';
import { writeCliNotices } from '../core/interop-notices.ts';
import { BOT_HARNESSES, renderedExposure, sharedTokenNotice, writeExposureNotice, type ExposureServes } from '../core/grants/shared-exposure.ts';
import { claudeCodeChannelPlugins, claudeCodeMayBeShared, exposureServesVia } from './shared-exposure-local.ts';
import { setupFirstRunNotices } from './init-first-run.ts';
import { detectHarnessBinary, harnessFinishLines, harnessUnchangedLine, rewriteMissingHarnessNotices, type HarnessBinaryCheck } from './setup-harness-binary.ts';
import { wakeshiftPublished } from '../core/wakeshift/config.ts';
import { findOpenclawBin, installWakeshiftOpenclaw, networkHooksQuestion, openclawGatewayBind, wakeshiftOpenclawInstallArgv, WAKESHIFT_OPENCLAW_PACKAGE, WAKESHIFT_OPENCLAW_VERSION, type OpenclawRun } from './setup-openclaw-wakeshift.ts';
import { requireConsent } from '../core/consent.ts';
import { writeCliError } from '../cli/cli-error.ts';
import { hostedOptionMuted, hostedOptionNotice, writeHostedOption } from '../core/onboard/hosted-option.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';
import { configDir, gbrainPath, isThinClient, loadConfig, loadConfigFileOnly, type GBrainConfig } from '../core/config.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { absoluteGbrainBin, resolveGbrainBin } from '../core/gbrain-bin.ts';
import { exitCodeForCode } from '../core/error-catalogue.ts';
import { parseStdioMemberFlag } from '../core/stdio-member-flag.ts';
import { isRegistrationSurface, isValidName, PLUGIN_SURFACE, profileFlags, registeredAdvertise, registeredSurface, registrationAdvertise, registrationProfile, sameProfile, shellQuote, STARTER_PROFILE, stdioServeArgv, type RegistrationProfile } from '../core/mcp-registration.ts';
import { harnessDefaultProfile } from './setup-codex-default.ts';
import { HOOK_LAUNCHER_NAME, hookLauncherPath } from '../core/setup/hook-launcher.ts';
import { setupRerunArgv } from '../core/setup/launcher-lanes.ts';
import { readResolverConfig, resolverHarnesses } from '../core/setup/skill-resolver-config.ts';
import { describeCursorPins, readCursorPinsState, removeCursorSkillPins, syncCursorSkillPins, type CursorPinsResult } from '../core/setup/cursor-skill-pins.ts';
import { describeResolverSetup, removeSkillResolverSetup, syncSkillResolverSetup, type ResolverSetupResult } from '../core/setup/skill-resolver-setup.ts';
import type { ResolverHarness } from '../core/setup/skill-resolver-hook.ts';
import { isValidSourceId } from '../core/source-id.ts';
import { ACCESS_ID_RE } from '../core/access/principals.ts';
import { peekLock } from '../core/pglite-lock.ts';
import { claudePluginProvidesName, codexPluginProvidesName } from '../core/bootstrap/plugin-lanes.ts';
import { claudeUserSettingsPath, type ClaudeHookEvent } from '../core/bootstrap/host-specs.ts';
import { harnessReceiptProblem, readHarnessReceiptState } from '../core/bootstrap/format.ts';
import { smokeStdioRegistration } from './doctor/checks/harness-wiring.ts';
import { finishFreshSetupMigrations } from './setup-migrations.ts';
import { memoryLine, type MemoryCheck } from './init-first-value.ts';
import { parseTeamRoster, teamBlocked, teamPreflight, teamRules } from './access-team.ts';
import { hostBrainChosen, runTeamServerSetup } from './setup-team-server.ts';
import { ensureSoloSetupAudience, isMultiUserSetup, loginOwnerId, nameSoloOwner, otherBrains, readServesStatus, soloOwner, blankBrain, saveTieAnswer, tieDeclinedHere, soloOwnerAsk, sharedStdioHarness, servesAfterLayout, servesApply, servesLines, servesOk, servesPreflight, type EntryBinding, type ServesOutcome, type ServesPlan } from './setup-serves.ts';
import type { ServesStatus } from './access-serves.ts';
import type { McpSurface } from '../mcp/surface.ts';
import {
  SETUP_CAPABILITIES,
  SETUP_CAPABILITY_TABLE_VERSION,
  SETUP_HARNESSES,
  capabilityRows,
  isSetupHarness,
} from '../core/setup/capabilities.ts';
import {
  SetupAbortInjected,
  applyClaudeSetup,
  claudeSetupPaths,
  desiredMcpEntry,
  inspectClaudeSetup,
  readSetupReceipt,
  removeClaudeSetup,
  type ClaudeSetupPlan,
  type ClaudeSetupReceipt,
  type SetupConsent,
  type SetupStep,
  type WiringScope,
} from '../core/setup/claude-code.ts';
import {
  applyCodexSetup,
  CODEX_STARTUP_GRACE_KEY,
  codexSetupPaths,
  desiredCodexMcpEntry,
  inspectCodexSetup,
  readCodexSetupReceipt,
  removeCodexSetup,
  type CodexSetupPlan,
  type CodexSetupReceipt,
  type CodexSetupStep,
} from '../core/setup/codex.ts';
import type { CodexSetupEvent } from '../core/bootstrap/codex-hooks.ts';
import {
  describeSkillsBlockOutcome,
  skillsOutcomeShown,
  InvalidSkillLoadingEnv,
  isSkillLoading,
  indexLauncher,
  readSkillLoadingLedger,
  refreshSkillsIndexes,
  removeSkillsBlock,
  installerSkillsBlock,
  SKILL_LOADING_ENV,
  skillsOutcomeFailed,
  type SkillLoading,
  type SkillsBlockOutcome,
} from '../core/setup/skills-block.ts';
import {
  BRAIN_FIRST_HARNESSES,
  brainFirstTarget,
  describeBrainFirstOutcome,
  isBrainFirstHarness,
  openclawConfigPath,
  parseJson5ish,
  priorBrainFirst,
  readBrainFirstLedger,
  removeBrainFirst,
  renderBrainFirstSnippet,
  resolveBrainFirstDecision,
  syncBrainFirst,
  type BrainFirstAccess,
  type BrainFirstHarness,
  type BrainFirstOutcome,
} from '../core/setup/brain-first.ts';
import { ownerCardLine, ownerCardStep, removeOwnerCard } from './setup-owner-card.ts';
import { describeVoiceHintOutcome, isVoiceHintCapableHarness, priorVoiceHint, unlinkEmptyOwnedFile, validateVoiceHintFlags, voiceHintPrecheck, voiceHintSetupStep, voiceHintUnsupportedRefusal } from './setup-voice-hint.ts';
import { HARNESS_ADAPTERS } from '../core/harness/registry.ts';
import { HISTORY_VALUE_FLAGS, historyFor, parseHistoryFlags, recordHistoryReceipt, withHistoryDecision, type HistoryFlags, type HistoryOutcome } from './setup-history.ts';
import { parseSuggestionFlag, suggestionFor, type SuggestionMarker } from './setup-suggestion.ts';
import { applyBrainLayout, askBrainShape, brainShapeDecision, chosenBrainEnv, describeLayout, layoutNotices, parseLayoutFlags, pinSetupBrain, withBrainShape, type BrainShape, type LayoutOutcome } from './setup-brain-layout.ts';
import { isInteractive } from '../core/interaction.ts';
import { SETUP_HELP } from './setup-help.ts';

type SetupHarnessId = 'claude-code' | 'codex';

/** Why Codex registers full by default (decision I1), named wherever setup moves or keeps a Codex entry. */
const HARNESS_LABEL: Record<SetupHarnessId, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };

interface SetupFlags {
  harness?: string;
  dryRun: boolean;
  json: boolean;
  remove: boolean;
  noHooks: boolean;
  capture?: boolean;
  providers?: boolean;
  scope?: WiringScope;
  surface?: McpSurface;
  /** --advertise with --surface: the listing the pinned registration writes (claude-code, codex). */
  advertise?: McpSurface;
  name: string;
  source?: string;
  gbrainBin?: string;
  instructions?: boolean;
  /** GST-3216 A1: --owner-card / --no-owner-card, the owner card beside the brain-first block. */
  ownerCard?: boolean;
  voiceHint?: boolean;
  instructionsOnly: boolean;
  skillsIndexOnly: boolean;
  /** GST-4377: gbrain setup openclaw --status [--json], read-only (setup-openclaw-status.ts). */
  openclawStatus?: boolean;
  wakeshift: boolean;
  workspace?: string;
  skillLoading?: SkillLoading;
  /** --skill-loading resolve turns the skill-resolver lane on (skill-resolver-setup.ts); off or spring turns it off; unset leaves it as it is. OpenClaw also takes shadow. */
  skillResolver?: 'on' | 'shadow' | 'off';
  /** OpenClaw: the agents --skill-loading applies to (--agent <id>, repeatable, or --all-agents); unset means the agents already on, else main. */
  agents?: string[] | 'all';
  /** OpenClaw rollout knobs written to the plugin's state (hot, no reload): --live-fraction, --pins-route, --owner-sender, --suggest-in, --operator-rule, --conversation-operator-rule, --require-owner-sender, --owner-skill, --no-owner-skill. */
  openclawTuning?: OpenclawSkillTuning;
  /** GST-363: whom the brain serves; several labels each person (setup-serves.ts). */
  serves?: 'one' | 'several';
  members?: string;
  membersFile?: string;
  /** GST-2670: --labelled-only, passed to access serves several. */
  labelledOnly?: boolean;
  /** GBRA-585 C: --open-history, the members read the pages a one-person brain already holds. */
  openHistory?: boolean;
  /** GBRA-585 D: --owner, the brain owner --serves several names when none is set (default: the login name). */
  owner?: string;
  /** GST-363: written into this harness's MCP entry as serve --stdio-member; never into config. */
  stdioMember?: string;
  noStdioMember: boolean;
  /** --as-owner: the user said yes, this harness's agent may read what the brain keeps for its owner. */
  asOwner?: boolean;
  /** GST-2731: the brain's shape (setup-brain-layout.ts); unset leaves it as it is. */
  brain?: BrainShape;
  /** GST-2731: the notes folder imported read only with --shape personal; null for --notes none. */
  notes?: string | null;
  /** GST-2731: the company docs folder imported read only with --shape company; null for --docs none. */
  docs?: string | null;
  /** GST-2731: the call-transcript folder imported read only into the company source; null for --transcripts none. */
  transcripts?: string | null;
  /** GST-2731: --team, the company part lives on a shared brain; setup prints the route and creates nothing for it. */
  team?: boolean;
  /** H2, --shape household: --household-members, and --status [--receipt] or --resume <id> (household-template.ts). */
  householdRun?: { members?: string; status: boolean; resume?: string; receipt?: string };
  /** O1 v1, --template team: a brand-new brain for a team (access-team.ts): --members and --groups. */
  teamRun?: { members: string; groups?: string; ownerKey?: boolean };
  /** Onboarding PR 1: --history, --history-dir, --history-decision and --no-extract (setup-history.ts). */
  historyImport: HistoryFlags;
  /** Onboarding PR 2: --no-suggestion turns the first-session suggestion off for this install (setup-suggestion.ts). */
  noSuggestion: boolean;
}

export const VALUE_FLAGS = new Set(['--shape', '--notes', '--docs', '--transcripts', '--surface', '--advertise', '--scope', '--name', '--source', '--gbrain-bin', '--workspace', '--skill-loading', '--agent', '--live-fraction', '--pins-route', '--owner-sender', '--owner-skill', '--no-owner-skill', '--suggest-in', '--operator-rule', '--conversation-operator-rule', '--send-guard', '--send-guard-allow', '--serves', '--members', '--members-file', '--stdio-member', '--owner', '--household-members', '--receipt', '--resume', '--template', '--groups', ...HISTORY_VALUE_FLAGS]);

/** O1 v1: what --template team refuses: guests, call imports, history, conversions and shapes are not part of the first version. */
export const TEAM_REFUSED_FLAGS = ['--guests', '--transcripts', '--shape', '--serves', '--members-file', '--labelled-only', '--open-history', '--household-members', '--status', '--resume', '--receipt',
  '--stdio-member', '--no-stdio-member', '--notes', '--docs', '--team', '--solo', '--remove', '--instructions-only', '--no-extract', ...HISTORY_VALUE_FLAGS];

function parseFlags(args: string[]): SetupFlags | string {
  const value = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args[i + 1] ?? '';
  };
  const positionals = args.filter((a, i) => !a.startsWith('-') && !VALUE_FLAGS.has(args[i - 1] ?? ''));
  const surface = value('--surface');
  if (surface !== undefined && !isRegistrationSurface(surface)) return `unknown --surface '${surface}'; pass verbs, core, starter or full`;
  const advertise = value('--advertise');
  if (advertise !== undefined) {
    if (!isRegistrationSurface(advertise)) return `unknown --advertise '${advertise}'; pass verbs, core, starter or full`;
    if (surface === undefined) return '--advertise narrows the listing of the surface --surface pins; pass both (for example --surface starter --advertise verbs)';
    if (!['claude-code', 'codex'].includes(positionals[0] ?? '')) return '--advertise applies to the MCP entry setup writes for claude-code or codex';
    if (['verbs', 'core', 'starter', 'full'].indexOf(advertise) > ['verbs', 'core', 'starter', 'full'].indexOf(surface)) return `--advertise ${advertise} lists more than --surface ${surface} serves; pass a listing no wider than the surface`;
    if ((surface === 'verbs' || surface === 'core') && advertise !== surface) return `--surface ${surface} omits request_tools and cannot narrow with --advertise ${advertise}`;
  }
  const scope = value('--scope'); if (scope !== undefined && scope !== 'user' && scope !== 'project') return `unknown --scope '${scope}'; pass user or project`;
  const name = value('--name') ?? 'gbrain';
  if (!isValidName(name)) return `invalid --name '${name}'; use lowercase letters, digits, '-' or '_'`;
  const source = value('--source');
  if (source !== undefined && !isValidSourceId(source)) return `invalid --source '${source}'`;
  if (args.includes('--capture') && args.includes('--no-capture')) return 'pass --capture or --no-capture, not both';
  if (args.includes('--providers') && args.includes('--no-providers')) return 'pass --providers or --no-providers, not both';
  if (args.includes('--instructions') && args.includes('--no-instructions')) return 'pass --instructions or --no-instructions, not both';
  if (args.includes('--owner-card') && args.includes('--no-owner-card')) return 'pass --owner-card or --no-owner-card, not both';
  const vhErr = validateVoiceHintFlags(args, positionals[0]); if (vhErr) return vhErr;
  const template = value('--template');
  if (template !== undefined && template !== 'team') return `unknown --template '${template}'; pass team (a brand-new brain for a team)`;
  const team = template === 'team';
  if (team) {
    for (const f of TEAM_REFUSED_FLAGS) if (args.some(a => a.split('=')[0] === f)) return `${f} is not part of --template team, which sets up a brand-new brain for a team (--members, --groups, --owner, --source); nothing was written`;
    if (!['claude-code', 'codex'].includes(positionals[0] ?? '')) return '--template team sets up the brain behind gbrain setup claude-code or codex; nothing was written';
    if (!value('--members')?.trim()) return '--template team needs --members <id,...>, the people on the team besides the owner; nothing was written';
    try { teamRules(parseTeamRoster(value('--members'), value('--groups'), value('--owner') ?? loginOwnerId() ?? 'owner')); } catch (e) { return `${(e as Error).message} Nothing was written.`; }
  }
  if (args.includes('--groups') && !team) return '--groups names the groups of --template team';
  const serves = value('--serves');
  if (serves !== undefined && serves !== 'one' && serves !== 'several') return `unknown --serves '${serves}'; pass one or several`;
  const named = !team && (args.includes('--members') || args.includes('--members-file'));
  if (named && serves === 'one') return '--members and --members-file name the people of a brain that serves several; drop --serves one, or drop --members for a brain for one person';
  // HARN-1 (harness-evals#616): naming the people turns per-member access rules on, with no --serves several needed.
  const several = named || serves === 'several';
  if (args.includes('--labelled-only') && !several) return '--labelled-only applies to the people of --serves several';
  if (args.includes('--open-history') && !several) return '--open-history applies to the people of --serves several';
  if (args.includes('--open-history') && args.includes('--labelled-only')) return 'pass --labelled-only (keep the history private) or --open-history (members read it), not both';
  const owner = value('--owner');
  const household = value('--shape') === 'household';
  if (owner !== undefined && !several && !household && !team) return '--owner names the brain owner of --serves several, --shape household or --template team';
  if (household && several) return '--shape household sets up the people of the household itself; drop --serves several and --members';
  for (const f of ['--household-members', '--status', '--resume', '--receipt']) if (args.includes(f) && !household && !(f === '--status' && positionals[0] === 'openclaw')) return `${f} applies to --shape household (and --status to openclaw, for the send guard)`;
  if (args.includes('--status') && args.includes('--resume')) return 'pass --status or --resume, not both';
  if (args.includes('--receipt') && !args.includes('--status')) return '--receipt names the receipt --status reads; --resume takes the receipt id itself';
  if (owner !== undefined && !ACCESS_ID_RE.test(owner)) return `invalid --owner '${owner}'; a member id is lower-case letters, digits, '.', '_' and '-' (1-64 characters, starting with a letter or digit)`;
  if (named && (!['claude-code', 'codex'].includes(positionals[0] ?? '') || ['--instructions-only', '--remove', '--skills-index-only', '--wakeshift'].some((f) => args.includes(f)))) {
    return `--members sets up per-member access only in gbrain setup claude-code or codex (not --instructions-only, --remove, --skills-index-only or --wakeshift); nothing was written. Run this setup again without --members. To label the people, preview gbrain access serves several --members <ids> with --source set to the source this harness reads, choose --labelled-only (members read only pages labelled for them) or not (they also read the pages no rule restricts), then run it again with --yes`;
  }
  let stdioMember: string | undefined;
  try { stdioMember = parseStdioMemberFlag(args); } catch (e) { return `${(e as Error).message}; nothing was written`; }
  const noStdioMember = args.includes('--no-stdio-member');
  if (args.includes('--as-owner') && (noStdioMember || stdioMember !== undefined || !['claude-code', 'codex'].includes(positionals[0] ?? '') || args.includes('--instructions-only') || args.includes('--remove'))) return '--as-owner ties the MCP entry setup writes for claude-code or codex to the brain owner (not with --stdio-member, --no-stdio-member, --instructions-only or --remove); nothing was written';
  if (stdioMember !== undefined && noStdioMember) return 'pass --stdio-member or --no-stdio-member, not both';
  const memberFlag = stdioMember !== undefined ? '--stdio-member' : noStdioMember ? '--no-stdio-member' : null;
  if (memberFlag && (!['claude-code', 'codex'].includes(positionals[0] ?? '') || args.includes('--instructions-only') || args.includes('--remove'))) return `${memberFlag} changes the stdio MCP entry setup writes for claude-code or codex (not --instructions-only or --remove); nothing was written`;
  const shared = stdioMember === undefined ? null : sharedStdioHarness();
  if (shared) return `--stdio-member refused: ${shared} is installed on this host, and its sessions serve several people, so a stdio entry bound to one member is not something setup writes here; give each person their own key over HTTP instead (gbrain serve --http with gbrain auth create <name> --member <id> per person); nothing was written`;
  const layout = parseLayoutFlags(value, (f) => args.includes(f), positionals[0]);
  if (typeof layout === 'string') return layout;
  const historyImport = parseHistoryFlags(args, value, positionals[0], stdioMember);
  if (typeof historyImport === 'string') return historyImport;
  const noSuggestion = parseSuggestionFlag(args, positionals[0]);
  if (typeof noSuggestion === 'string') return noSuggestion;
  if (layout.brain && (!['claude-code', 'codex'].includes(positionals[0] ?? '') || args.includes('--instructions-only') || args.includes('--remove'))) return '--shape shapes the brain behind gbrain setup claude-code or codex (not --instructions-only or --remove); nothing was written';
  const workspace = value('--workspace');
  if (workspace !== undefined && !workspace.startsWith('/') && !workspace.startsWith('~')) return '--workspace needs an absolute path';
  const flagLoading = value('--skill-loading');
  if (flagLoading !== undefined && flagLoading !== 'resolve' && flagLoading !== 'shadow' && !isSkillLoading(flagLoading)) return `unknown --skill-loading '${flagLoading}'; pass off, spring, resolve or (openclaw) shadow`;
  const envLoading = process.env[SKILL_LOADING_ENV]?.trim();
  if (flagLoading === undefined && envLoading && envLoading !== 'resolve' && !isSkillLoading(envLoading)) return new InvalidSkillLoadingEnv(envLoading).message;
  const openclaw = positionals[0] === 'openclaw';
  const resolverHarness = positionals[0] === 'claude-code' || positionals[0] === 'codex' || positionals[0] === 'hermes' || positionals[0] === 'pi' || positionals[0] === 'cursor' || openclaw;
  if (flagLoading === 'resolve' && !resolverHarness) return '--skill-loading resolve wires Claude Code, Codex, Hermes, OpenClaw and Pi, and pinned skills for Cursor (claude-code, codex, cursor, hermes, openclaw, pi); other harnesses call gbrain skills resolve from their own adapter (docs/guides/skill-resolver.md)';
  if (flagLoading === 'shadow' && !openclaw) return '--skill-loading shadow is for openclaw only (it resolves and logs each turn without showing the model anything)';
  const agentFlags = args.flatMap((a, i) => (a === '--agent' ? [args[i + 1] ?? ''] : []));
  if (agentFlags.some((a) => !/^[\w.@:-]{1,128}$/.test(a))) return '--agent needs an OpenClaw agent id';
  if ((agentFlags.length || args.includes('--all-agents')) && !openclaw) return '--agent and --all-agents are for openclaw only';
  if (agentFlags.length && args.includes('--all-agents')) return 'pass --agent or --all-agents, not both';
  const liveFraction = value('--live-fraction');
  const pinsRoute = value('--pins-route');
  const owners = args.flatMap((a, i) => (a === '--owner-sender' ? [args[i + 1] ?? ''] : []));
  const ownerSkillsAdd = args.flatMap((a, i) => (a === '--owner-skill' ? [args[i + 1] ?? ''] : []));
  const ownerSkillsRemove = args.flatMap((a, i) => (a === '--no-owner-skill' ? [args[i + 1] ?? ''] : []));
  const suggestIn = value('--suggest-in');
  const rule = value('--operator-rule');
  const talkRule = value('--conversation-operator-rule');
  for (const f of ['--operator-rule', '--conversation-operator-rule']) {
    const next = args[args.indexOf(f) + 1];
    if (args.includes(f) && (next === undefined || next.startsWith('--'))) return `${f} needs a value: one line in quotes, or '' to clear it`;
  }
  const requireOwner = args.includes('--require-owner-sender') ? true : args.includes('--no-require-owner-sender') ? false : undefined;
  const guard = parseSendGuardFlags(args); if (typeof guard === 'string') return guard;
  if (args.includes('--require-owner-sender') && args.includes('--no-require-owner-sender')) return 'pass --require-owner-sender or --no-require-owner-sender, not both';
  if ((liveFraction !== undefined || pinsRoute !== undefined || owners.length || ownerSkillsAdd.length || ownerSkillsRemove.length || suggestIn !== undefined || rule !== undefined || talkRule !== undefined || requireOwner !== undefined || Object.keys(guard).length) && !openclaw) return '--live-fraction, --pins-route, --owner-sender, --owner-skill, --no-owner-skill, --suggest-in, --operator-rule, --conversation-operator-rule, --require-owner-sender, --send-guard and --send-guard-allow are for openclaw only';
  for (const [flag, v] of [['--operator-rule', rule], ['--conversation-operator-rule', talkRule]] as const) {
    const problem = v ? operatorRuleProblem(v) : null;
    if (problem) return `${flag} ${problem} (an empty value clears it)`;
  }
  const suggestClasses = suggestIn === undefined ? undefined : [...new Set(suggestIn.split(',').map((s) => s.trim()))];
  if (suggestClasses && (!suggestClasses.length || suggestClasses.some((c) => !['owner', 'conversation', 'cron', 'relay'].includes(c)))) return '--suggest-in takes owner, conversation, cron and/or relay (default owner,conversation; cron enables isolated agentTurn crons and relay enables relay turns as read-only non-owner suggestions; heartbeat, webhook and internal turns never get suggestions)';
  if (liveFraction !== undefined && !(/^(0(\.\d+)?|1(\.0+)?)$/.test(liveFraction))) return '--live-fraction must be a number from 0 to 1 (the share of sessions that see suggestions; the rest are logged as control)';
  if (pinsRoute !== undefined && pinsRoute !== 'system' && pinsRoute !== 'first_turn') return '--pins-route must be system (appendSystemContext, every turn) or first_turn (appendContext on a session\'s first turn and after compaction)';
  if (owners.some((o) => !/^[\x21-\x7e]{1,128}$/.test(o))) return '--owner-sender needs a sender id';
  if ([...ownerSkillsAdd, ...ownerSkillsRemove].some((n) => !/^[\x21-\x7e]{1,128}$/.test(n) || /[<>]/.test(n))) return '--owner-skill and --no-owner-skill need a skill name (1-128 visible characters, no spaces, < or >)';
  const bothWays = ownerSkillsAdd.filter((n) => ownerSkillsRemove.includes(n));
  if (bothWays.length) return `pass --owner-skill or --no-owner-skill for ${bothWays.join(', ')}, not both`;
  const tuningGiven = liveFraction !== undefined || pinsRoute !== undefined || owners.length > 0 || ownerSkillsAdd.length > 0 || ownerSkillsRemove.length > 0 || suggestIn !== undefined || rule !== undefined || talkRule !== undefined || requireOwner !== undefined || Object.keys(guard).length > 0;
  const openclawTuning = { ...(liveFraction !== undefined ? { live_fraction: Number(liveFraction) } : {}), ...(pinsRoute ? { pins_route: pinsRoute as 'system' | 'first_turn' } : {}), ...(owners.length ? { owner_sender_ids: owners } : {}), ...(suggestClasses ? { suggest_classes: suggestClasses as OpenclawSuggestClass[] } : {}),
    ...(rule !== undefined ? { operator_rule: rule } : {}), ...(talkRule !== undefined ? { conversation_operator_rule: talkRule } : {}), ...(requireOwner !== undefined ? { require_owner_sender: requireOwner } : {}),
    ...(ownerSkillsAdd.length ? { owner_skills_add: [...new Set(ownerSkillsAdd)] } : {}), ...(ownerSkillsRemove.length ? { owner_skills_remove: [...new Set(ownerSkillsRemove)] } : {}), ...guard };
  const chosenLoading = flagLoading ?? (envLoading || undefined);
  const tuningFlags = '--live-fraction, --pins-route, --owner-sender, --owner-skill, --no-owner-skill, --suggest-in, --operator-rule, --conversation-operator-rule, --require-owner-sender, --send-guard and --send-guard-allow';
  const dropGuard = (flagLoading === 'off' || flagLoading === 'spring') && !args.includes('--remove') && guard.send_guard === 'off' && !guard.send_guard_allow && Object.keys(openclawTuning).length === 1;
  if (openclaw && args.includes('--status') && (tuningGiven || flagLoading !== undefined || args.includes('--skills-index-only') || args.includes('--remove'))) return '--status only reads the send guard state, so it takes no --skill-loading, --skills-index-only, --remove or setting flags; nothing was written';
  if (tuningGiven && !dropGuard && (chosenLoading === 'off' || chosenLoading === 'spring' || args.includes('--remove'))) return `${tuningFlags} cannot be set while turning the OpenClaw skill resolver off (only --send-guard off, which drops the guard with it); nothing was written`;
  const openclawStateAgents = openclaw && (tuningGiven || guard.send_guard_allow?.length) ? readOpenclawSkillState(configDir())?.agents ?? {} : {};
  if (tuningGiven && !dropGuard && chosenLoading !== 'resolve' && chosenLoading !== 'shadow') {
    const off = agentFlags.filter((id) => (openclawStateAgents[id]?.mode ?? 'off') === 'off');
    if (args.includes('--all-agents')) return `${tuningFlags} with --all-agents can switch the resolver on for agents that have it off: pass --skill-loading resolve (or shadow) to choose that, or name the agents with --agent; nothing was written`;
    if (off.length) return `the OpenClaw skill resolver is not on for agent ${off.join(', ')}, so ${tuningFlags} would switch it on there: pass --skill-loading resolve (or shadow) to choose that; nothing was written`;
    if (!Object.values(openclawStateAgents).some((a) => a.mode !== 'off')) return `the OpenClaw skill resolver is not on for any agent here, so ${tuningFlags} would not be kept: pass them with --skill-loading resolve (or shadow); nothing was written`;
  }
  if (openclaw) { const allowErr = validateSendGuardAllow(guard, { agents: agentFlags.length ? agentFlags : args.includes('--all-agents') ? 'all' : null, stateAgents: openclawStateAgents, defaultToMain: chosenLoading === 'resolve' || chosenLoading === 'shadow' }); if (allowErr) return allowErr; }
  const cursor = positionals[0] === 'cursor';
  const skillResolver = !resolverHarness || chosenLoading === undefined || (cursor && chosenLoading === 'spring') ? undefined : chosenLoading === 'resolve' ? 'on' as const : chosenLoading === 'shadow' ? 'shadow' as const : 'off' as const;
  // resolve replaces the spring index (on Cursor the pins sit beside it, so neither run removes the other): the skills block is decided as off, explicitly, so GBRAIN_SKILL_LOADING=resolve is never read as a block mode.
  const skillLoading = skillResolver === 'on' || skillResolver === 'shadow' ? (cursor ? undefined : 'off') : flagLoading;
  return {
    harness: positionals[0],
    dryRun: args.includes('--dry-run') || ((household || team) && !args.includes('--yes')),
    json: args.includes('--json'),
    remove: args.includes('--remove'),
    noHooks: args.includes('--no-hooks'),
    capture: args.includes('--capture') ? true : args.includes('--no-capture') ? false : undefined,
    providers: args.includes('--providers') ? true : args.includes('--no-providers') ? false : undefined,
    scope: scope as WiringScope | undefined,
    surface: surface as McpSurface | undefined,
    ...(advertise !== undefined ? { advertise: advertise as McpSurface } : {}),
    name,
    source,
    gbrainBin: value('--gbrain-bin'),
    instructions: args.includes('--instructions') ? true : args.includes('--no-instructions') ? false : undefined,
    ...(args.includes('--owner-card') ? { ownerCard: true } : args.includes('--no-owner-card') ? { ownerCard: false } : {}),
    ...(args.includes('--voice-hint') ? { voiceHint: true } : args.includes('--no-voice-hint') ? { voiceHint: false } : {}),
    instructionsOnly: args.includes('--instructions-only'),
    skillsIndexOnly: args.includes('--skills-index-only'),
    ...(openclaw && args.includes('--status') ? { openclawStatus: true } : {}),
    wakeshift: args.includes('--wakeshift'),
    workspace,
    skillLoading: skillLoading as SkillLoading | undefined,
    ...(skillResolver ? { skillResolver } : {}),
    ...(agentFlags.length ? { agents: agentFlags } : args.includes('--all-agents') ? { agents: 'all' as const } : {}),
    ...(Object.keys(openclawTuning).length ? { openclawTuning } : {}),
    ...(several ? { serves: 'several' as const } : serves ? { serves: serves as 'one' | 'several' } : {}),
    ...(value('--members') !== undefined && !team ? { members: value('--members') } : {}),
    ...(value('--members-file') !== undefined ? { membersFile: value('--members-file') } : {}),
    ...(args.includes('--labelled-only') ? { labelledOnly: true } : {}),
    ...(args.includes('--open-history') ? { openHistory: true } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(stdioMember !== undefined ? { stdioMember } : {}),
    noStdioMember,
    ...(args.includes('--as-owner') ? { asOwner: true } : {}),
    ...layout,
    ...(household ? { householdRun: { members: value('--household-members'), status: args.includes('--status'), resume: value('--resume'), receipt: value('--receipt') } } : {}),
    ...(team ? { teamRun: { members: value('--members')!, ...(value('--groups') !== undefined ? { groups: value('--groups') } : {}) } } : {}),
    historyImport,
    noSuggestion,
  };
}

interface Out { json: boolean; lines: string[]; notes: string[] }

function say(out: Out, line: string): void {
  if (out.json) process.stderr.write(`${line}\n`);
  else console.log(line);
}

async function refuse(e: OperationError, out: Out): Promise<number> {
  const r = renderCliError(e, { json: out.json, command: 'setup', tty: process.stderr.isTTY === true });
  if (r.stdout) await writeJsonDocument(r.stdout, (t) => process.stdout.write(t));
  if (r.stderr) process.stderr.write(r.stderr);
  return r.exitCode;
}

const verifyDryRun = (harness: string, name: string): Action['verify'] => ({ argv: ['gbrain', 'setup', harness, '--dry-run', '--json', ...(name === 'gbrain' ? [] : ['--name', name])] });

function ownerConflict(reason: string, message: string, fix: Pick<Action, 'actor' | 'why'> & Partial<Action>): OperationError {
  return opError('setup_owner_conflict', message, fix.user_message ?? fix.why, {
    reason, docs: 'docs/guides/repair.md#setup-owner-conflict',
    fix: { consent: [], requires_exclusive: false, ...fix },
  });
}

interface Target {
  /** id: GST-4069, the brain the registration pins (GBRAIN_BRAIN_ID); absent, the session's directory picks it. */
  brain: { kind: 'local-pglite' | 'local-postgres' | 'new-local-pglite'; path?: string; config_dir: string; id?: string };
  source: { id: string | null; pinned: boolean; from: 'flag' | 'env' | 'receipt' | 'brain-default' };
  transport: 'local-stdio';
  launcher: string;
  surface: McpSurface;
  /** Codex (I1): whether the surface was chosen (explicit) or follows the Codex default (default); absent on a receipt from before setup recorded it. */
  surface_origin?: 'explicit' | 'default';
  advertise?: McpSurface;
  /** GST-363: the serve --stdio-member this entry carries. */
  stdio_member?: string;
  registration_owner: 'none' | 'setup' | 'plugin';
  live_owner: { pid: number; transport: 'stdio' | 'http'; ours: boolean; started_at?: string } | null;
  scope: WiringScope;
  name: string;
  config_path: string;
  settings_path?: string;
  hooks_path?: string;
  receipt_path: string;
}

function resolveConsent(flags: SetupFlags, prior: { consent: SetupConsent } | null, cfg: GBrainConfig | null, scope: WiringScope, notes: string[]): SetupConsent {
  const hooksOff = flags.noHooks || process.env.GBRAIN_HOOKS === '0';
  if (!flags.noHooks && process.env.GBRAIN_HOOKS === '0') notes.push('GBRAIN_HOOKS=0 is set: treated as an opt-out, so no hooks are installed.');
  const wiring: SetupConsent['wiring_scope'] = {
    value: { scope, hooks: hooksOff ? 'none' : 'read-context' },
    source: flags.noHooks || flags.scope ? 'flag' : process.env.GBRAIN_HOOKS === '0' ? 'opt_out' : prior ? 'prior' : 'default',
  };
  const writebackOff = String((cfg as { memory?: { auto_writeback?: unknown } } | null)?.memory?.auto_writeback ?? '').toLowerCase() === 'off';
  let capture: SetupConsent['capture'];
  if (writebackOff && flags.capture !== false) {
    capture = { value: 'declined', source: 'opt_out', note: 'memory.auto_writeback is off on this brain; that opt-out wins' };
    if (flags.capture) notes.push('--capture ignored: memory.auto_writeback is off on this brain (an existing opt-out wins). Change it with `gbrain config set memory.auto_writeback salient`, then run setup with --capture.');
  } else if (flags.capture !== undefined) {
    capture = { value: flags.capture ? 'accepted' : 'declined', source: 'flag' };
  } else if (prior) {
    capture = { value: prior.consent.capture.value, source: 'prior' };
  } else {
    capture = { value: 'declined', source: 'default' };
  }
  const providers: SetupConsent['providers'] = flags.providers !== undefined ? { value: flags.providers ? 'accepted' : 'declined', source: 'flag' }
    : prior ? { value: prior.consent.providers.value, source: 'prior' } : { value: 'declined', source: 'default' };
  return { wiring_scope: wiring, capture, providers };
}

function hookEvents<E extends string>(consent: SetupConsent, harness: SetupHarnessId): E[] {
  if (consent.wiring_scope.value.hooks === 'none') return [];
  const row = capabilityRows(harness)[0]!;
  return [...row.read_events, ...(consent.capture.value === 'accepted' ? row.capture_events : [])] as E[];
}

function describeTarget(t: Target, out: Out, harness: SetupHarnessId = 'claude-code'): void {
  const brain = t.brain.kind === 'new-local-pglite' ? `new keyless PGLite brain at ${t.brain.path} (gbrain init --pglite --no-embedding)`
    : t.brain.kind === 'local-pglite' ? `existing PGLite brain at ${t.brain.path}` : 'existing Postgres brain (from this install\'s config)';
  say(out, `Target (${HARNESS_LABEL[harness]}, ${t.scope} scope):`);
  say(out, `  brain      ${brain}${t.brain.id ? `; pinned to brain '${t.brain.id}' (GBRAIN_BRAIN_ID)` : ''}`);
  say(out, `  source     ${t.source.id ? `'${t.source.id}' (pinned, from ${t.source.from === 'flag' ? '--source' : t.source.from === 'receipt' ? 'the setup receipt' : 'GBRAIN_SOURCE'})` : 'the brain\'s default source (unpinned)'}`);
  say(out, `  transport  stdio MCP: ${[hookLauncherPath(t.brain.config_dir), ...stdioServeArgv(t.launcher, t.surface, t.advertise ?? null, t.stdio_member)].join(' ')}${t.advertise ? ` (lists the ${t.advertise === 'verbs' ? 'memory verbs and request_tools' : `${t.advertise} tools`}; every ${t.surface} tool stays callable)` : ''}`);
  say(out, `  owner      ${t.registration_owner === 'setup' ? `this setup (${t.receipt_path})` : t.registration_owner === 'plugin' ? `the gbrain ${HARNESS_LABEL[harness]} plugin (MCP); setup adds hooks only` : `none yet; setup will own '${t.name}'`}`);
  if (t.live_owner) say(out, `  live       gbrain ${t.live_owner.transport === 'http' ? 'serve --http' : 'stdio serve'} PID ${t.live_owner.pid}${t.live_owner.ours ? ' (started by this registration)' : ''}`);
  say(out, `  files      ${t.config_path} (MCP${t.hooks_path ? ' + hook trust' : ''}), ${t.hooks_path ?? t.settings_path} (hooks)`);
}

function describeConsent(c: SetupConsent, events: string[], out: Out, harness: SetupHarnessId = 'claude-code'): void {
  const src = (s: string) => `[${s}]`;
  const captureEvents = capabilityRows(harness)[0]!.capture_events;
  say(out, 'Decisions:');
  say(out, `  wiring     ${c.wiring_scope.value.scope} scope; ${events.length ? `hooks ${events.join(', ')}` : 'no hooks'} ${src(c.wiring_scope.source)}`);
  say(out, `  capture    ${c.capture.value}${c.capture.value === 'declined' ? ` (no ${captureEvents.join('/')} hooks, no transcript capture; accept with --capture)` : ` (${captureEvents.join(' and ')} hook${captureEvents.length > 1 ? 's' : ''})`} ${src(c.capture.source)}`);
  say(out, `  providers  ${c.providers.value}${c.providers.value === 'declined' ? ' (keyless: setup configures no paid provider; accept with --providers)' : ''} ${src(c.providers.source)}`);
}

/** The value flags setup reads in --flag=value form too (EQUALS_READERS setup); the CLI entry refuses the = form of every other one. */
const EQUALS_FLAGS = ['--members-file', '--members'] as const;

export async function runSetup(argv: string[], deps: { openclaw?: { bin?: string | null; run?: OpenclawRun } } = {}): Promise<number> {
  if (argv[0] === 'verify') return (await import('./setup-verify.ts')).runSetupVerify(argv.slice(1));
  const args = argv.flatMap((a) => { const flag = EQUALS_FLAGS.find((f) => a.startsWith(`${f}=`)); return flag ? [flag, a.slice(flag.length + 1)] : [a]; });
  if (args.includes('--help') || args.includes('-h') || args.length === 0) { console.log(SETUP_HELP); return 0; }
  const parsed = parseFlags(args);
  const out: Out = { json: args.includes('--json'), lines: [], notes: [] };
  if (typeof parsed === 'string') {
    process.stderr.write(`gbrain setup: ${parsed}\n`);
    return 2;
  }
  const flags = parsed;
  if (flags.voiceHint === true && !isVoiceHintCapableHarness(flags.harness)) return refuse(voiceHintUnsupportedRefusal(flags.harness), out);
  const adapter = HARNESS_ADAPTERS.find((a) => a.id === flags.harness);
  const mcpWired = flags.harness === 'claude-code' || flags.harness === 'codex';
  if (flags.harness === 'pi') return runPiSetup(flags, out);
  if (flags.skillsIndexOnly) return runSkillsIndexOnly(flags, out);
  if (flags.openclawStatus) return runOpenclawSendGuardStatus(out.json);
  if (flags.wakeshift) return runWakeshiftOpenclaw(flags, args, out, deps.openclaw ?? {});
  if ((flags.instructionsOnly && (isBrainFirstHarness(flags.harness) || adapter)) || (isBrainFirstHarness(flags.harness) && !mcpWired)) {
    return runInstructionsOnly(flags, out);
  }
  if (!isSetupHarness(flags.harness) || capabilityRows(flags.harness).every((r) => r.setup !== 'supported')) {
    const rows = isSetupHarness(flags.harness) ? capabilityRows(flags.harness) : [];
    const guide = rows[0]?.docs;
    const named = flags.harness ? `'${flags.harness}'` : 'no harness';
    return refuse(opError('setup_harness_unsupported',
      `gbrain setup does not wire ${named} yet. ${guide ? `Follow ${guide} to connect it by hand.` : `Supported: ${SETUP_CAPABILITIES.filter((r) => r.setup === 'supported').map((r) => r.harness).join(', ')}; known: ${SETUP_HARNESSES.join(', ')}.`}`,
      guide ? `Follow ${guide}.` : 'Run `gbrain setup claude-code` or `gbrain setup codex`.',
      { reason: guide ? 'harness_not_wired' : 'unknown_harness', docs: 'docs/guides/repair.md#setup-harness-unsupported',
        fix: { consent: [], actor: 'user', requires_exclusive: false, why: guide ? `The manual steps for this harness are in ${guide}.` : 'Setup wires the harnesses in its capability table.',
          user_message: guide ? `gbrain setup can't wire ${flags.harness} yet; the steps are in ${guide}.` : 'Pick a supported harness: gbrain setup claude-code or gbrain setup codex.',
          ...(guide ? { docs: guide } : {}) } }), out);
  }

  const launcher = absoluteGbrainBin(flags.gbrainBin ?? resolveGbrainBin());
  if (!launcher) {
    process.stderr.write('gbrain setup: cannot resolve an absolute gbrain launcher (GUI hosts inherit no PATH). Install gbrain globally (`bun install -g github:garrytan/gbrain`) or pass --gbrain-bin <absolute path>.\n');
    return 2;
  }

  if (flags.householdRun?.status || flags.householdRun?.resume) return runHouseholdReceipt(flags, launcher, out);

  let cfg: GBrainConfig | null;
  try { cfg = loadConfig(); } catch (e) {
    process.stderr.write(`gbrain setup: this install's config cannot be read (${(e as Error).message}); run \`gbrain doctor\`.\n`);
    return 1;
  }
  const brainHome = configDir();
  const damaged = flags.remove ? null : harnessReceiptProblem(brainHome);
  if (damaged) return refuse(ownerConflict('harness_record_unreadable', damaged, { actor: 'user', why: 'Setup cannot tell what `gbrain bootstrap harness` already connected for this install.', user_message: damaged }), out);
  const teamSource = flags.source ?? (process.env.GBRAIN_SOURCE && isValidSourceId(process.env.GBRAIN_SOURCE) ? process.env.GBRAIN_SOURCE : null);
  if (flags.teamRun && !cfg && teamSource && teamSource !== 'default') {
    return refuse(opError('invalid_params', `A brand-new brain has only the source default, so the team template cannot use source ${teamSource}. Nothing was written.`,
      `Drop --source ${teamSource} (and unset GBRAIN_SOURCE), or create the brain and add that source first (gbrain sources add ${teamSource} ...).`), out);
  }
  if (flags.teamRun && cfg) {
    const refusal = teamPreflight(launcher, { ...flags.teamRun, owner: flags.owner ?? loginOwnerId(), source: teamSource, ownerKey: teamOnOneServer(flags, cfg) }, { ...process.env, ...chosenBrainEnv() });
    if (refusal) return refuse(refusal, out);
  }
  const harnessBinary = detectHarnessBinary(flags.harness as SetupHarnessId);
  if (teamOnOneServer(flags, cfg)) {
    const harness = flags.harness as SetupHarnessId;
    const plugin = harness === 'codex' ? codexPluginProvidesName(codexSetupPaths(flags.name).configPath, flags.name) : flags.name === 'gbrain' ? claudePluginProvidesName(claudeUserSettingsPath(), 'gbrain') : null;
    const withKey: SetupFlags = { ...flags, teamRun: { ...flags.teamRun!, ownerKey: true } };
    const consentNotes: string[] = [];
    const consent = resolveConsent(flags, null, cfg, 'user', consentNotes);
    return runTeamServerSetup({ harness, label: HARNESS_LABEL[harness], name: flags.name, scope: flags.scope ?? 'user', launcher, source: teamSource, fresh: !cfg, dryRun: flags.dryRun, plugin,
      hooks: consent.wiring_scope.value.hooks !== 'none', capture: consent.capture.value === 'accepted', consentNotes, noInstructions: flags.instructions === false, shared: sharedStdioHarness() ?? (harness === 'claude-code' ? claudeCodeChannelPlugins().map((p) => `Claude Code's chat-channel plugin ${p}`)[0] ?? null : null), brainHome }, {
      layout: () => layoutFor(harness, withKey, launcher, null, !cfg, teamSource),
      init: () => runBrainInit([launcher, 'init', '--pglite', '--no-embedding', '--json'], out, harness, harnessBinary, true),
      finish: (doc) => finish(out, { ...doc, harness, launcher, harnessBinary }),
      refuse: (e) => refuse(e, out),
    });
  }
  if (flags.harness === 'codex') {
    if (flags.scope === 'project') {
      process.stderr.write('gbrain setup: codex is wired at user scope only (its hooks.json and config.toml live in CODEX_HOME); drop --scope project.\n');
      return 2;
    }
    return runCodexSetup(flags, launcher, cfg, brainHome, out, harnessBinary);
  }
  const scope: WiringScope = flags.scope ?? 'user';
  const projectDir = scope === 'project' ? realpathSync(process.cwd()) : undefined;
  const paths = claudeSetupPaths({ name: flags.name, scope, projectDir });

  try {
    const receiptRead = readSetupReceipt(paths.receiptPath);
    if (flags.remove) return await runRemove(flags, receiptRead.setup, paths.receiptPath, brainHome, out);

    const hostedUrl = cfg?.remote_mcp?.mcp_url ?? receiptRead.hosted?.mcp_url ?? (receiptRead.hosted ? 'a hosted brain' : undefined);
    if (hostedUrl) return refuse(hostedConnection(hostedUrl, receiptRead.hosted !== null, flags), out);
    const prior = receiptRead.setup;
    if (prior && prior.gbrain_home !== brainHome) {
      return refuse(ownerConflict('other_install', `The '${flags.name}' connection belongs to the gbrain install at ${prior.gbrain_home}, not ${brainHome}.`, {
        actor: 'agent', argv: ['gbrain', 'setup', 'claude-code', '--name', `${flags.name}-2`, '--dry-run', '--json'],
        why: 'Each install owns its own MCP name and hooks; preview this install under another name.', verify: verifyDryRun('claude-code', flags.name) }), out);
    }

    const notes: string[] = [];
    const consent = resolveConsent(flags, prior, cfg, scope, notes);
    const envSurface = process.env.GBRAIN_SURFACE;
    if (envSurface && !isRegistrationSurface(envSurface)) notes.push(`GBRAIN_SURFACE='${envSurface}' is not verbs, core, starter or full; ignored.`);
    const chosenSurface = flags.surface ?? (isRegistrationSurface(envSurface) ? envSurface : undefined);
    const profile = registrationProfile('claude-code', cfg);
    let surface: McpSurface = chosenSurface ?? prior?.surface ?? profile.surface;
    const advertise = chosenSurface !== undefined ? flags.advertise ?? null : registrationAdvertise({ userChoseSurface: false, prior, profile });
    const sourceId = flags.source ?? (process.env.GBRAIN_SOURCE && isValidSourceId(process.env.GBRAIN_SOURCE) ? process.env.GBRAIN_SOURCE : null);
    let plan: ClaudeSetupPlan = {
      name: flags.name, scope, ...(projectDir ? { projectDir } : {}), launcher, brainHome,
      ...(process.env.GBRAIN_HOME?.trim() ? { gbrainHomeEnv: process.env.GBRAIN_HOME.trim() } : {}),
      sourceId, surface, advertise, events: hookEvents<ClaudeHookEvent>(consent, 'claude-code'),
    };
    let found = inspectClaudeSetup(plan);
    // An entry identical to setup's own except that it lists everything (the form before the verbs listing default) is kept as it is.
    // So is one setup tied to this login, when only its receipt is gone.
    if (found.mcp.state === 'unowned' && !prior && chosenSurface === undefined) {
      for (const listed of [...(plan.advertise ? [{ ...plan, advertise: null }] : []), ...ownerTied(plan), ...(plan.advertise ? ownerTied({ ...plan, advertise: null }) : [])]) {
        const again = inspectClaudeSetup(listed);
        if (again.mcp.state === 'current') { plan = listed; found = again; break; }
      }
    } else if (found.mcp.state === 'adoptable' && chosenSurface === undefined) { surface = isRegistrationSurface(cfg?.mcp_surface) ? cfg.mcp_surface : 'full'; plan = { ...plan, surface, advertise: null }; }
    let binding = entryBinding(flags, found.mcp.stdioMember);
    const soloEntry = (!!prior?.owner_tie || !!plan.ownerTie) && flags.stdioMember === undefined && !!binding.member;
    const brainId = pinSetupBrain(prior?.brain_id, labelsPeople(flags, soloEntry ? { member: null, previous: null } : binding));
    if (binding.member || brainId) { plan = { ...plan, ...(soloEntry && !brainId ? { ownerTie: true } : { ownerTie: false }), ...(binding.member ? { stdioMember: binding.member } : {}), ...(brainId ? { brainId } : {}) }; found = inspectClaudeSetup(plan); }
    if (found.mcp.state === 'remote') return refuse(hostedConnection(found.mcp.url ?? 'a hosted brain', true, flags), out);

    const pluginOwner = flags.name === 'gbrain' ? claudePluginProvidesName(claudeUserSettingsPath(), 'gbrain') : null;
    if (pluginOwner && flags.stdioMember !== undefined) return refuse(pluginBindingRefusal(pluginOwner, 'claude-code', flags.stdioMember), out);
    const { dataDir, liveOwner } = liveOwnerOf(cfg, prior?.status === 'installed' && (found.mcp.state === 'current' || found.mcp.state === 'owned'));
    const target: Target = {
      brain: { ...(!cfg ? { kind: 'new-local-pglite' as const, path: gbrainPath('brain.pglite') } : cfg.engine === 'pglite' ? { kind: 'local-pglite' as const, path: dataDir } : { kind: 'local-postgres' as const }),
        config_dir: brainHome, ...(brainId && !pluginOwner ? { id: brainId } : {}) },
      source: { id: sourceId, pinned: sourceId !== null, from: flags.source ? 'flag' : sourceId ? 'env' : 'brain-default' },
      transport: 'local-stdio', launcher, surface, ...(plan.advertise ? { advertise: plan.advertise } : {}), ...(plan.stdioMember ? { stdio_member: plan.stdioMember } : {}),
      registration_owner: pluginOwner ? 'plugin' : prior ? 'setup' : 'none',
      live_owner: liveOwner, scope, name: flags.name,
      config_path: found.configPath, settings_path: found.settingsPath, receipt_path: found.receiptPath,
    };
    describeTarget(target, out);
    describeConsent(consent, plan.events, out);
    for (const n of notes) say(out, `note: ${n}`);

    if (liveOwner && !liveOwner.ours) return refuse(liveServeConflict(liveOwner, 'claude-code', flags.name), out);
    if (found.mcp.state === 'unowned' && !pluginOwner) {
      return refuse(ownerConflict('unowned_entry', `${found.configPath} already has an MCP server named '${flags.name}' that gbrain setup did not write (or it was edited since); setup never overwrites it.`, {
        actor: 'agent', argv: ['gbrain', 'setup', 'claude-code', '--instructions-only', ...(flags.name === 'gbrain' ? [] : ['--name', flags.name]), ...(scope === 'project' ? ['--scope', 'project'] : [])],
        why: 'Keeps that entry and adds only the brain-first block and the per-turn hook, so its sessions are told to check gbrain first on every turn. Or preview a setup under another name (--name), or remove that entry yourself and run setup again.', verify: verifyDryRun('claude-code', flags.name) }), out);
    }
    const harnessLane = harnessLaneWires(brainHome, 'claude-code', [dirname(claudeUserSettingsPath()), dirname(found.settingsPath)]);
    const laneEvents = found.otherLaneEvents.filter((e) => (plan.events as string[]).includes(e));
    if (harnessLane || laneEvents.length > 0) {
      return refuse(ownerConflict('harness_lane', `${harnessLane ? '`gbrain bootstrap harness` already wires Claude Code for this install' : `${found.settingsPath} already wires ${laneEvents.join(', ')} through another gbrain install lane`}; two lanes would fire every hook twice.`, {
        actor: 'agent', argv: ['gbrain', 'bootstrap', 'harness', '--remove', '--dry-run'],
        why: 'Preview removing the bootstrap harness wiring first, or keep it and skip setup.', verify: verifyDryRun('claude-code', flags.name) }), out);
    }
    const servesFlags = { ...flags, ...(sourceId ? { source: sourceId } : {}) };
    const servesPlan = servesPreflight(servesFlags, launcher, 'claude-code', !!cfg, !!liveOwner?.ours, flags.teamRun && !binding.member ? { ...binding, member: flags.owner ?? loginOwnerId() } : binding);
    if (servesPlan instanceof OperationError) return refuse(servesPlan, out);
    const tie = ownerTie(flags, servesPlan, binding, !!pluginOwner);
    const unbound = householdTieRefusal(flags, servesPlan, binding, !!pluginOwner, tie, 'claude-code');
    if (unbound) return refuse(unbound, out);
    if (tie) { binding = { member: tie, previous: binding.previous }; plan = { ...plan, stdioMember: tie }; found = inspectClaudeSetup(plan); target.stdio_member = tie; say(out, `note: ${tieNote(tie)}`); }
    const notOurs = !!pluginOwner || handWritten(found.mcp.state, prior) || !!sharedStdioHarness() || claudeCodeMayBeShared();
    const severalBrains = !brainId && otherBrains();
    const solo = tie || ((severalBrains || tieDeclinedHere()) && !flags.asOwner) ? null : soloOwner(flags, servesPlan.status, !!cfg, binding, notOurs);
    if (liveOwner?.ours && !binding.member && !tie && !notOurs && !severalBrains && !flags.noStdioMember && !tieDeclinedHere()) say(out, `note: ${LIVE_UNTIED}`);
    if (flags.asOwner && !solo && !binding.member) return refuse(asOwnerRefusal('claude-code', notOurs), out);
    const soloTied = !!solo && !solo.ask && (!cfg || flags.dryRun || !solo.name || soloNamed(launcher, solo.member, servesPlan.status, out));
    if (cfg && !flags.dryRun && (flags.noStdioMember || flags.asOwner || flags.stdioMember !== undefined)) rememberTieAnswer(launcher, flags.noStdioMember ? 'declined' : 'clear', out);
    if (solo && soloTied) {
      const pin = brainId ?? (severalBrains ? pinSetupBrain(prior?.brain_id, true) : null);
      binding = { member: solo.member, previous: binding.previous };
      plan = { ...plan, stdioMember: solo.member, ...(pin ? { brainId: pin } : { ownerTie: true }) };
      found = inspectClaudeSetup(plan);
      target.stdio_member = solo.member;
      if (servesPlan.status) servesPlan.status = { ...servesPlan.status, owner: solo.member, enabled_members: [...new Set([...servesPlan.status.enabled_members, solo.member])] };
      say(out, `note: ${soloNote(solo.member)}`);
    }
    const soloAsk = solo?.ask ? [soloOwnerAsk('claude-code', HARNESS_LABEL['claude-code'], solo, flags)] : [];

    const brainCreate = !cfg;
    const initArgv = [launcher, 'init', '--pglite', ...(consent.providers.value === 'accepted' ? [] : ['--no-embedding']), '--json'];
    if (flags.dryRun) {
      const steps: SetupStep[] = [
        { step: 'receipt', action: found.prior?.status === 'installed' && found.hooksCurrent && (found.mcp.state === 'current' || !!pluginOwner) && !brainCreate ? 'keep' : 'write', detail: found.receiptPath },
        ...(brainCreate ? [{ step: 'brain' as const, action: 'write' as const, detail: `would run: ${initArgv.join(' ')}` }] : []),
        { step: 'mcp', action: pluginOwner ? 'skip' : found.mcp.state === 'current' ? 'keep' : 'write', detail: `'${flags.name}' in ${found.configPath}${plan.stdioMember ? ` (serve --stdio-member ${plan.stdioMember})` : ''}` },
        { step: 'hooks', action: found.hooksCurrent ? 'keep' : 'write', detail: plan.events.length ? `${plan.events.join(', ')} in ${found.settingsPath}` : `no hooks (${found.settingsPath})` },
        ...Object.entries(found.edited).map(([event]) => ({ step: 'hooks' as const, action: 'preserve' as const, detail: `${event} was edited after setup wrote it; kept` })),
      ];
      const serves = servesApply(servesFlags, launcher, 'claude-code', servesPlan, !!cfg, binding);
      const instructions = brainFirstFor('claude-code', flags, mcpAccess(flags.name, pluginOwner ? PLUGIN_SURFACE : (plan.advertise ?? surface), serves), { scope, projectDir });
      const skills = skillsFor('claude-code', flags, launcher, { scope, projectDir }, instructions);
      const resolver = await resolverFor('claude-code', flags, launcher);
      const layout = await layoutFor('claude-code', flags, launcher, instructions, brainCreate, sourceId);
      const servesDone = servesAfterLayout(serves, servesFlags, launcher, servesPlan, layout.outcome);
      return finish(out, { dryRun: true, target, consent, steps, states: [], verify: null, notices: [...layout.notices([]), ...soloAsk], notes, instructions, skills, resolver, serves: servesDone, launcher, layout: layout.outcome, harnessBinary });
    }

    let notices: Notice[] = [];
    const multiUser = isMultiUserSetup(flags);
    const result = await applyClaudeSetup(plan, consent, {
      pluginOwner, brainCreated: brainCreate, abortAfter: process.env.GBRAIN_SETUP_ABORT_AFTER,
      beforeMcp: brainCreate ? async () => { notices = runBrainInit(initArgv, out, 'claude-code', harnessBinary, multiUser); if (solo && soloTied) nameNewBrainOwner(launcher, solo.member); if (flags.noStdioMember) rememberTieAnswer(launcher, 'declined', out); historyReceipt(launcher, 'claude-code', flags, out); } : undefined,
    });
    if (!brainCreate) ensureSoloSetupAudience(launcher, { dryRun: false, multiUser, servesStatus: servesPlan.status, liveServe: !!liveOwner });
    for (const s of result.steps) say(out, `  ${s.action.padEnd(8)} ${s.step.padEnd(7)} ${s.detail}`);
    const serves = servesApply(servesFlags, launcher, 'claude-code', servesPlan, true, binding);
    const instructions = brainFirstFor('claude-code', flags, mcpAccess(flags.name, pluginOwner ? PLUGIN_SURFACE : (plan.advertise ?? surface), serves), { scope, projectDir });
    const skills = skillsFor('claude-code', flags, launcher, { scope, projectDir }, instructions);
    const resolver = await resolverFor('claude-code', flags, launcher);
    if (!result.changed && !instructionsChanged(instructions) && !instructionsChanged(skills) && !resolverChanged(resolver)) say(out, harnessUnchangedLine('claude-code', harnessBinary));

    let verify: { ok: boolean; reason: string; message: string } | null;
    if (pluginOwner) verify = { ok: false, reason: 'plugin_lane', message: `The '${pluginOwner}' plugin serves MCP; start a new Claude Code session and check /mcp lists gbrain.` };
    else if (liveOwner?.ours) verify = { ok: true, reason: 'wired_running', message: `A live stdio serve (PID ${liveOwner.pid}) started by this registration holds the brain.` };
    else {
      const entry = desiredMcpEntry(plan) as { command: string; args: string[]; env: Record<string, string> };
      verify = await smokeStdioRegistration({ harness: 'claude-code', source: found.configPath, kind: 'stdio', command: entry.command, args: entry.args, env: entry.env });
    }
    const states = ['configured', ...(verify.ok ? ['connection-verified', 'native-pending'] : [])];
    const turnHook = plan.events.includes('UserPromptSubmit') && instructions?.decision.value === 'accepted' ? verifyTurnHook('claude-code', { projectDir }) : null;
    const layout = await layoutFor('claude-code', flags, launcher, instructions, brainCreate, sourceId);
    const servesDone = servesAfterLayout(serves, servesFlags, launcher, servesPlan, layout.outcome);
    const history = await historyStep('claude-code', flags, launcher, brainCreate, !!liveOwner, scope === 'project' ? ['--scope', 'project'] : []);
    const suggestion = suggestionFor({ launcher, noSuggestion: flags.noSuggestion, dryRun: flags.dryRun, liveServe: liveOwner });
    const code = await finish(out, { dryRun: false, target: { ...target, registration_owner: pluginOwner ? 'plugin' : 'setup' }, consent: result.receipt.consent, steps: result.steps, states, verify, notices: withHistoryDecision([...layout.notices(notices), ...soloAsk], history), notes,
      preserved: Object.keys(result.edited).map((event) => ({ kind: 'hook', event, reason: 'edited' })), instructions, skills, turnHook, resolver, serves: servesDone, launcher, layout: layout.outcome, history, suggestion, harnessBinary });
    if (turnHook && !turnHook.ok) return out.json ? 1 : refuse(turnHookNotLoaded('claude-code', turnHook, ['gbrain', 'setup', 'claude-code', ...(scope === 'project' ? ['--scope', 'project'] : [])]), out);
    if (suggestion?.failed) { process.stderr.write(`gbrain setup: --no-suggestion was not applied. ${suggestion.marker.why}\n`); return 1; }
    return verify.ok || pluginOwner ? code : 1;
  } catch (e) {
    if (e instanceof OperationError) return refuse(e, out);
    if (e instanceof SetupAbortInjected) { process.stderr.write(`${e.message}\n`); return 1; }
    process.stderr.write(`gbrain setup: ${(e as Error).message}\n`);
    return 1;
  }
}

/**
 * #7771: whether `gbrain bootstrap harness` wired the configuration setup is
 * about to wire. One install can serve several HOMEs (or CODEX_HOMEs), so the
 * lane conflicts only through a target in one of `configDirs`, project-scoped
 * hooks (every configuration loads a project's), or a receipt that records
 * no paths for the host.
 */
function harnessLaneWires(brainHome: string, host: 'claude-code' | 'codex', configDirs: string[]): boolean {
  const state = readHarnessReceiptState(brainHome);
  if (state.state !== 'ok') return false;
  const targets = state.receipt.targets.filter((t) => t.host === host);
  if (targets.length === 0) return false;
  if (!targets.some((t) => typeof t.path === 'string')) return true;
  const real = (p: string): string => {
    const abs = resolve(p);
    try { return realpathSync(abs); } catch { return dirname(abs) === abs ? abs : join(real(dirname(abs)), basename(abs)); }
  };
  const dirs = new Set(configDirs.map(real));
  return targets.some((t) => (t.kind === 'hooks' && t.scope !== 'user') || (typeof t.path === 'string' && dirs.has(real(dirname(resolve(t.path))))));
}

function liveOwnerOf(cfg: GBrainConfig | null, ours: boolean): { dataDir?: string; liveOwner: Target['live_owner'] } {
  const dataDir = cfg && cfg.engine === 'pglite' && !cfg.database_url ? cfg.database_path ?? gbrainPath('brain.pglite') : undefined;
  const lock = dataDir ? peekLock(dataDir) : null;
  return { dataDir, liveOwner: lock?.held && lock.isServe && lock.pid !== undefined
    ? { pid: lock.pid, transport: lock.http ? 'http' : 'stdio', ours: ours && !lock.http, ...(lock.acquiredAt !== undefined ? { started_at: new Date(lock.acquiredAt).toISOString() } : {}) } : null };
}

function liveServeConflict(live: NonNullable<Target['live_owner']>, harness: SetupHarnessId, name: string): OperationError {
  const http = live.transport === 'http';
  return ownerConflict('live_serve',
    `A live gbrain ${http ? 'serve --http' : 'stdio serve'} (PID ${live.pid}) holds this PGLite brain's single-writer lock; a stdio registration would start a second server that fails on the lock.`,
    http
      ? { actor: 'agent', argv: ['gbrain', 'bootstrap', 'harness', '--harness', harness, '--yes'], consent: ['persistent_install', 'credentials'],
        why: `Connect ${HARNESS_LABEL[harness]} to the running shared server instead of starting a second owner.`, verify: { argv: ['gbrain', 'doctor', '--only', 'harness_wiring', '--json'] } }
      : { actor: 'user', argv: ['kill', String(live.pid)],
        why: 'Stop the server that holds the brain (quit the agent session that started it), then run setup again.',
        user_message: `gbrain's database is in use by another server (PID ${live.pid}). Please quit the agent session that started it, then I'll run setup again.`,
        verify: verifyDryRun(harness, name) });
}

/**
 * GST-2731: the brain's shape for this run. An explicit --shape applies it; a brand-new brain without one asks
 * inline when a person is at the terminal, and otherwise adds the brain_shape decision to the first-run bundle
 * (nothing is written until it is answered, --yes included). `source` is the source the registration pins (--source,
 * GBRAIN_SOURCE, or on Codex its receipt), so the starter pages, the notes import and the household template land in
 * the source the harness reads.
 */
async function layoutFor(harness: SetupHarnessId, flags: SetupFlags, launcher: string, instructions: BrainFirstOutcome | null, brainCreate: boolean, source: string | null): Promise<{ outcome: LayoutOutcome | null; notices: (base: Notice[]) => Notice[] }> {
  let shape: { brain?: BrainShape; notes?: string | null; docs?: string | null; transcripts?: string | null; team?: boolean } = { brain: flags.brain, notes: flags.notes, docs: flags.docs, transcripts: flags.transcripts, team: flags.team };
  const ask = brainCreate && !shape.brain && !flags.teamRun;
  if (ask && !flags.json && isInteractive()) shape = await askBrainShape();
  const scope = flags.scope ?? 'user';
  const outcome = applyBrainLayout({ harness, scope, source, launcher, instructionsPath: instructions?.path ?? null, instructionsDeclined: instructions?.decision.value === 'declined',
    flags: { brain: shape.brain, notes: shape.notes, docs: shape.docs, transcripts: shape.transcripts, team: shape.team, dryRun: flags.dryRun,
      ...(shape.brain === 'household' ? { household: { members: flags.householdRun?.members, owner: flags.owner ?? loginOwnerId() ?? undefined } } : {}),
      ...(flags.teamRun ? { teamTemplate: { ...flags.teamRun, owner: flags.owner ?? loginOwnerId() ?? undefined } } : {}) } });
  return { outcome, notices: (base) => [...(ask && !shape.brain ? withBrainShape(base, brainShapeDecision(harness, undefined, scope, source)) : base), ...layoutNotices(outcome, harness, scope, source)] };
}

/**
 * H2 (d8): `gbrain setup <harness> --shape household --status [--receipt <id>]` and `--resume <id> --yes`, as children of
 * the launcher on the brain setup was run against (chosenBrainEnv), each naming this harness and source so a receipt
 * written for another target refuses.
 */
async function runHouseholdReceipt(flags: SetupFlags, launcher: string, out: Out): Promise<number> {
  const h = flags.householdRun!;
  const target = ['--harness', flags.harness!, ...(flags.source ? ['--source', flags.source] : [])];
  const args = h.status ? ['household', 'template', '--status', ...(h.receipt ? ['--receipt', h.receipt] : []), ...target]
    : ['household', 'template', '--resume', h.resume!, ...target, ...(flags.dryRun ? [] : ['--yes'])];
  const child = Bun.spawnSync([launcher, ...args, ...(out.json ? ['--json'] : [])], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...chosenBrainEnv() } });
  const stdout = child.stdout?.toString() ?? '';
  process.stderr.write(child.stderr?.toString() ?? '');
  if (out.json) await writeJsonDocument(stdout, (t) => process.stdout.write(t)); else process.stdout.write(stdout);
  return child.exitCode ?? 1;
}

/** Design 2 (GST-3989): a team brain on local PGLite runs as one server on this computer (setup-team-server.ts). */
const teamOnOneServer = (flags: SetupFlags, cfg: GBrainConfig | null): boolean => !!flags.teamRun && hostBrainChosen() && (!cfg || (!!liveOwnerOf(cfg, false).dataDir && !cfg.remote_mcp));

/** Run the `gbrain init --json` child that creates a new keyless brain; returns setup's form of its first-run bundle. */
function runBrainInit(initArgv: string[], out: Out, harness: SetupHarnessId, harnessBinary?: HarnessBinaryCheck, skipAudience = false): Notice[] {
  say(out, `Creating the brain: ${initArgv.join(' ')}`);
  const child = Bun.spawnSync(initArgv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: skipAudience ? { ...process.env, GBRAIN_SETUP_SKIP_AUDIENCE: '1' } : process.env });
  const initOut = child.stdout?.toString() ?? '';
  const initErr = child.stderr?.toString() ?? '';
  if (child.exitCode !== 0) {
    process.stderr.write(initErr);
    process.stderr.write(initOut);
    throw new Error(`\`${initArgv.join(' ')}\` exited ${child.exitCode}; nothing else was written. Fix the init error above, then run setup again.`);
  }
  process.stderr.write(finishFreshSetupMigrations(initArgv[0]!, initErr));
  const hosted = hostedOptionNotice('setup', hostedOptionMuted());
  try {
    const doc = JSON.parse(initOut) as { path?: string; notices?: unknown[]; first_value?: { memory_check?: MemoryCheck } };
    if (doc.path) say(out, `Brain ready at ${doc.path}`);
    if (doc.first_value?.memory_check) say(out, `Memory check: ${memoryLine(doc.first_value.memory_check)}.`);
    return [...setupFirstRunNotices(doc.notices ?? [], HARNESS_LABEL[harness], { reportBack: wakeshiftPublished(), ...(harnessBinary ? { harnessInstalled: harnessBinary.found, harnessBinary: harnessBinary.binary } : {}) }), ...(hosted ? [hosted] : [])];
  } catch { process.stderr.write(initOut); return hosted ? [hosted] : []; }
}

/** Onboarding PR 1: the install receipt, written once right after this run's gbrain init (setup-history.ts). */
function historyReceipt(launcher: string, harness: SetupHarnessId, flags: SetupFlags, out: Out): void {
  if (flags.teamRun) return;
  const r = recordHistoryReceipt(launcher, harness, flags);
  if (!r.ok) say(out, `note: the history import will not be offered (${r.code}: ${r.message})`);
}

const historyStep = async (harness: SetupHarnessId, flags: SetupFlags, launcher: string, brainCreate: boolean, liveServe: boolean, extra: string[]): Promise<HistoryOutcome | null> =>
  flags.teamRun ? null : historyFor({ harness, launcher, flags: { ...flags.historyImport, notes: flags.notes, dryRun: flags.dryRun }, brainCreate, json: flags.json, liveServe,
    setupArgv: ['gbrain', 'setup', harness, ...extra, ...(flags.name === 'gbrain' ? [] : ['--name', flags.name])], choices: setupChoices(flags) });

/** The wiring choices this run was given, carried into the commands it prints, so accepting the offer keeps them. */
const setupChoices = (f: SetupFlags): string[] => [
  ...(f.noHooks ? ['--no-hooks'] : []),
  ...(f.capture === undefined ? [] : [f.capture ? '--capture' : '--no-capture']),
  ...(f.providers === undefined ? [] : [f.providers ? '--providers' : '--no-providers']),
  ...(f.instructions === undefined ? [] : [f.instructions ? '--instructions' : '--no-instructions']),
  ...(f.ownerCard === undefined ? [] : [f.ownerCard ? '--owner-card' : '--no-owner-card']),
  ...(f.surface ? ['--surface', f.surface, ...(f.advertise ? ['--advertise', f.advertise] : [])] : []),
  ...(f.skillResolver === 'on' ? ['--skill-loading', 'resolve'] : f.skillLoading ? ['--skill-loading', f.skillLoading] : []),
  ...(f.workspace ? ['--workspace', f.workspace] : []),
  ...(f.gbrainBin ? ['--gbrain-bin', f.gbrainBin] : []),
  ...(f.source ? ['--source', f.source] : []),
  ...(f.noStdioMember ? ['--no-stdio-member'] : []),
];

async function runCodexSetup(flags: SetupFlags, launcher: string, cfg: GBrainConfig | null, brainHome: string, out: Out, harnessBinary: HarnessBinaryCheck): Promise<number> {
  const paths = codexSetupPaths(flags.name);
  try {
    const receiptRead = readCodexSetupReceipt(paths.receiptPath);
    if (flags.remove) return await runCodexRemove(flags, receiptRead.setup, paths.receiptPath, brainHome, out);

    const hostedUrl = cfg?.remote_mcp?.mcp_url ?? receiptRead.hosted?.mcp_url ?? (receiptRead.hosted ? 'a hosted brain' : undefined);
    if (hostedUrl) return refuse(hostedConnection(hostedUrl, receiptRead.hosted !== null, flags, 'codex'), out);
    const prior = receiptRead.setup;
    if (prior && prior.gbrain_home !== brainHome) {
      return refuse(ownerConflict('other_install', `The '${flags.name}' connection belongs to the gbrain install at ${prior.gbrain_home}, not ${brainHome}.`, {
        actor: 'agent', argv: ['gbrain', 'setup', 'codex', '--name', `${flags.name}-2`, '--dry-run', '--json'],
        why: 'Each install owns its own MCP name and hooks; preview this install under another name.', verify: verifyDryRun('codex', flags.name) }), out);
    }

    const notes: string[] = [];
    const consent = resolveConsent(flags, prior, cfg, 'user', notes);
    const envSurface = process.env.GBRAIN_SURFACE;
    if (envSurface && !isRegistrationSurface(envSurface)) notes.push(`GBRAIN_SURFACE='${envSurface}' is not verbs, core, starter or full; ignored.`);
    const chosenSurface = flags.surface ?? (isRegistrationSurface(envSurface) ? envSurface : undefined);
    // I1: an explicit --surface (or GBRAIN_SURFACE) pins the registration (origin explicit); otherwise a new entry, or one
    // a receipt records as default-origin, follows the Codex default; an explicit or pre-origin receipt keeps its entry.
    const priorProfile: RegistrationProfile | null = prior ? { surface: prior.surface, advertise: prior.advertise ?? null } : null;
    const priorOrigin = prior?.surface_origin === 'explicit' || prior?.surface_origin === 'default' ? prior.surface_origin : undefined;
    const { profile: defaults, why: defaultWhy } = await harnessDefaultProfile('codex', cfg, { note: (n) => notes.push(n), keep: priorProfile, probe: chosenSurface === undefined && (!priorProfile || priorOrigin === 'default') });
    const picked: { profile: RegistrationProfile; origin?: 'explicit' | 'default' } = chosenSurface !== undefined
      ? { profile: { surface: chosenSurface, advertise: flags.advertise ?? null }, origin: 'explicit' }
      : !priorProfile || priorOrigin === 'default' ? { profile: defaults, origin: 'default' } : { profile: priorProfile, origin: priorOrigin };
    const sourceId = flags.source ?? (process.env.GBRAIN_SOURCE && isValidSourceId(process.env.GBRAIN_SOURCE) ? process.env.GBRAIN_SOURCE : prior?.source_id ?? null);
    let plan: CodexSetupPlan = {
      name: flags.name, launcher, brainHome,
      ...(process.env.GBRAIN_HOME?.trim() ? { gbrainHomeEnv: process.env.GBRAIN_HOME.trim() } : {}),
      sourceId, surface: picked.profile.surface, advertise: picked.profile.advertise, ...(picked.origin ? { surfaceOrigin: picked.origin } : {}),
      events: hookEvents<CodexSetupEvent>(consent, 'codex'),
    };
    let found = inspectCodexSetup(plan);
    // An entry identical to one setup writes in an earlier profile (starter or full) is adopted as it is.
    if (found.mcp.state === 'unowned' && !prior && chosenSurface === undefined) {
      for (const candidate of [picked.profile, STARTER_PROFILE, { surface: 'starter' as const, advertise: null }, { surface: 'full' as const, advertise: null }]) {
        const listed: CodexSetupPlan = { ...plan, surface: candidate.surface, advertise: candidate.advertise };
        const again = [...(sameProfile(candidate, picked.profile) ? [] : [listed]), ...ownerTied(listed)].find(p => inspectCodexSetup(p).mcp.state === 'current');
        if (again) { plan = again; found = inspectCodexSetup(again); break; }
      }
    } else if (found.mcp.state === 'adoptable' && chosenSurface === undefined) plan = { ...plan, surface: isRegistrationSurface(cfg?.mcp_surface) ? cfg.mcp_surface : 'full', advertise: null, surfaceOrigin: 'explicit' };
    // An entry setup did not write but adopts (identical to its own) was chosen by whoever wrote it: it stays as it is.
    if (found.mcp.state === 'current' && !prior?.entry_hash && !prior?.pending_entry_hash) plan = { ...plan, surfaceOrigin: 'explicit' };
    let binding = entryBinding(flags, found.mcp.stdioMember);
    const soloEntry = (!!prior?.owner_tie || !!plan.ownerTie) && flags.stdioMember === undefined && !!binding.member;
    const brainId = pinSetupBrain(prior?.brain_id, labelsPeople(flags, soloEntry ? { member: null, previous: null } : binding));
    if (binding.member || brainId) { plan = { ...plan, ...(soloEntry && !brainId ? { ownerTie: true } : { ownerTie: false }), ...(binding.member ? { stdioMember: binding.member } : {}), ...(brainId ? { brainId } : {}) }; found = inspectCodexSetup(plan); }
    if (found.mcp.state === 'remote') return refuse(hostedConnection(found.mcp.url ?? 'a hosted brain', true, flags, 'codex'), out);

    const pluginOwner = codexPluginProvidesName(paths.configPath, flags.name);
    if (pluginOwner && flags.stdioMember !== undefined) return refuse(pluginBindingRefusal(pluginOwner, 'codex', flags.stdioMember), out);
    if (prior && priorProfile && !pluginOwner && chosenSurface === undefined && (found.mcp.state === 'owned' || found.mcp.state === 'current') && !sameProfile(priorProfile, defaults)) {
      const rerun = setupRerunArgv('codex', prior);
      if (priorOrigin === 'default') notes.push(`the Codex registration moves from serve ${profileFlags(priorProfile).join(' ')} to serve ${profileFlags(defaults).join(' ')}, the Codex default (${defaultWhy}). To keep the old registration: ${shellQuoteArgv([...rerun, ...profileFlags(priorProfile)])}`);
      else if (priorOrigin === undefined) notes.push(`this Codex registration was written before setup recorded whether its surface was chosen, so it keeps serve ${profileFlags(priorProfile).join(' ')}. To move it to the Codex default (${defaultWhy}): ${shellQuoteArgv([...rerun, ...profileFlags(defaults)])}`);
    }
    const { dataDir, liveOwner } = liveOwnerOf(cfg, prior?.status === 'installed' && (found.mcp.state === 'current' || found.mcp.state === 'owned'));
    const target: Target = {
      brain: { ...(!cfg ? { kind: 'new-local-pglite' as const, path: gbrainPath('brain.pglite') } : cfg.engine === 'pglite' ? { kind: 'local-pglite' as const, path: dataDir } : { kind: 'local-postgres' as const }),
        config_dir: brainHome, ...(brainId && !pluginOwner ? { id: brainId } : {}) },
      source: { id: sourceId, pinned: sourceId !== null, from: flags.source ? 'flag' : sourceId && sourceId === process.env.GBRAIN_SOURCE ? 'env' : sourceId ? 'receipt' : 'brain-default' },
      transport: 'local-stdio', launcher, surface: plan.surface, ...(plan.surfaceOrigin ? { surface_origin: plan.surfaceOrigin } : {}), ...(plan.advertise ? { advertise: plan.advertise } : {}), ...(plan.stdioMember ? { stdio_member: plan.stdioMember } : {}),
      registration_owner: pluginOwner ? 'plugin' : prior ? 'setup' : 'none',
      live_owner: liveOwner, scope: 'user', name: flags.name,
      config_path: found.configPath, hooks_path: found.hooksPath, receipt_path: found.receiptPath,
    };
    describeTarget(target, out, 'codex');
    describeConsent(consent, plan.events, out, 'codex');
    for (const n of notes) say(out, `note: ${n}`);

    if (liveOwner && !liveOwner.ours) return refuse(liveServeConflict(liveOwner, 'codex', flags.name), out);
    if (found.mcp.state === 'unowned' && !pluginOwner) {
      return refuse(ownerConflict('unowned_entry', `${found.configPath} already has [mcp_servers.${flags.name}] that gbrain setup did not write (or it was edited since); setup never overwrites it.`, {
        actor: 'agent', argv: ['gbrain', 'setup', 'codex', '--instructions-only', ...(flags.name === 'gbrain' ? [] : ['--name', flags.name])],
        why: 'Keeps that table and adds only the brain-first block and the per-turn hook, so its sessions are told to check gbrain first on every turn. Or preview a setup under another name (--name), or remove that table yourself and run setup again.', verify: verifyDryRun('codex', flags.name) }), out);
    }
    const harnessLane = harnessLaneWires(brainHome, 'codex', [dirname(found.configPath), dirname(found.hooksPath)]);
    const laneEvents = found.otherLaneEvents.filter((e) => (plan.events as string[]).includes(e));
    if (harnessLane || laneEvents.length > 0) {
      return refuse(ownerConflict('harness_lane', `${harnessLane ? '`gbrain bootstrap harness` already wires Codex for this install' : `${found.hooksPath} already wires ${laneEvents.join(', ')} through gbrain's bootstrap Codex lane`}; two lanes would fire every hook twice.`, {
        actor: 'agent', argv: harnessLane ? ['gbrain', 'bootstrap', 'harness', '--remove', '--dry-run'] : ['gbrain', 'setup', 'codex', laneEvents.every((e) => e === 'SessionEnd') ? '--no-capture' : '--no-hooks', '--dry-run', '--json'],
        why: harnessLane ? 'Preview removing the bootstrap harness wiring first, or keep it and skip setup.' : 'Keep the bootstrap lane for those events and preview setup without them.', verify: verifyDryRun('codex', flags.name) }), out);
    }
    const servesFlags = { ...flags, ...(sourceId ? { source: sourceId } : {}) };
    const servesPlan = servesPreflight(servesFlags, launcher, 'codex', !!cfg, !!liveOwner?.ours, flags.teamRun && !binding.member ? { ...binding, member: flags.owner ?? loginOwnerId() } : binding);
    if (servesPlan instanceof OperationError) return refuse(servesPlan, out);
    const tie = ownerTie(flags, servesPlan, binding, !!pluginOwner);
    const unbound = householdTieRefusal(flags, servesPlan, binding, !!pluginOwner, tie, 'codex');
    if (unbound) return refuse(unbound, out);
    if (tie) { binding = { member: tie, previous: binding.previous }; plan = { ...plan, stdioMember: tie }; found = inspectCodexSetup(plan); target.stdio_member = tie; say(out, `note: ${tieNote(tie)}`); }
    const notOurs = !!pluginOwner || handWritten(found.mcp.state, prior) || !!sharedStdioHarness();
    const severalBrains = !brainId && otherBrains();
    const solo = tie || ((severalBrains || tieDeclinedHere()) && !flags.asOwner) ? null : soloOwner(flags, servesPlan.status, !!cfg, binding, notOurs);
    if (liveOwner?.ours && !binding.member && !tie && !notOurs && !severalBrains && !flags.noStdioMember && !tieDeclinedHere()) say(out, `note: ${LIVE_UNTIED}`);
    if (flags.asOwner && !solo && !binding.member) return refuse(asOwnerRefusal('codex', notOurs), out);
    const soloTied = !!solo && !solo.ask && (!cfg || flags.dryRun || !solo.name || soloNamed(launcher, solo.member, servesPlan.status, out));
    if (cfg && !flags.dryRun && (flags.noStdioMember || flags.asOwner || flags.stdioMember !== undefined)) rememberTieAnswer(launcher, flags.noStdioMember ? 'declined' : 'clear', out);
    if (solo && soloTied) {
      const pin = brainId ?? (severalBrains ? pinSetupBrain(prior?.brain_id, true) : null);
      binding = { member: solo.member, previous: binding.previous };
      plan = { ...plan, stdioMember: solo.member, ...(pin ? { brainId: pin } : { ownerTie: true }) };
      found = inspectCodexSetup(plan);
      target.stdio_member = solo.member;
      if (servesPlan.status) servesPlan.status = { ...servesPlan.status, owner: solo.member, enabled_members: [...new Set([...servesPlan.status.enabled_members, solo.member])] };
      say(out, `note: ${soloNote(solo.member)}`);
    }
    const soloAsk = solo?.ask ? [soloOwnerAsk('codex', HARNESS_LABEL['codex'], solo, flags)] : [];

    const brainCreate = !cfg;
    const initArgv = [launcher, 'init', '--pglite', ...(consent.providers.value === 'accepted' ? [] : ['--no-embedding']), '--json'];
    if (flags.dryRun) {
      const unchanged = found.prior?.status === 'installed' && found.hooksCurrent && found.trustCurrent && found.grace.state !== 'absent' && (found.mcp.state === 'current' || !!pluginOwner) && !brainCreate;
      const steps: CodexSetupStep[] = [
        { step: 'receipt', action: unchanged ? 'keep' : 'write', detail: found.receiptPath },
        ...(brainCreate ? [{ step: 'brain' as const, action: 'write' as const, detail: `would run: ${initArgv.join(' ')}` }] : []),
        { step: 'mcp', action: pluginOwner ? 'skip' : found.mcp.state === 'current' && found.grace.state !== 'absent' ? 'keep' : 'write', detail: `[mcp_servers.${flags.name}] in ${found.configPath}${plan.stdioMember ? ` (serve --stdio-member ${plan.stdioMember})` : ''}${found.grace.state === 'absent' ? `, and ${CODEX_STARTUP_GRACE_KEY} = 0 (Codex waits for gbrain to start)` : ''}` },
        { step: 'hooks', action: found.hooksCurrent ? 'keep' : 'write', detail: plan.events.length ? `${plan.events.join(', ')} in ${found.hooksPath}` : `no hooks (${found.hooksPath})` },
        { step: 'trust', action: found.trustCurrent ? 'keep' : 'write', detail: `trust entries for setup's groups in ${found.configPath}` },
        ...Object.keys(found.edited).map((event) => ({ step: 'hooks' as const, action: 'preserve' as const, detail: `${event} was edited after setup wrote it; kept` })),
      ];
      const serves = servesApply(servesFlags, launcher, 'codex', servesPlan, !!cfg, binding);
      const instructions = brainFirstFor('codex', flags, mcpAccess(flags.name, pluginOwner ? PLUGIN_SURFACE : (plan.advertise ?? plan.surface), serves), {});
      const skills = skillsFor('codex', flags, launcher, {}, instructions);
      const resolver = await resolverFor('codex', flags, launcher);
      const layout = await layoutFor('codex', flags, launcher, instructions, brainCreate, sourceId);
      const servesDone = servesAfterLayout(serves, servesFlags, launcher, servesPlan, layout.outcome);
      return finish(out, { harness: 'codex', dryRun: true, target, consent, steps, states: [], verify: null, notices: [...layout.notices([]), ...soloAsk], notes, instructions, skills, resolver, serves: servesDone, layout: layout.outcome, harnessBinary });
    }

    let notices: Notice[] = [];
    const multiUser = isMultiUserSetup(flags);
    const result = await applyCodexSetup(plan, consent, {
      pluginOwner, brainCreated: brainCreate, abortAfter: process.env.GBRAIN_SETUP_ABORT_AFTER,
      beforeMcp: brainCreate ? async () => { notices = runBrainInit(initArgv, out, 'codex', harnessBinary, multiUser); if (solo && soloTied) nameNewBrainOwner(launcher, solo.member); if (flags.noStdioMember) rememberTieAnswer(launcher, 'declined', out); historyReceipt(launcher, 'codex', flags, out); } : undefined,
    });
    if (!brainCreate) ensureSoloSetupAudience(launcher, { dryRun: false, multiUser, servesStatus: servesPlan.status, liveServe: !!liveOwner });
    for (const s of result.steps) say(out, `  ${s.action.padEnd(8)} ${s.step.padEnd(7)} ${s.detail}`);
    for (const n of result.notes) say(out, `note: ${n}`);
    const serves = servesApply(servesFlags, launcher, 'codex', servesPlan, true, binding);
    const instructions = brainFirstFor('codex', flags, mcpAccess(flags.name, pluginOwner ? PLUGIN_SURFACE : (plan.advertise ?? plan.surface), serves), {});
    const skills = skillsFor('codex', flags, launcher, {}, instructions);
    const resolver = await resolverFor('codex', flags, launcher);
    if (!result.changed && !instructionsChanged(instructions) && !instructionsChanged(skills) && !resolverChanged(resolver)) say(out, harnessUnchangedLine('codex', harnessBinary));

    let verify: { ok: boolean; reason: string; message: string };
    if (pluginOwner) verify = { ok: false, reason: 'plugin_lane', message: `The '${pluginOwner}' plugin serves MCP; start a new Codex session and check /mcp lists gbrain.` };
    else if (liveOwner?.ours) verify = { ok: true, reason: 'wired_running', message: `A live stdio serve (PID ${liveOwner.pid}) started by this registration holds the brain.` };
    else {
      const entry = desiredCodexMcpEntry(plan) as { command: string; args: string[]; env?: Record<string, string> };
      verify = await smokeStdioRegistration({ harness: 'codex', source: found.configPath, kind: 'stdio', command: entry.command, args: entry.args, env: entry.env });
    }
    const push = capabilityRows('codex')[0]!.push;
    const states = ['configured', ...(verify.ok ? ['connection-verified', push === 'native-verified' && result.receipt.trust.owned.UserPromptSubmit ? 'native-verified' : 'native-pending'] : [])];
    const turnHook = plan.events.includes('UserPromptSubmit') && instructions?.decision.value === 'accepted' ? verifyTurnHook('codex') : null;
    const layout = await layoutFor('codex', flags, launcher, instructions, brainCreate, sourceId);
    const servesDone = servesAfterLayout(serves, servesFlags, launcher, servesPlan, layout.outcome);
    const history = await historyStep('codex', flags, launcher, brainCreate, !!liveOwner, []);
    const suggestion = suggestionFor({ launcher, noSuggestion: flags.noSuggestion, dryRun: flags.dryRun, liveServe: liveOwner });
    const code = await finish(out, { harness: 'codex', dryRun: false, target: { ...target, registration_owner: pluginOwner ? 'plugin' : 'setup' }, consent: result.receipt.consent,
      steps: result.steps, states, verify, notices: withHistoryDecision([...layout.notices(notices), ...soloAsk], history), notes: [...notes, ...result.notes], preserved: result.preserved, instructions, skills, turnHook, resolver, serves: servesDone, layout: layout.outcome, history, suggestion, harnessBinary });
    if (turnHook && !turnHook.ok) return out.json ? 1 : refuse(turnHookNotLoaded('codex', turnHook, ['gbrain', 'setup', 'codex']), out);
    if (suggestion?.failed) { process.stderr.write(`gbrain setup: --no-suggestion was not applied. ${suggestion.marker.why}\n`); return 1; }
    return verify.ok || pluginOwner ? code : 1;
  } catch (e) {
    if (e instanceof OperationError) return refuse(e, out);
    if (e instanceof SetupAbortInjected) { process.stderr.write(`${e.message}\n`); return 1; }
    process.stderr.write(`gbrain setup: ${(e as Error).message}\n`);
    return 1;
  }
}

async function runCodexRemove(flags: SetupFlags, receipt: CodexSetupReceipt | null, receiptPath: string, brainHome: string, out: Out): Promise<number> {
  if (!receipt) {
    say(out, `No gbrain setup receipt at ${receiptPath}; setup owns nothing here, so nothing was removed.`);
    return finish(out, { harness: 'codex', dryRun: flags.dryRun, remove: true, steps: [], states: [], verify: null, notices: [], notes: [], resolver: await resolverFor('codex', flags, '') });
  }
  if (receipt.gbrain_home !== brainHome) {
    return refuse(ownerConflict('other_install', `The '${receipt.name}' connection belongs to the gbrain install at ${receipt.gbrain_home}, not ${brainHome}; --remove leaves it alone.`, {
      actor: 'user', why: `Run --remove with GBRAIN_HOME set to the install that owns it (${receipt.gbrain_home}).`, user_message: 'This setup belongs to another gbrain install; remove it from that install.' }), out);
  }
  const r = await removeCodexSetup(receipt, receiptPath, { dryRun: flags.dryRun });
  for (const s of r.steps) say(out, `  ${(flags.dryRun ? `would ${s.action}` : s.action).padEnd(14)} ${s.step.padEnd(7)} ${s.detail}`);
  for (const n of r.notes) say(out, `note: ${n}`);
  const instructions = removeBrainFirstFor('codex', {}, flags);
  const skills = removeSkillsFor('codex', {}, flags);
  const resolver = await resolverFor('codex', flags, '');
  say(out, 'The brain, its notes and unrelated Codex settings were left as they were.');
  return finish(out, { harness: 'codex', dryRun: flags.dryRun, remove: true, steps: r.steps, states: [], verify: null, notices: [], notes: r.notes, preserved: r.preserved, instructions, skills, resolver });
}

function hostedConnection(url: string, wired: boolean, flags: Pick<SetupFlags, 'name' | 'skillResolver'>, harness: SetupHarnessId = 'claude-code'): OperationError {
  const label = HARNESS_LABEL[harness];
  const resolver = flags.skillResolver === 'on' ? ` The skill resolver needs no local brain: set it up with \`gbrain setup ${harness} --skills-index-only --skill-loading resolve\`.` : '';
  return opError('setup_hosted_connection',
    `This machine already reaches a hosted brain (${url})${wired ? ` and ${label}'s '${flags.name}' entry points at it` : ''}; gbrain setup will not create a second, local brain.`,
    (wired ? 'Nothing to do: the hosted connection is wired. `gbrain doctor --only harness_wiring` verifies it.' : `Connect ${label} to it with \`gbrain connect ${url} --harness ${harness} --install\`.`) + resolver,
    { docs: 'docs/guides/repair.md#setup-hosted-connection',
      fix: wired
        ? { argv: ['gbrain', 'doctor', '--only', 'harness_wiring', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows which brain the registration reaches and smoke-tests it.' }
        : { argv: ['gbrain', 'connect', url, '--harness', harness, '--install'], consent: ['persistent_install', 'credentials'], actor: 'user', requires_exclusive: false,
          why: `The hosted connection installer writes the ${label} entry with the hosted credential.`, user_message: `Your brain is hosted at ${url}. Run gbrain connect for it (it needs your private handoff); setup will not create a local brain.`,
          verify: { argv: ['gbrain', 'doctor', '--only', 'harness_wiring', '--json'] } } });
}

async function runRemove(flags: SetupFlags, receipt: ClaudeSetupReceipt | null, receiptPath: string, brainHome: string, out: Out): Promise<number> {
  if (!receipt) {
    say(out, `No gbrain setup receipt at ${receiptPath}; setup owns nothing here, so nothing was removed.`);
    return finish(out, { dryRun: flags.dryRun, remove: true, steps: [], states: [], verify: null, notices: [], notes: [], resolver: await resolverFor('claude-code', flags, '') });
  }
  if (receipt.gbrain_home !== brainHome) {
    return refuse(ownerConflict('other_install', `The '${receipt.name}' connection belongs to the gbrain install at ${receipt.gbrain_home}, not ${brainHome}; --remove leaves it alone.`, {
      actor: 'user', why: `Run --remove with GBRAIN_HOME set to the install that owns it (${receipt.gbrain_home}).`, user_message: 'This setup belongs to another gbrain install; remove it from that install.' }), out);
  }
  const r = await removeClaudeSetup(receipt, receiptPath, { dryRun: flags.dryRun });
  for (const s of r.steps) say(out, `  ${(flags.dryRun ? `would ${s.action}` : s.action).padEnd(14)} ${s.step.padEnd(7)} ${s.detail}`);
  const instructions = removeBrainFirstFor('claude-code', { scope: receipt.scope, projectDir: receipt.project_dir }, flags);
  const skills = removeSkillsFor('claude-code', { scope: receipt.scope, projectDir: receipt.project_dir }, flags);
  const resolver = await resolverFor('claude-code', flags, '');
  say(out, 'The brain, its notes and unrelated Claude Code settings were left as they were.');
  return finish(out, { dryRun: flags.dryRun, remove: true, steps: r.steps, states: [], verify: null, notices: [], notes: [], preserved: r.preserved, instructions, skills, resolver });
}

/** The brain-first block for this run: decided from flags, env and the ledger, then applied (or previewed under --dry-run). */
/** GST-363: a plugin serves this harness's MCP server, and setup never writes the plugin's launch arguments, so a member named here would bind nothing. */
function pluginBindingRefusal(plugin: string, harness: SetupHarnessId, member: string): OperationError {
  return opError('invalid_params', `--stdio-member ${member} refused: the '${plugin}' plugin serves this ${harness} gbrain MCP server, and setup does not write the plugin's launch arguments, so its sessions would not read as ${member}; nothing was written.`,
    `Disable the '${plugin}' plugin and run gbrain setup ${harness} --stdio-member ${member}, or serve this brain over HTTP with one key per person (gbrain serve --http; for ${member}: gbrain auth create ${member}-key --member ${member}).`);
}

/** GST-4069: this run labels people (--serves several, --shape household) or binds the entry to a member, so its registration pins the brain they are on. */
const labelsPeople = (flags: SetupFlags, entry: EntryBinding): boolean => flags.serves === 'several' || !!flags.householdRun || !!flags.teamRun || !!entry.member;

/** GST-363: the --stdio-member the harness entry will carry: the one named, none for --no-stdio-member, else the one setup's own entry carries now. */
function entryBinding(flags: SetupFlags, previous: string | undefined): EntryBinding {
  return { member: flags.noStdioMember ? null : flags.stdioMember ?? previous ?? null, previous: previous ?? null };
}

/**
 * GST-2904 (P1): a company setup for several people with no member named for this entry ties the entry it installs to
 * the brain owner, so the owner's local assistant reads as the owner and imported calls can be kept to their
 * attendees. Never where a plugin serves the entry, a shared-stdio harness is installed, or --no-stdio-member is given.
 */
function ownerTie(flags: SetupFlags, plan: ServesPlan, entry: EntryBinding, plugin: boolean): string | null {
  if ((flags.householdRun || flags.teamRun) && !flags.noStdioMember && !entry.member && !plugin) return sharedStdioHarness() || (flags.teamRun && flags.harness === 'claude-code' && claudeCodeChannelPlugins().length) ? null : plan.status?.owner ?? flags.owner ?? loginOwnerId() ?? null;
  if (flags.serves !== 'several' || (flags.brain !== 'company' && flags.brain !== 'both') || flags.noStdioMember || entry.member || plugin || !plan.tie) return null;
  return sharedStdioHarness() ? null : plan.tie;
}

/**
 * H2: --shape household with people besides the owner sets the brain to serve several people, so a harness entry it
 * leaves bound to nobody would read none of the household records, and every later setup run would refuse it.
 */
function householdTieRefusal(flags: SetupFlags, plan: ServesPlan, entry: EntryBinding, plugin: boolean, tie: string | null, harness: string): OperationError | null {
  const teamOwner = plan.status?.owner ?? flags.owner ?? loginOwnerId();
  if (flags.teamRun && !tie && (plugin || !teamOwner || entry.member !== teamOwner)) {
    const why = plugin ? `a gbrain plugin serves this host's ${harness} connection and binds it to no member` : entry.member ? `this host's ${harness} connection is already tied to ${entry.member}, not the owner ${teamOwner}`
      : sharedStdioHarness() ? `${sharedStdioHarness()} is installed on this host, so setup ties no ${harness} connection to the owner` : harness === 'claude-code' && claudeCodeChannelPlugins().length ? `Claude Code's chat-channel plugin ${claudeCodeChannelPlugins()[0]} is enabled, so setup ties no ${harness} connection to the owner` : 'no owner is named to tie it to';
    return opError('setup_team_unbound', `The team template sets this brain to serve several people, but ${why}; the owner's own agent would then not read as the owner. Nothing was written.`,
      `Run the team template where setup can tie ${harness} to the owner, or set up the brain alone with gbrain access team and give the owner a key over HTTP (gbrain auth create ${teamOwner ?? 'owner'}-laptop --member ${teamOwner ?? 'owner'}).`);
  }
  if (!flags.householdRun || tie || entry.member || plugin || plan.status?.stdio_member || flags.householdRun.members?.trim() === 'none') return null;
  const shared = sharedStdioHarness();
  if (!shared && !flags.noStdioMember) return null;
  const why = shared ? `${shared} is installed on this host, so setup ties no ${harness} connection to one person` : '--no-stdio-member leaves this connection bound to nobody';
  return opError('setup_household_unbound', `The household template sets this brain to serve several people, and ${why}; the owner's own agent would then read none of the household records. Nothing was written.`,
    shared ? `Give the owner a key over HTTP instead (gbrain auth create <name> --member <owner>); or run gbrain setup ${harness} --shape household --household-members none for the owner alone.`
      : `Drop --no-stdio-member, or run gbrain setup ${harness} --shape household --household-members none for the owner alone.`);
}

/** The entry setup writes on a one-person brain, for this login: how an entry whose receipt is gone is known again. */
const ownerTied = <P extends { stdioMember?: string; ownerTie?: boolean }>(plan: P): P[] => {
  const member = loginOwnerId();
  return member ? [{ ...plan, stdioMember: member, ownerTie: true }] : [];
};

/** The entry was there before setup: it stays as its author wrote it, so setup ties nothing by itself. */
const handWritten = (state: string, prior: { entry_hash?: string | null; mcp_adopted?: boolean } | null | undefined): boolean =>
  state !== 'absent' && state !== 'remote' && (!prior?.entry_hash || !!prior.mcp_adopted);

/** --as-owner where setup ties nothing by itself: say why instead of leaving the entry as it was without a word. */
function asOwnerRefusal(harness: SetupHarnessId, shared: boolean): OperationError {
  return shared
    ? opError('invalid_params', `--as-owner refused: other people may talk to this ${harness} connection (OpenClaw, Hermes or a chat channel runs here), or setup didn't write its entry (a gbrain plugin or you did); nothing was written.`,
      `Run gbrain setup ${harness} without --as-owner. Private pages stay readable with the gbrain command on this computer.`)
    : opError('invalid_params', `--as-owner refused: this brain has other members, no owner setup could name, or couldn't be read; nothing was written.`,
      `Name the owner and tie this connection to them: gbrain access owner set <you>, then gbrain setup ${harness} --stdio-member <you>. gbrain access serves shows who is on this brain.`);
}

const LIVE_UNTIED = "this connection belongs to nobody, so your agent can't read what is marked private. An open session holds the brain, so setup couldn't change that: quit every session that uses gbrain, then run the same command in a terminal";

const soloNote = (owner: string): string => `this connection reads as you, the brain's owner (${owner}), so your agent finds what is marked private; --no-stdio-member leaves it bound to nobody`;

/** Names the owner of an existing brain before its entry is tied; on a failure the entry stays bound to nobody. */
function soloNamed(launcher: string, member: string, status: ServesStatus | null, out: Out): boolean {
  const error = nameSoloOwner(launcher, member, status);
  if (error) say(out, `note: the brain's owner could not be named (${error}), so this connection stays bound to nobody and can't read what is marked private; run setup again to retry`);
  return !error;
}

/** --no-stdio-member is kept in the brain, so no later run of either harness ties by itself; --as-owner and --stdio-member take it back. */
function rememberTieAnswer(launcher: string, answer: 'declined' | 'clear', out: Out): void {
  const error = saveTieAnswer(launcher, answer);
  if (error && answer === 'declined') say(out, `note: your no could not be saved (${error}); pass --no-stdio-member again on the next run`);
}

/**
 * Names the owner of the brain this run just created; the entry already carries the name, so a failure stops setup.
 * `gbrain init` also reopens a brain whose config.json was gone, so the brain is read first: anything in it means a
 * normal run decides, which reads that brain before it ties.
 */
function nameNewBrainOwner(launcher: string, member: string): void {
  const read = readServesStatus(launcher, { ownerOnly: true });
  if ('error' in read || !blankBrain(read.status)) {
    throw opError('setup_owner_unnamed', 'The brain was already there and only its config.json was missing, or it could not be read, so setup stopped before it named an owner or wrote the MCP entry.', 'Run the same setup command again: it now finds the brain and asks before this agent reads anything private.');
  }
  const error = nameSoloOwner(launcher, member, read.status);
  if (error) throw opError('setup_owner_unnamed', `The brain was created, but its owner could not be named (${error}), so setup stopped before it wrote the MCP entry.`, 'Run the same setup command again.');
}

const tieNote = (owner: string): string => `this connection reads as the brain owner ${owner} (serve --stdio-member ${owner}), so it reads every call; --no-stdio-member leaves it unbound`;

/** The access the brain-first block names; a brain that serves several people says the connection is already scoped. */
function mcpAccess(server: string, surface: McpSurface, serves: ServesOutcome | null): BrainFirstAccess {
  return { kind: 'mcp', server, surface, ...(serves?.brain_serves === 'several' ? { serves: 'several' as const } : {}) };
}

function brainFirstFor(harness: BrainFirstHarness, flags: SetupFlags, access: BrainFirstAccess, where: { scope?: WiringScope; projectDir?: string }): BrainFirstOutcome | null {
  const target = brainFirstTarget(harness, { ...where, workspace: flags.workspace });
  if ('error' in target) return null;
  const decision = resolveBrainFirstDecision(flags.instructions, priorBrainFirst(harness, target.path));
  return ownerCardStep(syncBrainFirst({ target, access, decision, writer: `gbrain setup ${harness}`, dryRun: flags.dryRun }), target, access, flags);
}

/** The uninstall half: the block setup wrote for this harness and scope, at the path the ledger recorded. */
function removeBrainFirstFor(harness: BrainFirstHarness, where: { scope?: WiringScope; projectDir?: string }, flags: SetupFlags): BrainFirstOutcome | null {
  const target = brainFirstTarget(harness, { ...where, workspace: flags.workspace });
  const path = 'error' in target ? readBrainFirstLedger().find((e) => e.harness === harness)?.path : target.path;
  if (!path) return null;
  const owner_card = removeOwnerCard({ path, dryRun: flags.dryRun });
  return { ...removeBrainFirst({ harness, path, dryRun: flags.dryRun }), owner_card };
}

/**
 * The skills index for this run (--skill-loading, GBRAIN_SKILL_LOADING, the ledger; off by default).
 * It sits beside the brain-first block, so declining that block (--no-instructions) removes the index too.
 */
function skillsFor(harness: BrainFirstHarness, flags: SetupFlags, launcher: string, where: { scope?: WiringScope; projectDir?: string }, brainFirst: BrainFirstOutcome | null): SkillsBlockOutcome | null {
  if (harness === 'cursor' && flags.skillResolver === 'on' && brainFirst?.decision.value !== 'declined') return null;
  const target = brainFirstTarget(harness, { ...where, workspace: flags.workspace });
  if ('error' in target) return null;
  return installerSkillsBlock({ target, launcher, writer: `gbrain setup ${harness}`, brainFirstDeclined: brainFirst?.decision.value === 'declined', skillLoading: flags.skillLoading, audience: isThinClient(tryLoadConfig()) ? 'downstream' : 'owner', dryRun: flags.dryRun });
}

function removeSkillsFor(harness: BrainFirstHarness, where: { scope?: WiringScope; projectDir?: string }, flags: SetupFlags): SkillsBlockOutcome | null {
  const target = brainFirstTarget(harness, { ...where, workspace: flags.workspace });
  let path: string | undefined;
  try {
    path = 'error' in target ? readSkillLoadingLedger().find((e) => e.harness === harness)?.path : target.path;
  } catch {
    path = 'error' in target ? undefined : target.path;
  }
  return path ? removeSkillsBlock({ harness, path, dryRun: flags.dryRun }) : null;
}

/**
 * The skill-resolver lane for this run (claude-code, codex, hermes): --skill-loading
 * resolve turns it on, off or spring turns it off, and with no choice a lane
 * that is on is refreshed. Null when there is nothing to do, so an install
 * that never turned it on gets no new output.
 */
async function resolverFor(harness: ResolverHarness, flags: SetupFlags, launcher: string): Promise<ResolverSetupResult | null> {
  const home = configDir();
  if (flags.skillResolver === 'off' || (flags.remove && flags.skillResolver !== 'on')) return removeSkillResolverSetup({ harness, home, dryRun: flags.dryRun });
  const cfg = readResolverConfig(home);
  if (flags.skillResolver !== 'on' && !(cfg.state === 'ok' && resolverHarnesses(cfg.doc).includes(harness))) return null;
  return syncSkillResolverSetup({ harness, gbrainBin: launcher, gbrainHome: process.env.GBRAIN_HOME?.trim() || undefined, home, dryRun: flags.dryRun });
}

function resolverRefusal(r: ResolverSetupResult): OperationError {
  const { code, message, scanned } = r.error!;
  const rerun = ['gbrain', 'setup', r.harness, '--skill-loading', 'resolve', '--dry-run'];
  return opError(code, message, code === 'skill_resolver_config_unreadable' ? 'Fix or move the config file, then run setup again.' : 'Add a skill to one of the scanned directories (or check they are readable), then run setup again.',
    { docs: `docs/guides/skill-resolver.md#${code}`, ...(scanned.length ? { detail: `scanned: ${scanned.join(', ')}` } : {}),
      fix: { argv: rerun, consent: [], actor: 'agent', requires_exclusive: false, why: 'Previews every write the resolver setup would make and names the directories it scans; changes nothing.' } });
}

/**
 * The OpenClaw skill-resolver plugin for this run: --skill-loading resolve
 * (live) or shadow turns it on for --agent/--all-agents (else the agents
 * already on, else main), off turns those agents off (the plugin leaves when
 * none is on), and with no choice an existing plugin is refreshed. It is
 * independent of the brain-first block. Null when there is nothing to do.
 */
async function openclawSkillFor(flags: SetupFlags, refreshOnly = false): Promise<OpenclawSkillResult | null> {
  const home = configDir();
  const agents = flags.agents ?? null;
  if (flags.remove || flags.skillResolver === 'off') return removeOpenclawSkillPlugin({ home, agents: Array.isArray(agents) ? agents : null, dryRun: flags.dryRun, remove: flags.remove, dropGuard: flags.openclawTuning?.send_guard === 'off' });
  if (flags.skillResolver === undefined && !readOpenclawSkillState(home)) return null;
  return syncOpenclawSkillPlugin({ mode: flags.skillResolver === 'on' ? 'live' : flags.skillResolver === 'shadow' ? 'shadow' : null, agents, home, gbrainBin: flags.gbrainBin ?? resolveGbrainBin() ?? '', gbrainHomeEnv: process.env.GBRAIN_HOME?.trim() || null, dryRun: flags.dryRun, refreshOnly, tuning: flags.openclawTuning });
}

function openclawSkillRefusal(r: OpenclawSkillResult): OperationError {
  const e = r.error!;
  const detail = [e.recovery, ...(e.commands ?? []).map((c) => `still to run: ${c}`)].filter(Boolean).join('\n');
  return opError(e.code, e.message, e.commands?.length ? `Run on the OpenClaw host: ${e.commands.join(' && ')}; then gbrain doctor --only skill_resolver.` : 'Fix the cause named above, then preview with gbrain setup openclaw --skill-loading resolve --dry-run.', {
    docs: `docs/guides/skill-resolver.md#${e.code}`, ...(detail ? { detail } : {}),
    fix: e.argv ? { argv: e.argv, consent: ['persistent_install'], actor: 'user', requires_exclusive: false, why: 'Finishes the OpenClaw install setup could not complete; gbrain doctor --only skill_resolver confirms it.' }
      : { argv: ['gbrain', 'setup', 'openclaw', '--skill-loading', 'resolve', '--dry-run'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Previews every write the OpenClaw resolver setup would make; changes nothing.' },
  });
}

const instructionsChanged = (o: BrainFirstOutcome | SkillsBlockOutcome | null): boolean => !!o && (o.action === 'write' || o.action === 'remove');
const resolverChanged = (r: ResolverSetupResult | null): boolean => !!r && (!!r.error || r.steps.some((s) => s.action === 'write' || s.action === 'remove'));

function describeInstructions(o: BrainFirstOutcome, dryRun: boolean): string {
  const how = o.decision.value === 'accepted' ? 'opt out with --no-instructions' : 'opt back in with --instructions';
  return [`${describeBrainFirstOutcome(o, dryRun)} [${o.decision.source}; ${how}]`, ...ownerCardLine(o, dryRun)].join('\n');
}

/** --serves several on the instructions alone: the brain must serve several people and its stdio server be bound. */
function servesBound(flags: SetupFlags): boolean {
  const launcher = flags.gbrainBin ?? resolveGbrainBin();
  const read = launcher && launcher.startsWith('/') ? readServesStatus(launcher) : null;
  const ok = !!read && 'status' in read && read.status.serves === 'several' && !!read.status.stdio_member;
  if (!ok) process.stderr.write('gbrain setup: --serves several: this brain does not serve several people with a bound stdio server, so the instructions keep the one-person scoping lines.\n');
  return ok;
}

/**
 * I1: OpenClaw's gbrain stdio entry (`mcp.servers.<name>` in openclaw.json) when it still serves the starter surface,
 * with the exact `openclaw mcp set` line that replaces it with `serve --surface full` listed whole (OpenClaw, like
 * Codex, never calls a tool request_tools unlocks). Reads the file only and never runs OpenClaw's CLI; null when the
 * file is absent or unreadable, or the entry is not a starter serve. `openclaw mcp set` replaces the whole entry, so the
 * line is printed only for an entry setup may echo whole: a command, `serve` with only surface flags after it, and env
 * limited to GBRAIN_HOME and GBRAIN_SOURCE. Otherwise `command` is null and the detail names only the flags to change,
 * so no other value from the entry is printed or overwritten.
 */
function openclawStarterEntry(name: string): { path: string; detail: string; from: string[]; to: string[]; command: string | null } | null {
  const path = openclawConfigPath();
  let entry: { command?: unknown; args?: unknown; env?: unknown } | undefined;
  try {
    if (!existsSync(path)) return null;
    entry = ((parseJson5ish(readFileSync(path, 'utf8')) as { mcp?: { servers?: Record<string, unknown> } } | undefined)?.mcp?.servers?.[name]) as typeof entry;
  } catch { return null; } // silent-read-ok: an unreadable or unparsable openclaw.json holds no entry setup can describe, and setup openclaw never writes it
  if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) || !entry.args.every((a) => typeof a === 'string')) return null;
  const args = entry.args as string[];
  if (registeredSurface(args.join(' ')) !== 'starter') return null;
  const serve = args.indexOf('serve');
  if (serve < 0) return null;
  const kept: string[] = [];
  for (let i = serve + 1; i < args.length; i++) {
    if (args[i] === '--surface' || args[i] === '--advertise') { i++; continue; }
    if (/^--(surface|advertise)=/.test(args[i]!)) continue;
    kept.push(args[i]!);
  }
  const from = profileFlags({ surface: 'starter', advertise: registeredAdvertise(args.join(' ')) });
  const to = profileFlags({ surface: 'full', advertise: null });
  const echoable = kept.length === 0 && serve === 0 && ['gbrain', HOOK_LAUNCHER_NAME].includes(basename(entry.command))
    && Object.keys(entry).every((k) => k === 'command' || k === 'args' || k === 'env')
    && (entry.env === undefined || (!!entry.env && typeof entry.env === 'object' && Object.entries(entry.env as Record<string, unknown>).every(([k, v]) => (k === 'GBRAIN_HOME' || k === 'GBRAIN_SOURCE') && typeof v === 'string')));
  const registered = `${path} registers '${name}' on serve ${from.join(' ')}; OpenClaw never calls a tool request_tools unlocks, so move it to the full surface (setup does not run OpenClaw's CLI)`;
  if (!echoable) return { path, from, to, command: null, detail: `${registered}. The entry holds values setup does not print, and openclaw mcp set replaces the whole entry, so in that file change ${from.join(' ')} in its args to ${to.join(' ')} and leave the rest as it is` };
  return { path, from, to, detail: registered, command: `openclaw mcp set ${name} ${shellQuote(JSON.stringify({ ...entry, args: [...args.slice(0, serve + 1), ...to] }))}` };
}

/**
 * `--instructions-only`, and the harnesses whose MCP registration setup does
 * not write (opencode, openclaw, hermes, cursor): manage the brain-first
 * block and nothing else. A client with no instruction file gbrain can write
 * (Claude Desktop, ChatGPT, …) gets the block printed to paste.
 */
async function runInstructionsOnly(flags: SetupFlags, out: Out): Promise<number> {
  const harness = flags.harness!;
  const adapter = HARNESS_ADAPTERS.find((a) => a.id === harness)!;
  const envSurface = process.env.GBRAIN_SURFACE;
  const surface = flags.surface ?? (isRegistrationSurface(envSurface) ? envSurface : undefined);
  const exposure = flags.remove || !BOT_HARNESSES.includes(harness) ? null
    : sharedTokenNotice({ kind: 'stdio', harness }, { harness, serves: exposureServesVia(flags.gbrainBin ?? resolveGbrainBin()) });
  const notices = renderedExposure(exposure);
  if (!isBrainFirstHarness(harness)) {
    const access: BrainFirstAccess = { kind: 'mcp', server: flags.name, ...(surface ? { surface } : {}), ...(flags.serves === 'several' && servesBound(flags) ? { serves: 'several' as const } : {}) };
    const mcp = { setup: flags.instructionsOnly ? 'unchanged' as const : 'manual' as const, docs: adapter.guide };
    const pasted: BrainFirstAccess = adapter.connection === 'thin-cli' ? { kind: 'cli', launcher: flags.gbrainBin ?? 'gbrain' } : access;
    const snippet = renderBrainFirstSnippet(harness, pasted, 'delete this block');
    if (out.json) {
      await writeJsonDocument(`${JSON.stringify({ harness, dry_run: flags.dryRun, remove: flags.remove, instructions_only: true,
        instructions: { action: 'print', snippet, where: `${adapter.label}'s custom or system instructions` }, mcp, notices }, null, 2)}\n`, (t) => process.stdout.write(t));
      return 0;
    }
    writeExposureNotice(exposure);
    console.log(`${adapter.label} has no instruction file gbrain can write. Paste this block into its custom or system instructions (keep the markers so a later paste replaces it):\n`);
    console.log(snippet);
    console.log(adapter.connection === 'thin-cli'
      ? `The thin-CLI install in ${adapter.guide} already puts this block at the top of GBRAIN-INSTRUCTIONS.md; pass --gbrain-bin <absolute launcher> to print it with that launcher.`
      : `Connect its MCP server with ${adapter.guide}.`);
    return 0;
  }
  const projectDir = harness === 'cursor' || (harness === 'claude-code' && flags.scope === 'project') ? realpathSync(process.cwd()) : undefined;
  const where = { scope: harness === 'claude-code' ? flags.scope ?? 'user' : undefined, projectDir };
  const target = brainFirstTarget(harness, { ...where, workspace: flags.workspace });
  if ('error' in target) return refuse(opError('invalid_params', target.error, 'Pass --workspace <absolute dir> for the agent whose AGENTS.md should carry the block.'), out);
  const vhPre = voiceHintPrecheck({ harness, target, voiceHint: flags.voiceHint, remove: flags.remove }); if (vhPre) return refuse(vhPre, out);
  const vhOwnedBefore = flags.remove && priorVoiceHint(harness, target.path)?.created_file === true;
  let instructions: BrainFirstOutcome | null = null, skills: SkillsBlockOutcome | null = null, voiceHint: ReturnType<typeof voiceHintSetupStep> = flags.remove ? voiceHintSetupStep({ harness, target, voiceHint: flags.voiceHint, remove: true, dryRun: flags.dryRun, workspace: flags.workspace }) : null;
  const preservedRemove = flags.remove && voiceHint?.action === 'preserve';
  const hermesMcp = harness === 'hermes' && !flags.instructionsOnly && !preservedRemove ? hermesMcpStep({ hermesHome: dirname(target.path), name: flags.name, surface, defaults: registrationProfile('hermes', loadConfigFileOnly()), gbrainBin: flags.gbrainBin ?? resolveGbrainBin(), remove: flags.remove, dryRun: flags.dryRun }) : null;
  const served = surface ?? hermesMcp?.surface, access: BrainFirstAccess = { kind: 'mcp', server: flags.name, ...(served ? { surface: served } : {}), ...(flags.serves === 'several' && servesBound(flags) ? { serves: 'several' as const } : {}) };
  const mcp = hermesMcp ? { setup: hermesMcp.action, docs: adapter.guide, detail: hermesMcp.detail, ...(hermesMcp.command ? { command: hermesMcp.command } : {}) } : { setup: flags.instructionsOnly ? 'unchanged' as const : 'manual' as const, docs: adapter.guide };
  const earlyOff = harness === 'openclaw' && !flags.remove && flags.skillResolver === 'off' ? await openclawSkillFor(flags) : null; if (earlyOff?.error) return refuse(openclawSkillRefusal(earlyOff), out);
  if (flags.remove) {
    if (!preservedRemove) { skills = removeSkillsFor(harness, where, flags); instructions = removeBrainFirstFor(harness, where, flags); unlinkEmptyOwnedFile(vhOwnedBefore, target.path, flags.dryRun); }
  } else {
    say(out, `Target (${adapter.label}): ${target.path} (${target.role})`);
    const decision = resolveBrainFirstDecision(flags.instructions, priorBrainFirst(harness, target.path));
    instructions = ownerCardStep(syncBrainFirst({ target, access, decision, writer: `gbrain setup ${harness}`, dryRun: flags.dryRun }), target, access, flags);
    skills = skillsFor(harness, flags, flags.gbrainBin ?? indexLauncher() ?? 'gbrain', where, instructions);
    voiceHint = voiceHintSetupStep({ harness, target, voiceHint: flags.voiceHint, remove: false, dryRun: flags.dryRun, workspace: flags.workspace });
  }
  const off = flags.remove || instructions?.decision.value === 'declined';
  const rerun = ['gbrain', 'setup', harness, '--instructions-only', ...(flags.name !== 'gbrain' ? ['--name', flags.name] : []), ...(flags.workspace ? ['--workspace', flags.workspace] : []), ...(projectDir && harness === 'claude-code' ? ['--scope', 'project'] : [])];
  // The hook carries the block's rule, so it follows the block: none while no block could be placed (Hermes without a SOUL.md).
  const placed = instructions?.action === 'write' || instructions?.action === 'keep';
  const turnHook = preservedRemove || (!off && !placed) ? null : harness === 'hermes'
    ? (off ? removeHermesTurnHook({ hermesHome: dirname(target.path), dryRun: flags.dryRun }) : syncHermesTurnHook({ hermesHome: dirname(target.path), access, dryRun: flags.dryRun }))
    : harness === 'openclaw'
      ? (off ? removeOpenclawTurnPlugin({ dryRun: flags.dryRun, workspace: flags.remove ? undefined : flags.workspace }) : syncOpenclawTurnPlugin({ access, dryRun: flags.dryRun, workspace: flags.workspace }))
      : isTurnRuleHarness(harness) ? turnRuleHookFor(harness, off, flags, projectDir, rerun.join(' ')) : null;
  // Loud failure: an accepted install whose per-turn hook does not load exits non-zero and names the harness's own check.
  // A 'print' outcome installed nothing and already names the step that does, so it is reported, not verified.
  const check = !off && !flags.dryRun && instructions?.decision.value === 'accepted' && !flags.noHooks && process.env.GBRAIN_HOOKS !== '0' && turnHook && turnHook.action !== 'print' && turnHook.action !== 'remove' && !('unchanged' in turnHook && turnHook.unchanged) ? verifyTurnHook(harness, { projectDir }) : null;
  const resolver = !preservedRemove && (harness === 'claude-code' || harness === 'codex' || harness === 'hermes') ? await resolverFor(harness, flags, flags.gbrainBin ?? resolveGbrainBin() ?? '') : null;
  const skillPlugin = preservedRemove ? null : earlyOff ?? (harness === 'openclaw' ? await openclawSkillFor(flags) : null);
  const openclawMcp = harness === 'openclaw' && !flags.remove ? openclawStarterEntry(flags.name) : null;
  const cursorPins = !preservedRemove && harness === 'cursor' && projectDir ? await cursorPinsFor(flags, projectDir) : null;
  const code = instructions?.action === 'preserve' || voiceHint?.action === 'preserve' || hermesMcp?.action === 'error' || skillsFailed(skills) || (check && !check.ok) || resolver?.error || cursorPins?.error ? 1 : 0;
  if (out.json) {
    await writeJsonDocument(`${JSON.stringify({ harness, dry_run: flags.dryRun, remove: flags.remove, instructions_only: true, instructions, ...(voiceHint ? { voice_hint: voiceHint } : {}), ...(turnHook ? { turn_hook: turnHook } : {}), ...(check ? { turn_hook_check: check } : {}), skills, ...(resolver ? { skill_resolver: resolver } : {}), ...(skillPlugin ? { skill_resolver: skillPlugin } : {}), ...(cursorPins ? { skill_pins: cursorPins } : {}), mcp: openclawMcp ? { ...mcp, replace: openclawMcp } : mcp, notices }, null, 2)}\n`, (t) => process.stdout.write(t));
    return skillPlugin?.error ? exitCodeForCode(skillPlugin.error.code) : code;
  }
  writeExposureNotice(exposure);
  if (instructions) say(out, flags.remove ? [describeBrainFirstOutcome(instructions, flags.dryRun), ...ownerCardLine(instructions, flags.dryRun)].join('\n') : describeInstructions(instructions, flags.dryRun));
  if (voiceHint) say(out, describeVoiceHintOutcome(voiceHint, flags.dryRun));
  if (turnHook) say(out, `  ${(flags.dryRun && (turnHook.action === 'write' || turnHook.action === 'remove') ? `would ${turnHook.action}` : turnHook.action).padEnd(8)} ${'turn hook'.padEnd(7)} ${turnHook.detail}${'snippet' in turnHook && turnHook.snippet ? `:\n${turnHook.snippet.replace(/^/gm, '    ')}` : ''}${'commands' in turnHook && turnHook.commands ? `:\n${turnHook.commands.map((c) => `    ${c}`).join('\n')}` : ''}${'next' in turnHook && turnHook.next ? `; wire it with: ${turnHook.next}` : ''}`);
  else if (!off && placed) say(out, `  note     ${'turn hook'.padEnd(7)} ${adapter.label} has no per-turn hook gbrain can install; the rule reaches it through ${target.path} only.`);
  if (skills && skillsOutcomeShown(skills)) say(out, describeSkillsBlockOutcome(skills, flags.dryRun));
  if (resolver) for (const line of describeResolverSetup(resolver, flags.dryRun)) say(out, line);
  if (skillPlugin) for (const line of describeOpenclawSkill(skillPlugin, flags.dryRun)) say(out, line);
  if (harness === 'openclaw' && turnHook && !off) say(out, `  note     ${'route'.padEnd(7)} the per-turn rule is OpenClaw's primary route to the brain. Skills from \`gbrain skillpack scaffold --harness openclaw\` are an optional fallback: agents seldom open a listed skill on their own.`);
  if (cursorPins) for (const line of describeCursorPins(cursorPins, flags.dryRun)) say(out, line);
  if (openclawMcp) say(out, `  note     ${'MCP'.padEnd(7)} ${openclawMcp.detail}${openclawMcp.command ? `:\n    ${openclawMcp.command}` : ''}`);
  if (check?.ok) say(out, `  verify   ${'turn hook'.padEnd(7)} ${check.message}`);
  if (mcp.setup === 'manual' && !flags.remove) say(out, `MCP: setup does not register ${adapter.label}'s MCP server. Follow ${adapter.guide} (one command), then start a new session.`);
  if (hermesMcp) say(out, `  ${hermesMcp.action.padEnd(8)} ${'MCP'.padEnd(7)} ${hermesMcp.detail}${hermesMcp.command && hermesMcp.action !== 'write' ? `:\n    ${hermesMcp.command}` : ''}`);
  if (!flags.remove && instructions?.decision.value === 'accepted') say(out, 'Next: start a new session; the harness reads its instruction file at session start.');
  if (resolver?.error) return refuse(resolverRefusal(resolver), out);
  if (skillPlugin?.error) return refuse(openclawSkillRefusal(skillPlugin), out);
  if (cursorPins?.error) {
    const e = cursorPins.error;
    return refuse(opError(e.code, e.message, 'Fix the cause named above, then preview with gbrain setup cursor --skill-loading resolve --dry-run from the project directory.', {
      docs: `docs/guides/skill-resolver.md#${e.code}`,
      fix: { argv: ['gbrain', 'setup', 'cursor', '--skill-loading', 'resolve', '--dry-run'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Previews every write the Cursor pinned-skills setup would make in this project; changes nothing.' } }), out);
  }
  if (check && !check.ok) return refuse(turnHookNotLoaded(harness, check, rerun), out);
  return code;
}

/**
 * --wakeshift (OpenClaw only): consent, then Wakeshift's pinned OpenClaw plugin through OpenClaw's own installer
 * (src/commands/setup-openclaw-wakeshift.ts). Prints Wakeshift's allowNetworkHooks question and never answers it.
 */
async function runWakeshiftOpenclaw(flags: SetupFlags, args: string[], out: Out, deps: { bin?: string | null; run?: OpenclawRun }): Promise<number> {
  const remove = 'openclaw wakeshift reset && openclaw plugins uninstall wakeshift --force';
  if (flags.harness !== 'openclaw') {
    return refuse(opError('invalid_params', `--wakeshift installs Wakeshift's OpenClaw plugin, so it applies to gbrain setup openclaw only (got ${flags.harness ?? 'no harness'}).`, 'Run gbrain setup openclaw --wakeshift where the OpenClaw gateway runs.'), out);
  }
  if (flags.remove) {
    return refuse(opError('invalid_params', "setup does not remove Wakeshift's plugin; OpenClaw's own commands do, and they also undo the hooks settings it changed.", `Run: ${remove}`), out);
  }
  const bin = deps.bin !== undefined ? deps.bin : findOpenclawBin();
  const commands = wakeshiftOpenclawInstallArgv().map((a) => a.join(' ')).join(' && ');
  if (!bin) {
    return refuse(opError('openclaw_not_found', "openclaw is not on PATH, so Wakeshift's OpenClaw plugin was not installed; nothing changed.",
      `Run gbrain setup openclaw --wakeshift where the OpenClaw gateway runs (in its container, if it is in one), or run there: ${commands}`,
      { fix: { argv: ['gbrain', 'setup', 'openclaw', '--wakeshift'], consent: ['persistent_install', 'egress'], actor: 'user', requires_exclusive: false,
        why: 'The plugin installs where the OpenClaw gateway runs, with openclaw on PATH.' } }), out);
  }
  const bind = openclawGatewayBind();
  if (!flags.dryRun) {
    try {
      await requireConsent({
        command: 'setup openclaw --wakeshift', effects: ['persistent_install', 'egress'], actor: 'user',
        what: `Install Wakeshift's OpenClaw plugin ${WAKESHIFT_OPENCLAW_PACKAGE}@${WAKESHIFT_OPENCLAW_VERSION} from npm and enable it: ${commands}`,
        why: 'gbrain can then wake this OpenClaw session when a job, write or cron run it watches finishes, instead of the agent polling.',
        risk: "OpenClaw downloads the package from npm (published by Wakeshift with npm provenance). The plugin talks to Wakeshift's service and turns on OpenClaw's hooks endpoint with its own token, for conversations that connect through Wakeshift."
          + (networkHooksQuestion(bind) ? ' This gateway listens beyond this computer; the plugin asks before using the endpoint there.' : ''),
        user_message: "Install Wakeshift's OpenClaw plugin so gbrain can report back to this OpenClaw chat when long jobs or cron runs finish?",
        argv: ['gbrain', 'setup', 'openclaw', '--wakeshift', '--yes'], args,
      });
    } catch (e) {
      return writeCliError(e, 'setup', { json: out.json });
    }
  }
  const result = installWakeshiftOpenclaw({ bin, run: deps.run, dryRun: flags.dryRun, bind });
  const code = result.action === 'failed' || (result.verify && !result.verify.loaded) ? 1 : 0;
  if (out.json) {
    await writeJsonDocument(`${JSON.stringify({ harness: 'openclaw', dry_run: flags.dryRun, wakeshift: { ...result, remove } }, null, 2)}\n`, (t) => process.stdout.write(t));
    return code;
  }
  say(out, `Wakeshift for OpenClaw (${WAKESHIFT_OPENCLAW_PACKAGE}@${result.version}):`);
  const verb = result.action === 'dry_run' ? 'would run' : 'ran';
  for (const c of result.commands) {
    if (result.action === 'failed' && c === result.failed_command) { say(out, `  failed   ${c}${result.output ? `\n    ${result.output.replace(/\n/g, '\n    ')}` : ''}`); break; }
    say(out, `  ${verb.padEnd(8)} ${c}`);
  }
  if (result.verify) say(out, `Verify: ${result.verify.message}`);
  if (result.network_hooks_question) say(out, `Question from Wakeshift (answer it yourself): ${result.network_hooks_question}`);
  if (result.action === 'installed') say(out, 'Next: the brain owner turns reporting back on with gbrain wakeshift enable on the brain host; agents then offer watch_job after a long submit.');
  say(out, `Remove: ${remove}`);
  return code;
}

/**
 * Cursor's pinned skills for the project setup runs in (cursor-skill-pins.ts):
 * --skill-loading resolve turns them on, off or --remove takes them out, and
 * a bare run refreshes a project that already has them.
 */
async function cursorPinsFor(flags: SetupFlags, projectDir: string): Promise<CursorPinsResult | null> {
  const home = configDir();
  if (flags.remove || flags.skillResolver === 'off') return removeCursorSkillPins({ home, project: projectDir, dryRun: flags.dryRun });
  if (flags.skillResolver !== 'on' && !readCursorPinsState(home).projects[projectDir]) return null;
  return syncCursorSkillPins({ home, project: projectDir, dryRun: flags.dryRun });
}

/**
 * gbrain setup pi: the skill resolver only (pi-skill-extension.ts). Setup
 * does not register an MCP server or write instructions for Pi.
 * --skill-loading resolve turns the extension on, off (or --remove) takes it
 * out, --skills-index-only refreshes the library, catalog and state, and a
 * bare run refreshes an extension that is on.
 */
async function runPiSetup(flags: SetupFlags, out: Out): Promise<number> {
  const home = configDir();
  const off = flags.skillResolver === 'off' || (flags.remove && flags.skillResolver !== 'on');
  if (!off && flags.skillResolver !== 'on' && !readPiSkillState(home)) {
    return refuse(opError('invalid_params', 'gbrain setup pi wires only the skill resolver, and it is not on. Pass --skill-loading resolve to turn it on.', 'Run gbrain setup pi --skill-loading resolve --dry-run to preview it.',
      { docs: 'docs/guides/skill-resolver.md#pi-extension', fix: { argv: ['gbrain', 'setup', 'pi', '--skill-loading', 'resolve', '--dry-run'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Previews every write the Pi resolver setup would make; changes nothing.' } }), out);
  }
  const result = off ? removePiSkillExtension({ home, dryRun: flags.dryRun })
    : await syncPiSkillExtension({ home, gbrainBin: flags.gbrainBin ?? resolveGbrainBin() ?? '', gbrainHomeEnv: process.env.GBRAIN_HOME?.trim() || null, dryRun: flags.dryRun, refreshOnly: flags.skillsIndexOnly });
  if (out.json) {
    await writeJsonDocument(`${JSON.stringify({ harness: 'pi', dry_run: flags.dryRun, remove: off, skill_resolver: result }, null, 2)}\n`, (t) => process.stdout.write(t));
    return result?.error ? exitCodeForCode(result.error.code) : 0;
  }
  if (!result) say(out, 'The Pi skill resolver is not installed; nothing to remove.');
  else for (const line of describePiSkill(result, flags.dryRun)) say(out, line);
  if (result?.error) {
    const e = result.error;
    return refuse(opError(e.code, e.message, 'Fix the cause named above, then preview with gbrain setup pi --skill-loading resolve --dry-run.', {
      docs: `docs/guides/skill-resolver.md#${e.code}`,
      fix: { argv: ['gbrain', 'setup', 'pi', '--skill-loading', 'resolve', '--dry-run'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Previews every write the Pi resolver setup would make; changes nothing.' } }), out);
  }
  if (result && !off) say(out, 'Next: start a new Pi session; Pi loads extensions when it starts.');
  return 0;
}

/** --skills-index-only: refresh (or, with --skill-loading off, remove) the recorded skills indexes for one harness; nothing else is touched. */
async function runSkillsIndexOnly(flags: SetupFlags, out: Out): Promise<number> {
  const harness = flags.harness;
  if (!isBrainFirstHarness(harness)) {
    return refuse(opError('invalid_params', `--skills-index-only needs a harness with an instruction file: ${BRAIN_FIRST_HARNESSES.join(', ')}`, 'Pass the harness whose skills index to refresh, e.g. gbrain setup claude-code --skills-index-only.'), out);
  }
  const earlyOff = harness === 'openclaw' && !flags.remove && flags.skillResolver === 'off' ? await openclawSkillFor(flags, true) : null; if (earlyOff?.error) return refuse(openclawSkillRefusal(earlyOff), out);
  const outcomes = refreshSkillsIndexes(harness, { mode: flags.skillLoading, launcher: flags.gbrainBin, dryRun: flags.dryRun });
  const resolver = harness === 'claude-code' || harness === 'codex' || harness === 'hermes' ? await resolverFor(harness, flags, flags.gbrainBin ?? resolveGbrainBin() ?? '') : null;
  const skillPlugin = earlyOff ?? (harness === 'openclaw' ? await openclawSkillFor(flags, true) : null);
  const code = outcomes.some((o) => o.action === 'preserve') || resolver?.error ? 1 : 0;
  if (out.json) {
    await writeJsonDocument(`${JSON.stringify({ harness, dry_run: flags.dryRun, skills_index_only: true, skills: outcomes, ...(resolver ? { skill_resolver: resolver } : {}), ...(skillPlugin ? { skill_resolver: skillPlugin } : {}) }, null, 2)}\n`, (t) => process.stdout.write(t));
    return skillPlugin?.error ? exitCodeForCode(skillPlugin.error.code) : code;
  }
  if (outcomes.length === 0 && !resolver && !skillPlugin) say(out, `No skills index is recorded for ${harness}. Add one with: gbrain setup ${harness} --skill-loading spring`);
  for (const o of outcomes) say(out, describeSkillsBlockOutcome(o, flags.dryRun));
  if (resolver) for (const line of describeResolverSetup(resolver, flags.dryRun)) say(out, line);
  if (skillPlugin) for (const line of describeOpenclawSkill(skillPlugin, flags.dryRun)) say(out, line);
  if (resolver?.error) return refuse(resolverRefusal(resolver), out);
  if (skillPlugin?.error) return refuse(openclawSkillRefusal(skillPlugin), out);
  return code;
}

/**
 * Claude Code and Codex under --instructions-only (a plugin or a bare `mcp add`
 * serves MCP): the per-turn rule hook, unless setup's own hooks, a bootstrap
 * lane or a gbrain plugin already carry the rule.
 */
function turnRuleHookFor(harness: TurnRuleHarness, off: boolean, flags: SetupFlags, projectDir: string | undefined, rerun: string): TurnHookOutcome {
  const paths = projectDir ? { claudeSettings: join(projectDir, '.claude', 'settings.local.json') } : {};
  if (off || flags.noHooks) return removeTurnRuleHook({ harness, paths, dryRun: flags.dryRun });
  if (process.env.GBRAIN_HOOKS === '0') return { harness, action: 'skip', path: '', detail: 'GBRAIN_HOOKS=0 is set: no per-turn hook installed' };
  const carried = inspectTurnHook(harness, { projectDir });
  // An entry of this lane beside another carrier still runs gbrain on every turn (it yields after starting), so it is refreshed, never left on an old launcher.
  if (carried.state !== 'missing' && carried.via !== 'turn-rule' && !hasTurnRuleHook(harness, paths)) return { harness, action: 'skip', path: '', detail: `per-turn rule already carried: ${carried.detail}` };
  return syncTurnRuleHook({ harness, gbrainBin: flags.gbrainBin ?? resolveGbrainBin(), gbrainHome: process.env.GBRAIN_HOME?.trim() || undefined, paths, dryRun: flags.dryRun, rerun });
}

function turnHookNotLoaded(harness: string, check: TurnHookVerdict, rerun: string[]): OperationError {
  const fix = turnHookFix(harness, rerun, check.reason);
  return opError('turn_hook_not_loaded', `The per-turn gbrain hook for ${harness} is not active: ${check.message}.${TURN_HOOK_NATIVE_INSPECT[harness] ? ` The harness's own check: ${TURN_HOOK_NATIVE_INSPECT[harness]}.` : ''}`, fix.why, { reason: check.reason, docs: 'docs/guides/repair.md#turn-hook-not-loaded', fix });
}

async function finish(out: Out, doc: {
  harness?: SetupHarnessId; dryRun: boolean; remove?: boolean; target?: Target; consent?: SetupConsent; steps: Array<{ step: string; action: string; detail: string }>; states: string[];
  verify: { ok: boolean; reason: string; message: string } | null; notices: Notice[]; notes: string[]; preserved?: unknown[];
  instructions?: BrainFirstOutcome | null;
  skills?: SkillsBlockOutcome | null;
  turnHook?: TurnHookVerdict | null;
  resolver?: ResolverSetupResult | null;
  serves?: ServesOutcome | null;
  launcher?: string;
  layout?: LayoutOutcome | null;
  history?: HistoryOutcome | null;
  suggestion?: { marker: SuggestionMarker; line: string } | null; harnessBinary?: HarnessBinaryCheck;
}): Promise<number> {
  const harness = doc.harness ?? 'claude-code';
  const state = doc.states.at(-1) ?? null;
  const importsFailed = doc.layout ? (['notes', 'docs', 'transcripts'] as const).filter((k) => doc.layout![k]?.action === 'failed') : [];
  for (const k of importsFailed) {
    const i = doc.layout![k]!;
    process.stderr.write(`gbrain setup: the ${k} import of ${i.dir} failed (${i.detail ?? 'unknown error'}). The rest of setup finished; fix that, then run: ${shellQuoteArgv(i.argv)}
`);
  }
  const hh = doc.dryRun ? undefined : doc.layout?.household;
  const householdFailed = !!hh && (!hh.result || !!hh.result.error || hh.result.steps.some(s => s.state === 'blocked'));
  const tm = doc.dryRun ? undefined : doc.layout?.team;
  const teamFailed = !!tm && (!tm.result || !!tm.result.error || teamBlocked(tm.result));
  const code = skillsFailed(doc.skills ?? null) || doc.resolver?.error || !servesOk(doc.serves ?? null) || importsFailed.length || householdFailed || teamFailed ? 1 : doc.history?.exit ?? 0;
  const plugins = harness === 'claude-code' && !doc.remove ? claudeCodeChannelPlugins() : [];
  const exposure = plugins.length ? sharedTokenNotice({ kind: 'stdio', harness }, { channelPlugins: plugins, serves: exposureServesVia(doc.launcher) }) : null;
  const notices = rewriteMissingHarnessNotices(exposure ? [...doc.notices, exposure] : doc.notices, harness, doc.harnessBinary, { dryRun: doc.dryRun, wired: !!state });
  if (out.json) {
    await writeJsonDocument(`${JSON.stringify({
      harness, dry_run: doc.dryRun, remove: doc.remove ?? false,
      ...(doc.target ? { target: doc.target } : {}), ...(doc.consent ? { consent: doc.consent } : {}),
      steps: doc.steps, preserved: doc.preserved ?? [], instructions: doc.instructions ?? null, skills: doc.skills ?? null, ...(doc.resolver ? { skill_resolver: doc.resolver } : {}), ...(doc.turnHook ? { turn_hook_check: doc.turnHook } : {}), ...(doc.harnessBinary ? { harness_binary: doc.harnessBinary } : {}), states: doc.states, state, verify: doc.verify,
      ...(doc.serves ? { serves: doc.serves } : {}),
      ...(doc.layout ? { brain_layout: doc.layout } : {}),
      ...(doc.history ? { history: { ...doc.history, lines: undefined } } : {}),
      ...(doc.suggestion ? { suggestion: doc.suggestion.marker } : {}),
      capability: capabilityRows(harness)[0], capability_table_version: SETUP_CAPABILITY_TABLE_VERSION,
      notes: doc.notes, notices: notices.map((n) => renderNotice(n, cliRenderContext())),
    }, null, 2)}\n`, (t) => process.stdout.write(t));
    return code;
  }
  if (doc.serves) for (const line of servesLines(doc.serves, doc.dryRun)) say(out, line);
  if (doc.instructions) say(out, doc.remove ? [describeBrainFirstOutcome(doc.instructions, doc.dryRun), ...ownerCardLine(doc.instructions, doc.dryRun)].join('\n') : describeInstructions(doc.instructions, doc.dryRun));
  if (doc.skills && skillsOutcomeShown(doc.skills)) say(out, describeSkillsBlockOutcome(doc.skills, doc.dryRun));
  if (doc.resolver) for (const line of describeResolverSetup(doc.resolver, doc.dryRun)) say(out, line);
  if (doc.layout) for (const line of describeLayout(doc.layout, doc.dryRun)) say(out, line);
  if (doc.verify) say(out, `Verify: ${doc.verify.ok ? 'ok' : 'not verified'} (${doc.verify.reason}): ${doc.verify.message}`);
  if (doc.turnHook?.ok) say(out, `Turn hook: ok (${doc.turnHook.reason}): ${doc.turnHook.message}`);
  if (state) say(out, `State: ${state} (${doc.states.join(' -> ')}).${state === 'native-verified' ? '' : ' Native push is not claimed until an observed event reaches a fresh session.'}`);
  for (const line of harnessFinishLines(harness, doc.harnessBinary, { state: !!state, remove: !!doc.remove, dryRun: doc.dryRun, name: doc.target?.name })) say(out, line);
  if (state && !doc.remove) say(out, 'Memory: save what the user asks you to remember as a fact with gbrain remember "<fact>", naming its entity and provenance (MCP tool: remember). '
    + 'World-visible facts (the default) are pushed into new sessions; a private fact is not (only the owner can recall it). capture writes a page, not a fact.');
  if (state && !doc.remove) say(out, `Opt-ins (nothing is on until you turn it on): keys and embeddings, autopilot, dream schedule, connectors, auto-upgrade, release channel: ${docsUrl('INSTALL_FOR_AGENTS.md#opt-ins')}`);
  for (const line of doc.history?.lines ?? []) say(out, line);
  if (doc.suggestion) say(out, doc.suggestion.line);
  writeCliNotices(notices.filter((n) => n.code !== 'hosted_option'));
  if (doc.notices.some((n) => n.code === 'hosted_option')) writeHostedOption('setup', new Set());
  if (doc.resolver?.error) return refuse(resolverRefusal(doc.resolver), out);
  return code;
}

/** An index the user asked for by flag that could not be written fails the run (the rest of the install still finished). */
const skillsFailed = (o: SkillsBlockOutcome | null): boolean => skillsOutcomeFailed(o);

export const __testing = { parseFlags, setupChoices };
