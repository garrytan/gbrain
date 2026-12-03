/**
 * Git author/committer environment variables that override repository-local
 * `user.name` / `user.email` and `git -c user.name=...` flags.
 *
 * Stripped once at startup by `test/helpers/git-hermetic-preload.ts` so a
 * developer or agent shell with inherited author/committer variables never
 * rewrites fixture commit metadata; also exported for tests and helpers that
 * want explicit per-spawn isolation.
 */
export const GIT_IDENTITY_ENV_VARS = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'EMAIL',
] as const;

const GIT_IDENTITY_SET = new Set<string>(GIT_IDENTITY_ENV_VARS);

/** Copy `source` without inherited Git author/committer identity variables. */
export function stripGitIdentityEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (!GIT_IDENTITY_SET.has(key)) env[key] = value;
  }
  return env;
}
