/**
 * Brain-Host read-only S3/B2 library credential resolver (env-backed).
 *
 * Library DB records store ONLY a symbolic credential_ref (^[A-Z0-9_]{1,32}$).
 * Raw secrets stay exclusively in the Brain Host process environment under:
 *   GBRAIN_LIB_CRED_<REF>_ACCESS_KEY_ID
 *   GBRAIN_LIB_CRED_<REF>_SECRET_ACCESS_KEY
 *   GBRAIN_LIB_CRED_<REF>_SESSION_TOKEN (optional)
 */
import { opError } from '../core/ops/contract.ts';

export const CREDENTIAL_REF_RE = /^[A-Z0-9_]{1,32}$/;

export interface ResolvedLibraryCredentials {
  credentialRef: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  redactionNeedles: string[];
}

export function validateCredentialRef(raw: string): string {
  const trimmed = raw.trim();
  if (!CREDENTIAL_REF_RE.test(trimmed)) {
    throw opError(
      'invalid_params',
      `Invalid credential_ref (length=${raw.length}): must match ^[A-Z0-9_]{1,32}$ (symbolic name only, never a raw secret).`,
      'Pass a symbolic uppercase credential_ref such as ARCHIVE_RO.',
    );
  }
  return trimmed;
}

export function resolveLibraryCredentials(
  credentialRef: string,
  opts?: {
    env?: Readonly<Record<string, string | undefined>>;
    processRole?: 'cli' | 'serve';
  },
): ResolvedLibraryCredentials {
  const ref = validateCredentialRef(credentialRef);
  const env = opts?.env ?? process.env;
  const keyVar = `GBRAIN_LIB_CRED_${ref}_ACCESS_KEY_ID`;
  const secretVar = `GBRAIN_LIB_CRED_${ref}_SECRET_ACCESS_KEY`;
  const tokenVar = `GBRAIN_LIB_CRED_${ref}_SESSION_TOKEN`;
  const accessKeyId = env[keyVar]?.trim();
  const secretAccessKey = env[secretVar]?.trim();
  const sessionToken = env[tokenVar]?.trim();

  if (!accessKeyId || !secretAccessKey) {
    const role = opts?.processRole ?? 'cli';
    const restartHint = role === 'serve'
      ? ' Export both variables in the gbrain serve environment and restart the server.'
      : ' Export both variables in your shell environment before running the command.';
    throw opError(
      'library_credential_ref_missing',
      `Missing library credentials for credential_ref="${ref}" in ${role} process (expected ${keyVar} and ${secretVar}).${restartHint}`,
      `Export ${keyVar} and ${secretVar} on the Brain Host.`,
    );
  }

  const redactionNeedles = [accessKeyId, secretAccessKey];
  if (sessionToken) redactionNeedles.push(sessionToken);

  return {
    credentialRef: ref,
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    redactionNeedles,
  };
}

/** Collect all active GBRAIN_LIB_CRED_* values from the environment for defense-in-depth scrubbing. */
export function collectLibraryEnvSecrets(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('GBRAIN_LIB_CRED_') && typeof v === 'string' && v.trim().length > 0) {
      secrets.push(v.trim());
    }
  }
  return secrets;
}
