/** The GitHub half of the Connections page: which token each GitHub source reads with, and the owner's yes for one source. */
import type { CredentialEntry, FileVaultBackend } from '../core/creds/vault.ts';
import { savedGitHubUse } from '../core/ai/saved-provider-keys.ts';
import type { FetchImpl } from '../core/creds/providers/google.ts';
import { requestSnapshotRead } from '../core/config-snapshot.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import type { BrainEngine } from '../core/engine.ts';
import { gitHubSourceKey, GitHubSourceRefusal, previewGitHubSource, type GitHubSourcePreview } from '../core/github-saved-key.ts';
import { isGitHubSourceConfig, parseGitHubSourceConfig } from '../core/github-source.ts';
import { loadAllSources, parseSourceConfig, type SourceRow } from '../core/sources-load.ts';
import { buildProblemDetails, ConnectionProblemError } from '../core/creds/problem-details.ts';
import type { ProviderRow } from './serve-http-connections-model.ts';

/** Every source, read once for all rows of one list (`listProviders`). */
export const sourcesOnce = (engine: BrainEngine): Promise<SourceRow[]> => requestSnapshotRead(engine, 'connections_sources', () => loadAllSources(engine)) ?? loadAllSources(engine);

/** Adds the GitHub sources to the GitHub row, each with the token it reads with. */
export async function withGitHubSources(row: ProviderRow, engine: BrainEngine | undefined, env: Record<string, string | undefined>): Promise<ProviderRow> {
  if (!engine) return { ...row, github_sources: [] };
  try {
    const github_sources = (await sourcesOnce(engine)).flatMap((s) => {
      const config = parseSourceConfig(s.config);
      if (s.archived || !isGitHubSourceConfig(config)) return [];
      const key = gitHubSourceKey(s, parseGitHubSourceConfig(config, s.local_path ?? ''), env);
      return [{ source_id: s.id, key, private_repositories: key === 'saved' ? savedGitHubUse(s)!.privateRepos.map((r) => r.name) : [] }];
    });
    const waiting = github_sources.filter((s) => s.key === 'needs_yes').length;
    return {
      ...row, github_sources,
      background_jobs: github_sources.some((s) => s.key === 'saved') ? [{ name: 'connector-sync', label: 'Bring in new items from connected apps' }] : [],
      saved_key_note: row.saved_key_note ?? (row.saved_key === 'on' && waiting > 0 ? `${waiting} GitHub source${waiting === 1 ? " doesn't" : "s don't"} read with this key until you allow it.` : null),
    };
  } catch (err) { // silent-read-ok: null is the answer for "could not check", never an empty list
    rethrowCapabilityRefusal(err);
    return { ...row, github_sources: null };
  }
}

/** The owner's yes or no for one source. A yes without the `confirm` of the current list changes nothing and returns that list as `shown`. */
export async function setGitHubSource(vault: FileVaultBackend, engine: BrainEngine | undefined, fetchImpl: FetchImpl,
  ask: { credentialId: string; provider: string; sourceId: unknown; enabled: boolean; confirm: unknown; expected: number | null | undefined; correlationId: string }): Promise<{ entry: CredentialEntry | null; shown: GitHubSourcePreview | null }> {
  const { correlationId, sourceId } = ask;
  if (ask.provider !== 'github' || typeof sourceId !== 'string' || !engine) {
    throw new ConnectionProblemError(buildProblemDetails({ code: 'INVALID_REQUEST', detail: 'source_id must be the id of a GitHub source, with the connection github:default.', correlationId }));
  }
  const entry = await vault.get(ask.credentialId);
  if (!entry) return { entry, shown: null };
  if (!ask.enabled) return { entry: await vault.setGitHubSourceUse(sourceId, null), shown: null };
  const shown = await previewGitHubSource(engine, sourceId, entry, fetchImpl).catch((err: unknown) => {
    const refusal = err instanceof GitHubSourceRefusal;
    throw new ConnectionProblemError(buildProblemDetails({ code: refusal ? 'INVALID_REQUEST' : 'UPSTREAM_ERROR',
      detail: refusal ? err.message : "GitHub didn't give the list of repositories for this key. Nothing was changed.", upstream: 'github', correlationId }), err);
  });
  if (ask.confirm !== shown.confirm) return { entry, shown };
  return { entry: await vault.setGitHubSourceUse(sourceId, shown.yes, ask.expected ?? entry.meta.grant_generation ?? 0), shown: null };
}
