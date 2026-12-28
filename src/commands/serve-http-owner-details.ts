/**
 * What the owner saves with a key or a website login on the dashboard: its name, website, username and note.
 * They are shown to the owner and used by nothing else, so any text goes in except control characters.
 */
import { buildProblemDetails, ConnectionProblemError } from '../core/creds/problem-details.ts';
import { FileVaultBackend, OWNER_DETAILS, type CredentialMetaFields, type CredentialVault } from '../core/creds/vault.ts';
import { buildVaultConnectionRecord, CONNECTIONS_API_VERSION, detectEnvShadow, parseConnectionId, parseExpectedGeneration, type ConnectionRecord } from './serve-http-connections-model.ts';

type OwnerDetails = Partial<Record<(typeof OWNER_DETAILS)[number], string | undefined>>;
const LONGEST: Record<(typeof OWNER_DETAILS)[number], number> = { url: 2048, username: 320, title: 128, saved_as: 32 };

const refuse = (detail: string, correlationId: string): never => {
  throw new ConnectionProblemError(buildProblemDetails({ code: 'INVALID_REQUEST', detail, correlationId }));
};

/** The details named in `body`. One that is null or empty is there with no value, which removes it; one that isn't named stays as it is. */
export function parseOwnerDetails(body: Record<string, unknown>, correlationId: string): OwnerDetails {
  const details: OwnerDetails = {};
  for (const field of OWNER_DETAILS) {
    const value = body[field];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== 'string' || value.length > LONGEST[field] || /[\x00-\x1f\x7f]/.test(value))) refuse(`${field} must be one line of at most ${LONGEST[field]} characters.`, correlationId);
    details[field] = (value as string | null)?.trim() || undefined;
  }
  return details;
}

/** Changes the details of a saved key or login. The secret isn't read, asked for or changed. */
export async function editOwnerDetails(vault: CredentialVault, rawId: string, body: Record<string, unknown>, correlationId: string): Promise<{ api_version: typeof CONNECTIONS_API_VERSION; connection: ConnectionRecord }> {
  const { credentialId, provider, store } = parseConnectionId(rawId, correlationId);
  const details = parseOwnerDetails(body, correlationId);
  if (body.label !== undefined && body.label !== null && (typeof body.label !== 'string' || body.label.length > 128)) refuse('label must be text of at most 128 characters.', correlationId);
  const label = body.label === undefined ? {} : { label: (body.label as string | null)?.trim() || undefined };
  const expected = parseExpectedGeneration(body, correlationId);
  if (typeof expected !== 'number') refuse('expected_generation must be the generation the list gave for this entry.', correlationId);
  const entry = store === 'vault' ? await vault.get(credentialId) : null;
  const changed = entry && (entry.kind === 'api_key' || entry.kind === 'bearer') && vault instanceof FileVaultBackend
    ? await vault.changeMeta(credentialId, (meta): CredentialMetaFields => ({ ...meta, ...details, ...label }), expected) : null;
  if (!changed) throw new ConnectionProblemError(buildProblemDetails({ code: 'CONNECTION_NOT_FOUND', detail: `There is no saved key or login named ${credentialId}.`, upstream: provider, correlationId }));
  return { api_version: CONNECTIONS_API_VERSION, connection: buildVaultConnectionRecord(changed, detectEnvShadow(provider, {}), Date.now()) };
}
