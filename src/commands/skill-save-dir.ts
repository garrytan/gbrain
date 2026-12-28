/**
 * Where an agent saves a new skill (gskills G5): one answer for skill-creator,
 * skillify and `gbrain skills save-dir`. Engine-free: reads the environment,
 * the file-plane config and the disk, never a brain. Lookup never creates a
 * directory. Order: --skills-dir; GBRAIN_SKILLS_DIR; an OpenClaw agent's
 * workspace (--agent) or OPENCLAW_WORKSPACE; the nearest project skills/ folder
 * with an index file; ~/.openclaw/workspace (skipped when another harness runs);
 * the gbrain repo; `skills.save_dir`; the running harness's user folder.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { opError, OperationError } from '../core/ops/contract.ts';
import { findRepoRoot, isGbrainRepoRoot, resolveWorkspaceSkillsDir } from '../core/repo-root.ts';
import { findResolverFile } from '../core/resolver-filenames.ts';
import { isPathContained } from '../core/path-confine.ts';
import { hookSessionCwd } from '../core/session-cwd.ts';
import { assertManagedFilesystemWrite } from '../core/persistence/filesystem-guard.ts';
import { readResolverConfig } from '../core/setup/skill-resolver-config.ts';
import { resolverHome } from '../core/skills/resolver/paths.ts';

export const SAVE_HARNESSES = ['claude-code', 'codex', 'openclaw'] as const;
export type SaveHarness = (typeof SAVE_HARNESSES)[number];
export type SaveScope = 'explicit' | 'openclaw_workspace' | 'project' | 'gbrain_repo' | 'configured' | 'harness_user';

export interface SaveDirAnswer {
  schema_version: 1;
  dir: string;
  source: string;
  scope: SaveScope;
  harness: SaveHarness | null;
  agent: string | null;
  loaded_by: string[];
  /** Index files (RESOLVER.md, manifest.json) and a repo test stub belong to a project layout, never to a harness's own folder. */
  project_layout: boolean;
}

export interface SaveDirInput {
  skillsDir?: string;
  harness?: SaveHarness | null;
  agent?: string;
  /** skillify scaffold: a walk-up skills/ also counts when only its parent has AGENTS.md (today's scaffold answer). */
  scaffold?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/** The running harness from its environment markers (as detectHarness reads them), engine-free. */
export function detectSaveHarness(env: NodeJS.ProcessEnv = process.env): SaveHarness | null {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude-code';
  if (env.CODEX_HOME || env.CODEX_SANDBOX || env.CODEX_CI) return 'codex';
  return null;
}

/** The path made absolute, with its nearest existing ancestor realpathed and the missing segments kept. */
export function realpathAsFarAsExists(path: string): string {
  const missing: string[] = [];
  let cur = resolve(path);
  for (;;) {
    try { return join(realpathSync(cur), ...missing.reverse()); } catch { /* not there yet */ }
    const parent = dirname(cur);
    if (parent === cur) return join(cur, ...missing.reverse());
    missing.push(basename(cur));
    cur = parent;
  }
}

const homeOf = (env: NodeJS.ProcessEnv) => env.HOME || homedir();

function harnessUserDir(harness: SaveHarness, env: NodeJS.ProcessEnv): string | null {
  if (harness === 'claude-code') return join(env.CLAUDE_CONFIG_DIR?.trim() || join(homeOf(env), '.claude'), 'skills');
  if (harness === 'codex') return join(homeOf(env), '.agents', 'skills');
  return null;
}

/** Harness homes whose instruction files (CODEX_HOME/AGENTS.md, ~/.claude/CLAUDE.md) a save never edits. */
function harnessHomes(env: NodeJS.ProcessEnv): string[] {
  const home = homeOf(env);
  return [env.CLAUDE_CONFIG_DIR?.trim(), join(home, '.claude'), env.CODEX_HOME?.trim(), join(home, '.codex'), join(home, '.agents')]
    .filter((p): p is string => !!p).map(realpathAsFarAsExists);
}

function loadedBy(dir: string, scope: SaveScope, env: NodeJS.ProcessEnv): string[] {
  if (scope === 'openclaw_workspace') return ['openclaw'];
  const same = (p: string | null) => !!p && realpathAsFarAsExists(p) === dir;
  if (same(harnessUserDir('claude-code', env)) || same(join(homeOf(env), '.claude', 'skills'))) return ['claude-code'];
  if (same(join(homeOf(env), '.agents', 'skills'))) return ['codex', 'openclaw', 'pi'];
  return [];
}

/** A configured folder must be absolute; a relative value is refused rather than guessed. */
function configuredSaveDir(env: NodeJS.ProcessEnv): string | null {
  const read = readResolverConfig(resolverHome(env));
  if (read.state !== 'ok') return null;
  const v = (read.doc.skills as { save_dir?: unknown } | undefined)?.save_dir;
  if (typeof v !== 'string' || !v.trim()) return null;
  if (!isAbsolute(v.trim())) {
    throw opError('skill_save_dir_invalid', `skills.save_dir in ${read.path} is "${v.trim()}", which is not an absolute path; nothing was chosen.`,
      'Set it to an absolute folder with gbrain config set skills.save_dir <absolute folder>.');
  }
  return v.trim();
}

/** Nearest skills/ above cwd that holds RESOLVER.md or AGENTS.md itself, or whose parent holds RESOLVER.md (or, for scaffold, AGENTS.md). */
function projectSkillsDir(cwd: string, scaffold: boolean): string | null {
  let dir = resolve(cwd);
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, 'skills');
    const indexed = !!findResolverFile(candidate) || existsSync(join(dir, 'RESOLVER.md')) || (scaffold && !!findResolverFile(dir));
    if (indexed && isDir(candidate) && isPathContained(candidate, dir)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

function fixAction(argv: string[], why: string) {
  return { argv, consent: [], actor: 'agent' as const, requires_exclusive: false, why, inputs: [{ name: 'folder', how: 'The absolute folder the skill should be saved in.' }] };
}

async function openclawAgentSkillsDir(agent: string): Promise<string> {
  const { openclawRoster, openclawAgentWorkspace } = await import('../core/setup/openclaw-skill-plugin.ts');
  const { openclawConfigPath } = await import('../core/setup/brain-first.ts');
  const roster = openclawRoster();
  const suggestion = 'Pass the agent\'s skills folder with --skills-dir <agent workspace>/skills.';
  if (roster.length === 0 && agent !== 'main') {
    throw opError('skill_save_agent_unresolved', `OpenClaw's agent list in ${openclawConfigPath()} is missing, empty or unreadable, so the workspace of agent "${agent}" is unknown; nothing was chosen.`, suggestion, { reason: 'roster_unreadable' });
  }
  if (roster.length > 0 && !roster.some((r) => r.id === agent)) {
    throw opError('skill_save_agent_unknown', `OpenClaw has no agent "${agent}" (agents: ${roster.map((r) => r.id).join(', ')}); nothing was chosen.`,
      'Pass one of the listed agent ids with --agent, or the folder itself with --skills-dir.');
  }
  const ws = openclawAgentWorkspace(agent, roster);
  if (!ws || !isDir(ws)) {
    throw opError('skill_save_agent_unresolved', `The workspace of OpenClaw agent "${agent}" (${ws ?? 'unknown'}) does not exist; nothing was chosen.`, suggestion, { reason: 'workspace_missing' });
  }
  return join(ws, 'skills');
}

export class SaveDirUnresolved extends Error {
  constructor(readonly error: OperationError, readonly harness: SaveHarness | null, readonly checked: string[]) { super(error.message); }
}

/**
 * Throws an OperationError (skill_save_dir_managed, skill_save_dir_invalid, skill_save_agent_unknown,
 * skill_save_agent_unresolved, or a usage skill_save_dir_unresolved) or SaveDirUnresolved when no tier answers.
 */
export async function resolveSkillSaveDir(input: SaveDirInput = {}): Promise<SaveDirAnswer> {
  const env = input.env ?? process.env;
  const cwd = input.cwd ?? hookSessionCwd();
  const harness = input.harness === undefined ? detectSaveHarness(env) : input.harness;
  const agent = input.agent ?? null;
  const answer = (raw: string, source: string, scope: SaveScope): SaveDirAnswer => {
    const dir = realpathAsFarAsExists(raw);
    if (scope === 'explicit') {
      let configured: string | null = null;
      try { configured = configuredSaveDir(env); } catch { /* an invalid skills.save_dir never matches */ }
      if (configured && realpathAsFarAsExists(configured) === dir) scope = 'configured';
    }
    try { assertManagedFilesystemWrite(dir); } catch (e) {
      if (e instanceof OperationError && e.code === 'writer_coordinator_required') {
        throw opError('skill_save_dir_managed', `${dir} is inside a managed brain checkout, which only the brain's writer changes; nothing was written.`,
          'Publish the skill through the managed route (docs/guides/shared-brain-skills.md), or save it in another folder with --skills-dir.');
      }
      throw e;
    }
    const homes = harnessHomes(env);
    const project = !homes.includes(dir) && !homes.includes(dirname(dir)) && (scope === 'project' || scope === 'gbrain_repo' || scope === 'openclaw_workspace'
      || (scope === 'explicit' && (!!findResolverFile(dir) || !!findResolverFile(dirname(dir))) && loadedBy(dir, scope, env).length === 0));
    return { schema_version: 1, dir, source, scope, harness, agent, loaded_by: loadedBy(dir, scope, env), project_layout: project };
  };

  if (input.skillsDir) return answer(isAbsolute(input.skillsDir) ? input.skillsDir : resolve(cwd, input.skillsDir), 'flag', 'explicit');
  if (env.GBRAIN_SKILLS_DIR) {
    const explicit = isAbsolute(env.GBRAIN_SKILLS_DIR) ? env.GBRAIN_SKILLS_DIR : resolve(cwd, env.GBRAIN_SKILLS_DIR);
    if (findResolverFile(explicit)) return answer(explicit, 'env_explicit', 'explicit');
  }
  if (agent !== null) {
    if (harness !== 'openclaw') throw opError('skill_save_dir_unresolved', '--agent names an OpenClaw agent, so it needs --harness openclaw.', 'Add --harness openclaw, or drop --agent.', { reason: 'usage' });
    return answer(await openclawAgentSkillsDir(agent), 'openclaw_agent', 'openclaw_workspace');
  }
  if (env.OPENCLAW_WORKSPACE) {
    const ws = isAbsolute(env.OPENCLAW_WORKSPACE) ? env.OPENCLAW_WORKSPACE : resolve(cwd, env.OPENCLAW_WORKSPACE);
    const hit = resolveWorkspaceSkillsDir(ws, 'openclaw_workspace_env', 'openclaw_workspace_env_root');
    if (hit?.dir) return answer(hit.dir, hit.source!, 'openclaw_workspace');
  }
  const project = projectSkillsDir(cwd, input.scaffold === true);
  if (project) return answer(project, 'cwd_walk_up', isGbrainRepoRoot(dirname(project)) ? 'gbrain_repo' : 'project');
  const otherHarness = !!harness && harness !== 'openclaw';
  if (!otherHarness && env.HOME) {
    const hit = resolveWorkspaceSkillsDir(join(env.HOME, '.openclaw', 'workspace'), 'openclaw_workspace_home', 'openclaw_workspace_home_root');
    if (hit?.dir) return answer(hit.dir, hit.source!, 'openclaw_workspace');
  }
  const repo = findRepoRoot(cwd);
  if (repo && isGbrainRepoRoot(repo) && isPathContained(join(repo, 'skills'), repo)) return answer(join(repo, 'skills'), 'repo_root', 'gbrain_repo');
  const configured = configuredSaveDir(env);
  if (configured) return answer(configured, 'config', 'configured');
  const user = harness ? harnessUserDir(harness, env) : null;
  if (user) return answer(user, 'harness_user', 'harness_user');

  const checked = ['--skills-dir', 'GBRAIN_SKILLS_DIR', 'OPENCLAW_WORKSPACE', 'project skills/ with an index file',
    ...(otherHarness ? [] : ['~/.openclaw/workspace']), 'gbrain repo', 'skills.save_dir',
    harness ? `${harness} user skills folder` : 'harness user skills folder (no harness detected)'];
  const e = opError('skill_save_dir_unresolved', `No folder to save a skill in (${harness ? `harness ${harness}` : 'no harness detected'}); checked ${checked.join(', ')}.`,
    'Name the folder with --skills-dir <folder>, or set one for every save with gbrain config set skills.save_dir <absolute folder>.',
    { fix: fixAction(['gbrain', 'skills', 'save-dir', '--skills-dir', '<folder>'], 'Names the folder for this save.') });
  throw new SaveDirUnresolved(e, harness, checked);
}
