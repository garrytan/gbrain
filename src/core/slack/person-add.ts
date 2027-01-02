/** Adds Slack as the person: one source for one account, private to its owner from the first page, with the saved sign-in checked first. */
import type { CollectorSource, CollectorStore } from '../connectors/saving.ts';
import { ConnectorAuthError, type ConnectorFetch } from '../connectors/client.ts';
import { connectorSignInWorked, resolveApiToken } from '../connectors/credentials.ts';
import { OperationError } from '../ops/contract.ts';
import { VERSION } from '../../version.ts';
import { slackApi, SlackScopeMissingError } from './client.ts';
import { SLACK_PERSON_SERVICE, slackAccountId, slackPersonSettings, type SlackPersonChoice } from './collector.ts';
import type { SlackChat, SlackChatKind } from './types.ts';

/** What the User OAuth Token needs for each kind of conversation, besides `users:read`. */
const SCOPES: Record<SlackChatKind, string> = { dm: 'im', group_dm: 'mpim', private_channel: 'groups', channel: 'channels' };
export const slackPersonScopes = (kinds: readonly SlackChatKind[]) => [...kinds.flatMap(kind => [`${SCOPES[kind]}:read`, `${SCOPES[kind]}:history`]), 'users:read'];

export interface SlackPersonAdded {
  source: CollectorSource;
  workspace: string;
  name: string;
  /** How many conversations of each kind will be read. */
  chats: Record<SlackChatKind, number>;
}

/** Run again for the same account, it changes what was chosen. Nothing is stored unless the sign-in can read every kind asked for. */
export async function addSlackPerson(store: CollectorStore, choice: SlackPersonChoice, opts: { sourceId?: string; fetchImpl?: ConnectorFetch } = {}): Promise<SlackPersonAdded> {
  const again = `gbrain connectors auth slack --account ${choice.signIn} --token -`;
  const refuse = (code: 'connector_auth_required' | 'connector_access_denied', what: string, fix: string): never => { throw new OperationError(code, `Slack was not added: ${what}.`, fix); };
  const key = resolveApiToken('slack', undefined, choice.signIn);
  if (!key) return refuse('connector_auth_required', `no sign-in is saved under the name ${choice.signIn}`, `Ask the user for the User OAuth Token (xoxp-…) of their own Slack app and save it on stdin: ${again}`);
  const api = slackApi({ token: key.token, userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl, minDelayMs: 0 } : {}) });
  try {
    const account = await api.authTest();
    const user = account.botUserId;
    if (account.botId || !user) return refuse('connector_auth_required', 'this is an app\'s own token, which reads only the channels the app was added to', `Copy the User OAuth Token (it starts with xoxp-) instead, and save it on stdin: ${again}`);
    const chats = (await api.conversations(undefined, choice.kinds)).filter(chat => !choice.leaveOut.includes(chat.id));
    const first = new Map<SlackChatKind, SlackChat>();
    for (const chat of chats) if (!first.has(chat.kind)) first.set(chat.kind, chat);
    // A missing permission shows only when it is used, so each kind is asked for once.
    for (const chat of first.values()) await api.historyPage(chat.id, { oldest: Date.now() / 1000 - 60, latest: Date.now() / 1000 });
    const me = await api.userInfo(user);
    await connectorSignInWorked('slack', choice.signIn);
    const workspace = account.team ?? account.teamId, name = me?.name ?? user;
    const spec = { account: { service: SLACK_PERSON_SERVICE, id: slackAccountId({ team: account.teamId, user }), label: `${name} (${workspace})` }, ownerOnly: true, settings: slackPersonSettings(choice), ...(opts.sourceId ? { sourceId: opts.sourceId } : {}) };
    const source = await store.configure(await store.openSource(spec), spec.settings);
    const count = (kind: SlackChatKind) => chats.filter(chat => chat.kind === kind).length;
    return { source, workspace, name, chats: { dm: count('dm'), group_dm: count('group_dm'), private_channel: count('private_channel'), channel: count('channel') } };
  } catch (error) {
    if (error instanceof ConnectorAuthError) return refuse('connector_auth_required', error.message, `Ask the user for a fresh User OAuth Token and save it on stdin: ${again}`);
    if (error instanceof SlackScopeMissingError) return refuse('connector_access_denied', error.message, `The app needs these User Token Scopes: ${slackPersonScopes(choice.kinds).join(', ')}. Add them, reinstall the app, and save the new token on stdin: ${again}`);
    throw error;
  }
}
