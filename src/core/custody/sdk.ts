/**
 * `gbrain/credentials`: how a program on this machine asks for a credential that the owner granted it. It gives where the
 * file is, never what is in it. The name a program gives itself isn't checked, so the policy orders well-behaved programs
 * and stops no hostile one that runs as the same user.
 */
import { CODES, type CodeEntry } from '../error-registry.ts';
import { AuditUnavailableError, auditRefused, listFor, oneFor, reloadFor, type Caller } from './access.ts';
import { nativePath } from './destination.ts';
import { knownSources } from './places.ts';
import { repairOf, type CredentialState, type Resolved } from './resolver.ts';
import { CREDENTIAL_ID, isText, type CredentialType } from './types.ts';

export type { CredentialState };
export interface SdkMeta { id: string; type: CredentialType; state: CredentialState }
export type Reference =
  | { kind: 'file'; type: CredentialType; path: string; remote?: string }
  | { kind: 'vault'; credential_id: string }
  | { kind: 'harness'; harness: string; grant: string; state: 'external' };

type SdkCode = 'credential_unavailable' | 'credential_not_ready' | 'custody_audit_unavailable' | 'custody_input_invalid';
export class CredentialError extends Error {
  readonly why: string;
  constructor(readonly code: SdkCode, message: string, readonly fix: string, readonly state?: CredentialState) {
    super(message);
    this.name = 'CredentialError';
    this.why = (CODES[code] as CodeEntry).why ?? message;
  }
}

export interface Credentials {
  /** Everything granted, in any state. */
  list(): Promise<SdkMeta[]>;
  status(id: string): Promise<SdkMeta>;
  /** Rejects unless the state is `ready` or `external`. */
  reference(id: string): Promise<Reference>;
  /** Reads the folder and the policy again. Every other call does that too, so nothing depends on it. */
  reload(): Promise<void>;
}

/** Without a brain at hand only a running gbrain server can say which folders hold pages. When none answers, that one rule is skipped. */
const sources = async (): Promise<string[]> => await knownSources(null) ?? [];
const metaOf = ({ id, type, state }: Resolved): SdkMeta => ({ id, type, state });
const unavailable = (): CredentialError => new CredentialError('credential_unavailable', 'No credential with that id is available to this program.', CODES.credential_unavailable.suggestion);

function referenceOf(found: Resolved): Reference {
  const { type, path, remote, vault, harness, grant } = found.descriptor!;
  if (type === 'harness_grant') return { kind: 'harness', harness: harness!, grant: grant!, state: 'external' };
  if (type === 'vault_ref') return { kind: 'vault', credential_id: vault! };
  return { kind: 'file', type, path: nativePath(path!), ...(remote === null ? {} : { remote }) };
}

async function audited<T>(work: () => Promise<T> | T): Promise<T> {
  try { return await work(); }
  catch (error) { throw error instanceof AuditUnavailableError ? auditFailed(error) : error; }
}
const auditFailed = ({ folder }: AuditUnavailableError): CredentialError => new CredentialError('custody_audit_unavailable', `The request was refused, because the audit log in ${folder} cannot be written.`, CODES.custody_audit_unavailable.suggestion);

export function openCredentials({ principal }: { principal: `sdk:${string}` }): Credentials {
  if (typeof principal !== 'string' || !principal.startsWith('sdk:') || !isText(CREDENTIAL_ID, principal.slice(4))) {
    try { auditRefused('sdk:unknown', 'open'); } catch (error) { throw error instanceof AuditUnavailableError ? auditFailed(error) : error; }
    throw new CredentialError('custody_input_invalid', 'The principal has to be sdk: and a name of lowercase letters, digits, dots, dashes or underscores, 64 at most.', 'Use the name that the owner put in the policy file.');
  }
  const caller: Caller = { principal, allowed: true };
  return {
    list: () => audited(async () => (await listFor(caller, sources)).map(metaOf)),
    status: id => audited(async () => {
      const found = await oneFor(caller, 'metadata', id, sources);
      if (!found) throw unavailable();
      return metaOf(found);
    }),
    reference: id => audited(async () => {
      const found = await oneFor(caller, 'reference', id, sources);
      if (!found) throw unavailable();
      if (found.state !== 'ready' && found.state !== 'external') throw new CredentialError('credential_not_ready', `That credential is ${found.state}.`, repairOf(found), found.state);
      return referenceOf(found);
    }),
    reload: () => audited(() => reloadFor(caller, sources)),
  };
}
