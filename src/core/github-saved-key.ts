/**
 * Which token a GitHub source reads with. A GitHub App or a token variable the source names keeps doing what it did. A
 * source on the default `GH_TOKEN` may use the GitHub key saved in the credential vault when that variable is empty, but
 * only after its owner said yes for that source, having seen the repositories it would read. The yes records the private
 * ones by GitHub's own number: a private repository that isn't on that list is never read with the saved key, whatever
 * the source's settings, a replaced key, a reused name or GitHub itself add later. Switching the key off ends every yes.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import type { CredentialEntry, GitHubSourceYes } from './creds/vault.ts';
import { savedGitHubUse, savedKeyNote, savedKeyReason, savedKeyStatuses, SERVICE_KEY_PROVIDERS, type SourceIdentity } from './ai/saved-provider-keys.ts';
import { GitHubClient, isGitHubSourceConfig, parseGitHubSourceConfig, resolveScopeRepos, type FetchImpl, type GitHubSourceConfig, type GitHubTokenProvider, type RawRepo } from './github-source.ts';
import { fetchSource, parseSourceConfig } from './sources-load.ts';

export const DEFAULT_GITHUB_TOKEN_ENV = 'GH_TOKEN';
/** `needs_yes`: the source would use the saved key once its owner allows it. */
export type GitHubSourceKey = 'github_app' | 'own_variable' | 'environment' | 'saved' | 'needs_yes';

export function gitHubSourceKey(source: SourceIdentity, cfg: GitHubSourceConfig, env: Record<string, string | undefined> = process.env): GitHubSourceKey {
  if (cfg.app) return 'github_app';
  if (cfg.tokenEnv !== DEFAULT_GITHUB_TOKEN_ENV) return 'own_variable';
  if (env[cfg.tokenEnv]?.trim()) return 'environment';
  return savedGitHubUse(source) ? 'saved' : 'needs_yes';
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
export async function gitHubTokenFor(engine: BrainEngine, sourceId: string, cfg: GitHubSourceConfig): Promise<{ token: string | GitHubTokenProvider; allowed: ReadonlySet<number> | null }> {
  const own = process.env[cfg.tokenEnv];
  if (own?.trim()) return { token: own, allowed: null };
  const source = cfg.tokenEnv === DEFAULT_GITHUB_TOKEN_ENV ? await fetchSource(engine, sourceId) : null;
  const use = source && savedGitHubUse(source);
  if (!use) throw missingToken(sourceId, cfg);
  const getToken = async (): Promise<string> => {
    const now = savedGitHubUse(source);
    if (!now) throw missingToken(sourceId, cfg);
    return now.token;
  };
  return { token: { getToken, refresh: getToken }, allowed: new Set(use.privateRepos.map(r => r.id)) };
}

/** `id`: GitHub's own number, which stays with a repository when its name changes. `renamed_to`: where GitHub sends the name in the source's settings. */
export interface RepoAccess { id: number | null; name: string; renamed_to?: string; visibility: 'public' | 'private' | 'not_found' }

/** The source's repositories and whether this token sees each as public. Anything GitHub doesn't call public counts as private. */
export async function listRepoAccess(cfg: GitHubSourceConfig, client: GitHubClient, signal?: AbortSignal): Promise<RepoAccess[]> {
  const of = (name: string, repo: RawRepo): RepoAccess => {
    const now = repo.full_name?.toLowerCase();
    return { id: typeof repo.id === 'number' && Number.isSafeInteger(repo.id) ? repo.id : null, name, ...(now && now !== name ? { renamed_to: now } : {}), visibility: repo.private === false ? 'public' : 'private' };
  };
  if (cfg.scope === 'auto') {
    const rows = await client.fetchAllPages<RawRepo>('/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name', { signal });
    return [...new Map(rows.map(r => [r.full_name.toLowerCase(), of(r.full_name.toLowerCase(), r)])).values()].sort((a, b) => a.name < b.name ? -1 : 1);
  }
  const out: RepoAccess[] = [];
  for (const name of await resolveScopeRepos(cfg, client, signal)) {
    try { out.push(of(name, await client.fetchJSON<RawRepo>(`/repos/${name}`, { signal }))); } catch (err) {
      if (!(err instanceof Error && err.message.startsWith('GitHub API HTTP 404 '))) throw err;
      out.push({ id: null, name, visibility: 'not_found' });
    }
  }
  return out;
}

/** The repositories a sync with the saved key reads. The others are left as they are: nothing of theirs is fetched or deleted. */
export async function allowedRepos(sourceId: string, cfg: GitHubSourceConfig, client: GitHubClient, allowed: ReadonlySet<number>, signal?: AbortSignal): Promise<string[]> {
  const all = await listRepoAccess(cfg, client, signal);
  const read = all.filter(r => r.visibility === 'public' || (r.id !== null && allowed.has(r.id))).map(r => r.name);
  if (read.length < all.length) client.log(`[github] ${all.length - read.length} of ${all.length} repositories in source "${sourceId}" are not read: they are private, or not found with the saved key, and you have not allowed them. To see them: ${allowCommand(sourceId)}`);
  return read;
}

export interface GitHubSourcePreview { repositories: RepoAccess[]; yes: GitHubSourceYes; /** Stands for exactly this list and this moment: any change to the key or to a source's yes makes a new one. */ confirm: string }

/** Why a source can't be offered the saved key. */
export class GitHubSourceRefusal extends Error {}

/** What the saved key would let this source read. Asks GitHub for the list and changes nothing. */
export async function previewGitHubSource(engine: BrainEngine, sourceId: string, key: CredentialEntry, fetchImpl?: FetchImpl): Promise<GitHubSourcePreview> {
  const status = gitHubStatus();
  if (!YES_IS_ENOUGH.has(status.state)) throw new GitHubSourceRefusal(savedKeyReason(status) ?? 'No GitHub key is saved.');
  const row = await fetchSource(engine, sourceId);
  const config = row ? parseSourceConfig(row.config) : {};
  if (!row || !isGitHubSourceConfig(config)) throw new GitHubSourceRefusal(`There is no GitHub source "${sourceId}". To list them: gbrain sources list`);
  const cfg = parseGitHubSourceConfig(config, row.local_path ?? '');
  if (cfg.app) throw new GitHubSourceRefusal(`GitHub source "${sourceId}" uses a GitHub App, so it doesn't need the saved key.`);
  if (cfg.tokenEnv !== DEFAULT_GITHUB_TOKEN_ENV) throw new GitHubSourceRefusal(`GitHub source "${sourceId}" names its own token variable, ${cfg.tokenEnv}, and keeps it.`);
  const repositories = await listRepoAccess(cfg, new GitHubClient(key.secret.token ?? '', fetchImpl));
  const source_created_at = new Date(row.created_at).toISOString();
  return {
    repositories,
    yes: { source_created_at, private_repos: repositories.flatMap(r => r.visibility === 'private' && r.id !== null ? [{ id: r.id, name: r.renamed_to ?? r.name }] : []) },
    confirm: createHash('sha256').update(JSON.stringify([sourceId, source_created_at, key.meta.grant_generation ?? 0, repositories])).digest('hex').slice(0, 16),
  };
}
