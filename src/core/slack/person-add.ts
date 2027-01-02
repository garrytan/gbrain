/** Adds Slack as the person (`gbrain sources add <id> --kind slack --account <name>`): reads the flags, and checks the saved sign-in at Slack before anything is stored. */
import type { CollectorSettings, CollectorSourceSpec } from '../connectors/saving.ts';
import { ConnectorAuthError, type ConnectorFetch } from '../connectors/client.ts';
import { connectorSignInWorked, resolveApiToken, signInAccount } from '../connectors/credentials.ts';
import { OperationError } from '../ops/contract.ts';
import { VERSION } from '../../version.ts';
import { slackApi, SlackScopeMissingError } from './client.ts';
import { SLACK_PERSON_SERVICE, slackAccountId, slackPersonChoice } from './collector.ts';
import { slackDayStartMs } from './render.ts';
import { isValidTimeZone } from './source-config.ts';
import { SLACK_CHAT_KINDS, SLACK_SKIPPABLE, type SlackChat, type SlackChatKind } from './types.ts';

/** What the User OAuth Token needs for each kind of conversation, besides `users:read`. */
const SCOPES: Record<SlackChatKind, string> = { dm: 'im', group_dm: 'mpim', private_channel: 'groups', channel: 'channels' };
export const slackPersonScopes = (kinds: readonly SlackChatKind[]) => [...kinds.flatMap(kind => [`${SCOPES[kind]}:read`, `${SCOPES[kind]}:history`]), 'users:read'];

const CHAT_ID = /^[CDG][A-Z0-9]{6,}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The flags as settings. What isn't given isn't in there, so giving one again changes that one alone. */
export function slackPersonFlags(flags: Readonly<Record<string, string>>, now = Date.now()): CollectorSettings {
  const wrong = (flag: string, accepts: string): never => { throw new OperationError('invalid_params', `--${flag} can't be read, so nothing was added.`, `Pass --${flag} ${accepts}.`); };
  const list = (flag: string, accepts: string, fits: (word: string) => boolean): string[] => {
    const words = flags[flag]!.split(',').map(word => word.trim()).filter(Boolean);
    return words.length && words.every(fits) ? [...new Set(words)] : flags[flag]!.trim() === 'none' ? [] : wrong(flag, accepts);
  };
  const known = (flag: string, all: readonly string[], more = '') => list(flag, `as one or more of ${all.join(',')}${more}`, word => all.includes(word));
  const { account, timezone, start } = flags;
  if (!account?.trim()) return wrong('account', 'with the name of the saved sign-in to read Slack with. Save one first: gbrain connectors auth slack --account <name> --token -');
  if (timezone !== undefined && !isValidTimeZone(timezone)) wrong('timezone', 'as an IANA zone name such as America/Los_Angeles; a day page starts at midnight there');
  const from = (): number | null => {
    if (start === 'all') return null;
    const day = start!.slice(0, 10), isDay = day.length === 10 && new Date(Date.parse(`${day}T00:00:00Z`) || 0).toISOString().startsWith(day);
    const at = start === 'now' ? now : !isDay ? NaN : start === day ? slackDayStartMs(day, timezone ?? 'UTC') : MOMENT.test(start!) ? Date.parse(start!) : NaN;
    return at <= now ? at : wrong('start', 'as now, all, a day such as 2026-06-01, or a moment such as 2026-06-01T09:00:00Z, and not in the future');
  };
  const kinds = flags.conversations === undefined ? undefined : known('conversations', SLACK_CHAT_KINDS);
  if (kinds?.length === 0) wrong('conversations', `as one or more of ${SLACK_CHAT_KINDS.join(',')}`);
  return {
    sign_in: signInAccount(account),
    ...(timezone === undefined ? {} : { timezone }),
    // A day stays a day: when it begins depends on the time zone, which may come with another command.
    ...(start === undefined ? {} : { start: from() !== null && start.length === 10 ? start : from() }),
    ...(kinds ? { kinds } : {}),
    ...(flags['leave-out'] === undefined ? {} : { leave_out: list('leave-out', 'as comma-separated conversation ids, such as C0123ABCDEF,D0456GHIJKL, or none', word => CHAT_ID.test(word)) }),
    ...(flags.skip === undefined ? {} : { skip: known('skip', SLACK_SKIPPABLE, ', or none') }),
  };
}

/** Nothing is added unless the sign-in is a person's own and can read every kind asked for. */
export async function slackPersonSpec(flags: Readonly<Record<string, string>>, deps: { fetchImpl?: ConnectorFetch; log?: (line: string) => void } = {}): Promise<CollectorSourceSpec> {
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const settings = slackPersonFlags(flags), choice = slackPersonChoice(settings);
  const again = `gbrain connectors auth slack --account ${choice.signIn} --token -`;
  const refuse = (code: 'connector_auth_required' | 'connector_access_denied', what: string, fix: string): never => { throw new OperationError(code, `Slack was not added: ${what}.`, fix); };
  const key = resolveApiToken('slack', undefined, choice.signIn);
  if (!key) return refuse('connector_auth_required', `no sign-in is saved under the name ${choice.signIn}`, `Ask the user for the User OAuth Token (xoxp-…) of their own Slack app and save it on stdin: ${again}`);
  const api = slackApi({ token: key.token, userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl, minDelayMs: 0 } : {}) });
  try {
    const account = await api.authTest();
    const user = account.botUserId;
    if (account.botId || !user) return refuse('connector_auth_required', 'this is an app\'s own token, which reads only the channels the app was added to', `Copy the User OAuth Token (it starts with xoxp-) instead, and save it on stdin: ${again}. To read chosen channels as the app, add --channels.`);
    const all = await api.conversations(undefined, choice.kinds), chats = all.filter(chat => !choice.leaveOut.includes(chat.id));
    const first = new Map<SlackChatKind, SlackChat>();
    for (const chat of chats) if (!first.has(chat.kind)) first.set(chat.kind, chat);
    // A missing permission shows only when it is used, so each kind is asked for once.
    for (const chat of first.values()) await api.historyPage(chat.id, { oldest: Date.now() / 1000 - 60, latest: Date.now() / 1000 });
    const me = await api.userInfo(user);
    await connectorSignInWorked('slack', choice.signIn);
    const label = `${me?.name ?? user} (${account.team ?? account.teamId})`;
    const count = (kind: SlackChatKind) => chats.filter(chat => chat.kind === kind).length;
    log(`Slack as ${label}: ${choice.kinds.map(kind => `${kind} ${count(kind)}`).join(', ')}. Only the brain's owner can read the pages.`);
    const unknown = choice.leaveOut.filter(id => !all.some(chat => chat.id === id));
    if (unknown.length) log(`Left out, but not among the conversations Slack lists now: ${unknown.join(', ')}. Check the ids.`);
    return { account: { service: SLACK_PERSON_SERVICE, id: slackAccountId({ team: account.teamId, user }), label }, ownerOnly: true, settings };
  } catch (error) {
    if (error instanceof ConnectorAuthError) return refuse('connector_auth_required', error.message, `Ask the user for a fresh User OAuth Token and save it on stdin: ${again}`);
    if (error instanceof SlackScopeMissingError) return refuse('connector_access_denied', error.message, `The app needs these User Token Scopes: ${slackPersonScopes(choice.kinds).join(', ')}. Add them, reinstall the app, and save the new token on stdin: ${again}. Or name only the kinds to read with --conversations.`);
    throw error;
  }
}
