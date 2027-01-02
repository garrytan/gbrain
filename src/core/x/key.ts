/** The app's key at X, as it is saved on this computer. One key reads every account. */
import { opError, type OperationError } from '../ops/contract.ts';
import { resolveApiToken, SIGN_INS_LOCKED } from '../connectors/credentials.ts';
import { ConnectorAccessDeniedError, ConnectorAuthError, ConnectorRateLimitedError, ConnectorRunLimitError, ConnectorHttpError } from '../connectors/client.ts';
import { CollectorStoppedError } from '../connectors/saving.ts';
import { CredentialError } from '../creds/errors.ts';
import { XAccountUnavailableError, XArchiveRefusedError } from './client.ts';

/** Null: none is saved. Throws a `CredentialError` when the saved sign-ins don't open here. */
export const xKey = (): string | null => resolveApiToken('x')?.token ?? null;

/** Whether `x_search` is offered. A key that is there and doesn't open counts, so that the call says what is wrong. */
export function xPublished(): boolean {
  try { return xKey() !== null; } catch { return true; }
}

export const xNotConnected = (): OperationError => opError('connector_auth_required', 'X is not connected: no key of an app at X is saved on the brain\'s computer.',
  'Ask the brain\'s owner for the Bearer Token of their app at console.x.com, and to save it there with gbrain connectors auth x --token - (the key goes on stdin, never into a chat).', { docs: 'docs/guides/x.md#connect' });

/** What to tell whoever asked, or the error itself when it is none of these. */
export function xOperationError(error: unknown): unknown {
  const message = error instanceof Error ? error.message.replace(/^x: /, 'X: ') : '';
  if (error instanceof CredentialError && error.code === 'vault_key_unavailable') return opError('connector_auth_required', `X could not be asked: ${SIGN_INS_LOCKED}.`, 'Tell the user. The key is saved and must not be entered again.', { docs: 'docs/guides/x.md#connect' });
  if (error instanceof CollectorStoppedError) return opError('x_limit_reached', message, error.stop.reason === 'rate_limited' ? 'Tell the user. This is set at console.x.com; no setting of GBrain changes it.'
    : 'Tell the user. It goes on by itself then. A limit in dollars is the owner\'s own, and --limit-usd changes it (see the guide).', { docs: 'docs/guides/x.md#cost' });
  if (error instanceof ConnectorRateLimitedError || error instanceof ConnectorRunLimitError) return opError('rate_limited', message, 'Ask again in a few minutes.', { retryable: true });
  if (error instanceof ConnectorAuthError) return opError('connector_auth_required', message, 'Ask the brain\'s owner to save the current Bearer Token of their app: gbrain connectors auth x --token -', { docs: 'docs/guides/x.md#connect' });
  if (error instanceof XArchiveRefusedError) return opError('connector_access_denied', message, 'Leave out since and until to search the last 7 days.', { docs: 'docs/guides/x.md#cost' });
  if (error instanceof XAccountUnavailableError) return opError('invalid_params', message, 'Check how the account is written, without https://x.com/.');
  if (error instanceof ConnectorAccessDeniedError) return opError('connector_access_denied', message, 'The app may need another access level at console.x.com.', { docs: 'docs/guides/x.md#cost' });
  if (error instanceof ConnectorHttpError && error.status === 400) return opError('invalid_params', `${message}: X does not accept this request.`, 'Check the query: operators such as from:, to:, -is:retweet, lang:en and "exact words" work, and at least one word or from: has to be in it.');
  return error;
}
