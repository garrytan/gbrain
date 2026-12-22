/**
 * Permission to push from a cloud sandbox session (#13412).
 *
 * Each cloud session starts on an empty machine with a fresh clone, so the install receipt that lets a hook push the
 * workspace (#8427) is gone. What does carry over is what the environment's setup script writes. The person owns that
 * script and the repository cannot change it, so it may hold the permission: `gbrain bootstrap cloud-allow-push`.
 *
 * A permission names one repository and one GitHub login. An environment can be shared, so the login is checked against
 * the person whose session this is; when GitHub does not answer, there is no permission.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitChildEnv } from '../git-env.ts';
import { shellQuote } from '../shell-quote.ts';
import { execFile } from '../spawn.ts';
import { parseGithubOwnerRepo } from '../repo-visibility.ts';
import { readManifest } from './format.ts';

export interface CloudPushPermission {
  repo: string;
  user: string;
}

export const GITHUB_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function permissionPath(gbrainHomeDir: string): string {
  return join(gbrainHomeDir, 'bootstrap', 'cloud-push.json');
}

/** How a permission names a repository: `owner/name` on GitHub, else the exact URL. Null when the URL holds credentials. */
export function cloudPushRepoKey(origin: string): string | null {
  const url = origin.trim();
  if (!url || /[\x00-\x1f]/.test(url)) return null;
  const gh = parseGithubOwnerRepo(url);
  if (gh) return `${gh.owner}/${gh.repo}`.toLowerCase();
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) return url.toLowerCase();
  return /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(url) ? null : url;
}

export function readCloudPushPermissions(gbrainHomeDir: string): CloudPushPermission[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(permissionPath(gbrainHomeDir), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is CloudPushPermission => typeof p?.repo === 'string' && typeof p?.user === 'string');
  } catch {
    return []; // silent-read-ok: no readable permission means no permission; the session then says that it does not push
  }
}

export function recordCloudPushPermission(gbrainHomeDir: string, permission: CloudPushPermission): void {
  const path = permissionPath(gbrainHomeDir);
  const others = readCloudPushPermissions(gbrainHomeDir).filter((p) => p.repo !== permission.repo || !sameLogin(p.user, permission.user));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify([...others, permission], null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The setup-script line. `|| true`: a setup script that fails stops the whole session from starting. */
export function cloudPushSetupLine(permission: CloudPushPermission): string {
  return `gbrain bootstrap cloud-allow-push ${shellQuote(permission.repo)} --user ${shellQuote(permission.user)} || true`;
}

export function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * The GitHub login of the person whose cloud session this is, or null when GitHub does not say. The sandbox's GitHub proxy
 * replaces the placeholder token with that person's credentials. It is always set for this one question: a token in the
 * environment's own variables is the same for everyone who uses the environment.
 */
export function cloudSessionLogin(timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile('gh', ['api', 'user', '--hostname', 'github.com'],
        { timeout: timeoutMs, env: gitChildEnv({ GH_TOKEN: 'proxy-injected' }) },
        (err, stdout) => {
          try {
            const login = err ? null : (JSON.parse(stdout.toString()) as { login?: unknown }).login;
            resolve(typeof login === 'string' && GITHUB_LOGIN_RE.test(login) ? login : null);
          } catch {
            resolve(null);
          }
        });
    } catch {
      resolve(null);
    }
  });
}

/** The initialized agent workspace `dir` is in, found from files alone: git must not run in a checkout nobody vouched for (#8427). */
export function initializedWorkspaceAbove(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return readManifest(at).state === 'initialized' ? at : null;
    if (dirname(at) === at) return null;
  }
}
