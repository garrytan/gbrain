/**
 * Who may ask for which stored credential. The policy file is the only source of permission: a new credential is visible to
 * the owner's command line and to nobody else until this file names it. Nothing in gbrain writes the file.
 *
 * It is read again for every request. A file that is missing, unsafe or wrong in any place denies everything, and where the
 * administrator keeps one, it never falls back to the owner's.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { CORE_SCHEMA, dump } from 'js-yaml';
import { gbrainPath } from '../config.ts';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { nativePath, resolveReal } from './destination.ts';
import type { Descriptor } from './document.ts';
import { custodyError } from './errors.ts';
import { hasHidden, shellPath } from './shown.ts';
import { CREDENTIAL_ID, CREDENTIAL_TYPES, FILE_TYPES, isText, type CredentialType } from './types.ts';

export type PolicyMode = 'owner-managed' | 'administrator-managed';
export const ACTIONS = ['metadata', 'reference', 'release'] as const;
export type Action = (typeof ACTIONS)[number];

/** Where a credential comes from: the fields of its descriptor that a grant repeats. */
export type Source = Pick<Descriptor, 'path' | 'remote' | 'vault' | 'harness' | 'grant'>;
export interface GrantedCredential extends Source { id: string; type: CredentialType }
export interface Grant { principal: string; credentials: GrantedCredential[]; actions: Action[]; expiresAt: number | null }

export type PolicyProblem =
  | 'missing' | 'unreadable' | 'unsafe_file' | 'unsafe_folder' | 'too_large' | 'bad_yaml' | 'unknown_field' | 'unsupported_version' | 'bad_principal'
  | 'action_not_allowed' | 'wildcard' | 'bad_credential' | 'bad_expiry' | 'other_credentials_folder';
export interface PolicyView {
  mode: PolicyMode;
  path: string;
  /** Empty while there is a problem, so whoever forgets to look at it still grants nothing. */
  grants: readonly Grant[];
  problem: { reason: PolicyProblem; line: number | null; /** The file or folder to repair, when it isn't the text. */ at: string | null } | null;
}

const MAX_POLICY_BYTES = 1024 * 1024;
const ADMINISTRATOR_FOLDER = '/etc/gbrain/custody';
let administratorFolder: { path: string; owner: number } = { path: ADMINISTRATOR_FOLDER, owner: 0 };
/** Tests can't own files as root, so they name another folder and its owner. */
export function __setAdministratorFolderForTest(folder: { path: string; owner: number } | null): void { administratorFolder = folder ?? { path: ADMINISTRATOR_FOLDER, owner: 0 }; }

class PolicyError extends Error {
  constructor(readonly reason: PolicyProblem, readonly line: number | null = null, readonly at: string | null = null) { super(reason); }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? '';
const othersWrite = (stat: Stats): boolean => (stat.mode & 0o022) !== 0;

/** Every folder above the administrator's file has to be out of the owner's reach, or the owner could move the file away. */
function requireAdministratorFolder(folder: string, owner: number): void {
  let real: string;
  try { if (!lstatSync(folder).isDirectory()) throw new PolicyError('unsafe_folder', null, folder); real = realpathSync(folder); }
  catch (error) { if (error instanceof PolicyError) throw error; throw new PolicyError('unreadable', null, folder); }
  for (let at = real; ; at = dirname(at)) {
    const stat = lstatSync(at);
    if (stat.uid !== 0 && stat.uid !== owner || othersWrite(stat)) throw new PolicyError('unsafe_folder', null, at);
    if (owner !== 0 || dirname(at) === at) return;
  }
}

/** One regular file through one descriptor. A link is never followed. */
function readPolicyFile(path: string, owner: number | undefined): string {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (codeOf(error) === 'ENOENT') throw new PolicyError('missing', null, path);
    throw new PolicyError(codeOf(error) === 'ELOOP' ? 'unsafe_file' : 'unreadable', null, path);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || othersWrite(stat)) throw new PolicyError('unsafe_file', null, path);
    if (stat.size > MAX_POLICY_BYTES) throw new PolicyError('too_large', null, path);
    return readFileSync(fd, 'utf8');
  } catch (error) { if (error instanceof PolicyError) throw error; throw new PolicyError('unreadable', null, path); }
  finally { closeSync(fd); }
}

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The actions that a caller of this kind may ever hold, or null when it is no caller at all. */
export function actionsOf(principal: string): readonly Action[] | null {
  if (principal === 'mcp-stdio' || /^mcp:(?:oauth_client|legacy_token):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(principal)) return ['metadata'];
  if (principal.startsWith('sdk:') && CREDENTIAL_ID.test(principal.slice(4))) return ['metadata', 'reference'];
  if (principal === 'harness:openclaw' || principal === 'harness:hermes') return ['metadata', 'release'];
  return null;
}

const SOURCES: Record<CredentialType, readonly string[]> = { ssh_private_key: ['path'], secret_file: ['path'], rclone_config: ['path', 'remote'], vault_ref: ['vault'], harness_grant: ['harness', 'grant'] };
/** An absolute path or one below the home folder. `..` and another user's home are never followed. */
export const isPlainPath = (path: string): boolean => /^(?:~\/|\/)./.test(path) && !path.split('/').includes('..') && !hasHidden(path);

function parsePolicy(text: string): { credsDir: string | null; grants: Grant[] } {
  const lines = new WeakMap<object, number>(), open: number[] = [];
  let raw: unknown;
  try {
    raw = loadBoundedYaml(text, {
      schema: CORE_SCHEMA,
      listener(event, state) {
        if (event === 'open') { open.push(state.line); return; }
        const line = open.pop();
        if (line !== undefined && typeof state.result === 'object' && state.result !== null) lines.set(state.result as object, line + 1);
      },
    });
  } catch (error) {
    const line = (error as { mark?: { line?: number } }).mark?.line;
    throw new PolicyError('bad_yaml', typeof line === 'number' ? line + 1 : null);
  }
  const at = (node: unknown, fallback: number | null = null): number | null => (typeof node === 'object' && node !== null ? lines.get(node) : undefined) ?? fallback;
  const only = (node: Node, fields: readonly string[], line: number | null): void => { if (Object.keys(node).some(key => !fields.includes(key))) throw new PolicyError('unknown_field', line); };
  if (!isNode(raw)) throw new PolicyError('bad_yaml', 1);
  only(raw, ['version', 'creds_dir', 'grants'], 1);
  if (raw.version !== 1) throw new PolicyError('unsupported_version', 1);
  if (raw.creds_dir !== undefined && (typeof raw.creds_dir !== 'string' || !isPlainPath(raw.creds_dir))) throw new PolicyError('other_credentials_folder', 1);
  if (raw.grants !== undefined && !Array.isArray(raw.grants)) throw new PolicyError('bad_yaml', at(raw.grants));

  const grants = ((raw.grants ?? []) as unknown[]).map((item): Grant => {
    const line = at(item, at(raw.grants));
    if (!isNode(item)) throw new PolicyError('bad_yaml', line);
    only(item, ['principal', 'credentials', 'actions', 'expires_at'], line);
    if (typeof item.principal !== 'string') throw new PolicyError('bad_principal', line);
    if (item.principal.includes('*')) throw new PolicyError('wildcard', line);
    const allowed = actionsOf(item.principal);
    if (!allowed) throw new PolicyError('bad_principal', line);
    if (!Array.isArray(item.actions) || item.actions.length === 0) throw new PolicyError('action_not_allowed', at(item.actions, line));
    for (const action of item.actions) if (action === '*') throw new PolicyError('wildcard', at(item.actions, line)); else if (!allowed.includes(action as Action)) throw new PolicyError('action_not_allowed', at(item.actions, line));
    if (!Array.isArray(item.credentials) || item.credentials.length === 0) throw new PolicyError('bad_credential', at(item.credentials, line));
    const credentials = item.credentials.map((entry): GrantedCredential => {
      const where = at(entry, at(item.credentials, line));
      if (entry === '*' || isNode(entry) && Object.values(entry).includes('*')) throw new PolicyError('wildcard', where);
      if (!isNode(entry)) throw new PolicyError('bad_credential', where);
      only(entry, ['id', 'type', 'source'], where);
      const type = entry.type as CredentialType, source = entry.source;
      if (!isText(CREDENTIAL_ID, entry.id) || !CREDENTIAL_TYPES.includes(type) || !isNode(source)) throw new PolicyError('bad_credential', where);
      only(source, SOURCES[type], where);
      for (const key of SOURCES[type]) if (typeof source[key] !== 'string' || !source[key] || hasHidden(source[key] as string)) throw new PolicyError('bad_credential', where);
      if (FILE_TYPES.has(type) && !isPlainPath(source.path as string)) throw new PolicyError('bad_credential', where);
      const value = (key: string): string | null => (source[key] as string | undefined) ?? null;
      return { id: entry.id, type, path: value('path'), remote: value('remote'), vault: value('vault'), harness: value('harness'), grant: value('grant') };
    });
    let expiresAt: number | null = null;
    if (item.expires_at !== undefined) {
      if (typeof item.expires_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(item.expires_at)) throw new PolicyError('bad_expiry', line);
      expiresAt = Date.parse(item.expires_at);
      // A day that its month doesn't have would otherwise count as one in the next month.
      const [year, month, day] = item.expires_at.slice(0, 10).split('-').map(Number) as [number, number, number];
      if (!Number.isFinite(expiresAt) || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) throw new PolicyError('bad_expiry', line);
    }
    return { principal: item.principal, credentials, actions: item.actions as Action[], expiresAt };
  });
  return { credsDir: (raw.creds_dir as string | undefined) ?? null, grants };
}

/** Which policy is in force, and what it says. `credentials` is the folder that this home keeps its encrypted files in. */
export function readPolicy(credentials: string = gbrainPath('creds')): PolicyView {
  const { path: folder, owner } = administratorFolder;
  let administrator = true;
  try { lstatSync(folder); } catch (error) { administrator = !['ENOENT', 'ENOTDIR'].includes(codeOf(error)); }
  const mode: PolicyMode = administrator ? 'administrator-managed' : 'owner-managed';
  const path = administrator ? join(folder, 'policy.yaml') : gbrainPath('custody-policy.yaml');
  try {
    if (administrator) requireAdministratorFolder(folder, owner);
    const { credsDir, grants } = parsePolicy(readPolicyFile(path, administrator ? owner : process.geteuid?.()));
    if (credsDir !== null && resolveReal(nativePath(credsDir)) !== resolveReal(credentials)) throw new PolicyError('other_credentials_folder', 1);
    return { mode, path, grants, problem: null };
  } catch (error) {
    if (!(error instanceof PolicyError)) throw error;
    return { mode, path, grants: [], problem: { reason: error.reason, line: error.line, at: error.at } };
  }
}

const sameFile = (a: string | null, b: string | null): boolean => {
  if (a === null || b === null) return a === b;
  if (!isPlainPath(a) || !isPlainPath(b)) return false;
  try { return resolveReal(nativePath(a)) === resolveReal(nativePath(b)); } catch { return false; } // silent-read-ok: two paths that can't be compared are not the same file
};
/** A grant follows the credential, not its name. Another type or another file under the same name has no grant. */
export const isGranted = (granted: GrantedCredential, { id, type, ...source }: { id: string; type: CredentialType } & Source): boolean =>
  granted.id === id && granted.type === type && granted.remote === source.remote && granted.vault === source.vault && granted.harness === source.harness && granted.grant === source.grant && sameFile(granted.path, source.path);

const inForce = (grant: Grant): boolean => grant.expiresAt === null || grant.expiresAt > Date.now();
/** What one caller may ask about right now. */
export const grantedTo = (policy: PolicyView, principal: string, action: Action): GrantedCredential[] =>
  policy.grants.filter(grant => grant.principal === principal && grant.actions.includes(action) && inForce(grant)).flatMap(grant => grant.credentials);
/** Who could use this credential as soon as it is in use: `principal action,action`, sorted. */
export const grantsOf = (policy: PolicyView, credential: { id: string; type: CredentialType } & Source): string[] =>
  [...new Set(policy.grants.filter(grant => inForce(grant) && grant.credentials.some(item => isGranted(item, credential))).map(grant => `${grant.principal} ${[...grant.actions].sort().join(',')}`))].sort();

/** A grant that the owner can paste under `grants:`. */
export function grantText(principal: string, { id, type, path, remote, vault, harness, grant }: { id: string; type: CredentialType } & Source): string {
  const source = Object.fromEntries(Object.entries({ path, remote, vault, harness, grant }).filter(([, value]) => value !== null));
  return dump([{ principal, credentials: [{ id, type, source }], actions: [...actionsOf(principal)!] }], { schema: CORE_SCHEMA, lineWidth: -1 }).trimEnd().split('\n').map(line => `  ${line}`).join('\n');
}

/** Principals that the policy names with this id, but for another type or file. */
export const unmatched = (policy: PolicyView, credential: { id: string; type: CredentialType } & Source): string[] =>
  [...new Set(policy.grants.filter(grant => grant.credentials.some(item => item.id === credential.id) && !grant.credentials.some(item => isGranted(item, credential))).map(grant => grant.principal))].sort();

/** What the owner has to repair, or null. Without a file nothing is granted, which is normal unless an administrator is in charge. */
export function policyProblem(policy: PolicyView): { path: string; line: number | null; fix: string } | null {
  const { problem, mode } = policy;
  if (!problem || problem.reason === 'missing' && mode === 'owner-managed') return null;
  const path = problem.at ?? policy.path;
  const fix = POLICY_FIX[problem.reason].replaceAll('<file>', shellPath(policy.path)).replaceAll('<folder>', shellPath(dirname(policy.path)));
  return { path, line: problem.line, fix: `Until this is repaired, no program gets anything. ${fix}` };
}

/** What the mode says while a policy is wrong is no guide to what it would grant once it is repaired. No file at all grants nothing. */
export function requireReadablePolicy(policy: PolicyView): void {
  const { problem } = policy;
  if (problem && problem.reason !== 'missing') throw custodyError('custody_policy_invalid', 'The custody policy file is wrong, so gbrain cannot tell whether it already grants this credential to a program.', { reason: problem.reason, next: 'Run gbrain custody doctor. It names the file, the line and the fix.', detail: { path: problem.at ?? policy.path, ...(problem.line === null ? {} : { line: problem.line }) } });
}

export const POLICY_FIX: Record<PolicyProblem, string> = {
  missing: 'This machine has a folder for an administrator\'s policy and no policy in it. An administrator writes policy.yaml there, owned by root, with mode 0644.',
  unreadable: 'gbrain cannot read it. An administrator gives the folder mode 0755 and the file mode 0644: chmod 0755 <folder> && chmod 0644 <file>.',
  unsafe_file: 'It has to be a regular file, not a link, that belongs to the right user and that nobody else can write: chmod 0644 <file>. An administrator\'s policy belongs to root, the owner\'s own to the owner.',
  unsafe_folder: 'The folder and every folder above it have to belong to root, and nobody else may write there. Otherwise a program could put another policy in its place.',
  too_large: 'It is larger than 1 MiB.',
  bad_yaml: 'It is not YAML that gbrain can read. Compare it with the example in docs/guides/credential-custody.md.',
  unknown_field: 'It has a field that gbrain does not know. A policy has version, creds_dir and grants. A grant has principal, credentials, actions and expires_at.',
  unsupported_version: 'It has to start with version: 1.',
  bad_principal: 'principal has to be mcp:oauth_client:<id>, mcp:legacy_token:<id>, mcp-stdio, sdk:<name>, harness:openclaw or harness:hermes.',
  action_not_allowed: 'actions holds something that this principal may not have. mcp may have metadata, sdk metadata and reference, harness metadata and release.',
  wildcard: 'A grant names each credential by itself. There is no way to grant all of them.',
  bad_credential: 'Each credential needs its id, its type and its exact source. gbrain custody doctor --grant <id> --principal <principal> prints them.',
  bad_expiry: 'expires_at has to be a time with its zone, such as 2027-01-31T00:00:00Z.',
  other_credentials_folder: 'creds_dir names another folder than the one where this gbrain keeps its encrypted files. Remove the line, or name that folder.',
};
