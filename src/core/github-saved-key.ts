/**
 * Which token a GitHub source reads with. A GitHub App or a token variable the source names keeps doing what it did. A
 * source on the default `GH_TOKEN` may use the GitHub key saved in the credential vault when that variable is empty, but
 * only after its owner said yes for that source, having seen the repositories it would read. The yes records the private
 * ones: a private repository that isn't on that list is never read with the saved key, whatever the source's settings, a
 * replaced key or GitHub itself add later.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import { savedGitHubUse, savedKeyNote, savedKeyReason, savedKeyStatuses, SERVICE_KEY_PROVIDERS } from './ai/saved-provider-keys.ts';
import { GitHubClient, isGitHubSourceConfig, listRepoAccess, parseGitHubSourceConfig, type FetchImpl, type GitHubSourceConfig, type GitHubTokenProvider, type RepoAccess } from './github-source.ts';
import { fetchSource, parseSourceConfig } from './sources-load.ts';

export const DEFAULT_GITHUB_TOKEN_ENV = 'GH_TOKEN';
/** `needs_yes`: the source would use the saved key once its owner allows it. */
export type GitHubSourceKey = 'github_app' | 'own_variable' | 'environment' | 'saved' | 'needs_yes';

export function gitHubSourceKey(sourceId: string, cfg: GitHubSourceConfig, env: Record<string, string | undefined> = process.env): GitHubSourceKey {
  if (cfg.app) return 'github_app';
  if (cfg.tokenEnv !== DEFAULT_GITHUB_TOKEN_ENV) return 'own_variable';
  if (env[cfg.tokenEnv]?.trim()) return 'environment';
  return savedGitHubUse(sourceId) ? 'saved' : 'needs_yes';
}

const allowCommand = (sourceId: string): string => `gbrain creds use github on --source ${sourceId}`;
const gitHubStatus = () => savedKeyStatuses(SERVICE_KEY_PROVIDERS).find(s => s.provider === 'github')!;
const YES_IS_ENOUGH: ReadonlySet<string> = new Set(['usable', 'waiting', 'declined', 'off']);

function missingToken(sourceId: string, cfg: GitHubSourceConfig): Error {
  const saved = cfg.tokenEnv !== DEFAULT_GITHUB_TOKEN_ENV ? ''
    : YES_IS_ENOUGH.has(gitHubStatus().state) ? ` A GitHub key is saved, but this source doesn't read with it until you allow it. To see which repositories it would read, and decide: ${allowCommand(sourceId)}`
      : savedKeyNote(DEFAULT_GITHUB_TOKEN_ENV);
  return new Error(`GitHub source "${sourceId}" has no token. Set ${cfg.tokenEnv} in the environment or configure a GitHub App (gh_app_id + gh_app_pem_path).${saved}`);
}

/** The token for a source without a GitHub App. `allowed` is null for its own token, else the private repositories it may read; the saved key is looked up for every request, so a stop applies at once. */
export function gitHubTokenFor(sourceId: string, cfg: GitHubSourceConfig): { token: string | GitHubTokenProvider; allowed: ReadonlySet<string> | null } {
  const own = process.env[cfg.tokenEnv];
  if (own?.trim()) return { token: own, allowed: null };
  const use = cfg.tokenEnv === DEFAULT_GITHUB_TOKEN_ENV ? savedGitHubUse(sourceId) : null;
  if (!use) throw missingToken(sourceId, cfg);
  const getToken = async (): Promise<string> => {
    const now = savedGitHubUse(sourceId);
    if (!now) throw missingToken(sourceId, cfg);
    return now.token;
  };
  return { token: { getToken, refresh: getToken }, allowed: new Set(use.privateRepos) };
}

/** The repositories a sync with the saved key reads. The others are left as they are: nothing of theirs is fetched or deleted. */
export async function allowedRepos(sourceId: string, cfg: GitHubSourceConfig, client: GitHubClient, allowed: ReadonlySet<string>, signal?: AbortSignal): Promise<string[]> {
  const all = await listRepoAccess(cfg, client, signal);
  const read = all.filter(r => r.visibility === 'public' || allowed.has(r.name)).map(r => r.name);
  if (read.length < all.length) client.log(`[github] ${all.length - read.length} of ${all.length} repositories in source "${sourceId}" are not read: they are private, or not found with the saved key, and you have not allowed them. To see them: ${allowCommand(sourceId)}`);
  return read;
}

export interface GitHubSourcePreview { repositories: RepoAccess[]; privateRepos: string[]; /** Stands for exactly this list, so a yes covers what was shown. */ confirm: string }

/** Why a source can't be offered the saved key. */
export class GitHubSourceRefusal extends Error {}

/** What the saved key would let this source read. Asks GitHub for the list and changes nothing. */
export async function previewGitHubSource(engine: BrainEngine, sourceId: string, token: string, fetchImpl?: FetchImpl): Promise<GitHubSourcePreview> {
  const status = gitHubStatus();
  if (!YES_IS_ENOUGH.has(status.state)) throw new GitHubSourceRefusal(savedKeyReason(status) ?? 'No GitHub key is saved.');
  const row = await fetchSource(engine, sourceId);
  const config = row ? parseSourceConfig(row.config) : {};
  if (!row || !isGitHubSourceConfig(config)) throw new GitHubSourceRefusal(`There is no GitHub source "${sourceId}". To list them: gbrain sources list`);
  const cfg = parseGitHubSourceConfig(config, row.local_path ?? '');
  if (cfg.app) throw new GitHubSourceRefusal(`GitHub source "${sourceId}" uses a GitHub App, so it doesn't need the saved key.`);
  if (cfg.tokenEnv !== DEFAULT_GITHUB_TOKEN_ENV) throw new GitHubSourceRefusal(`GitHub source "${sourceId}" names its own token variable, ${cfg.tokenEnv}, and keeps it.`);
  const repositories = await listRepoAccess(cfg, new GitHubClient(token, fetchImpl));
  return {
    repositories,
    privateRepos: repositories.filter(r => r.visibility === 'private').map(r => r.name),
    confirm: createHash('sha256').update(JSON.stringify([sourceId, repositories])).digest('hex').slice(0, 16),
  };
}
