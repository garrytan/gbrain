/**
 * Slack read as the person, as a collector (`connectors/saving.ts`): `person.ts` with the saved sign-in of one
 * account, its pages and its position in the brain, on every engine.
 *
 * The position is kept in parts, one for each conversation and one for the rest, and each day in it as a short text,
 * because a person can be in hundreds of conversations.
 */
import type { Collector, CollectorRun, CollectorSettings } from '../connectors/saving.ts';
import { ConnectorAuthError, type ConnectorFetch } from '../connectors/client.ts';
import { connectorSignInWorked, resolveApiToken } from '../connectors/credentials.ts';
import { OperationError } from '../ops/contract.ts';
import { VERSION } from '../../version.ts';
import { slackApi } from './client.ts';
import { readSlackAsPerson, type SlackChatPosition, type SlackPersonPosition, type SlackPersonSettings, type SlackShelf } from './person.ts';
import { isValidTimeZone } from './source-config.ts';
import { SLACK_CHAT_KINDS, SLACK_SKIPPABLE, type SlackChatKind, type SlackSkippable } from './types.ts';

export const SLACK_PERSON_SERVICE = 'slack';

/** What the owner chose, and the name of the saved sign-in. */
export interface SlackPersonChoice extends SlackPersonSettings { signIn: string }

export const slackAccountId = (who: { team: string; user: string }) => `${who.team}/${who.user}`;

export const slackPersonSettings = (choice: SlackPersonChoice): CollectorSettings =>
  ({ sign_in: choice.signIn, timezone: choice.timezone, start: choice.start, kinds: [...choice.kinds], leave_out: [...choice.leaveOut], skip: [...choice.skip] });

/** Reads the settings back. What isn't understood is refused: read as "not set", it could bring in what the owner left out. */
export function slackPersonChoice(settings: CollectorSettings): SlackPersonChoice {
  const wrong = (name: string): never => {
    throw new OperationError('invalid_params', `The setting ${name} of this Slack source can't be read, so nothing was imported.`, 'Set it again, or update gbrain if a newer version wrote it.');
  };
  const list = <T extends string>(name: string, known?: readonly T[]): T[] => {
    const value = settings[name];
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || (known && !(known as readonly string[]).includes(v)))) return wrong(name);
    return value as T[];
  };
  const { sign_in, timezone, start } = settings;
  return {
    signIn: typeof sign_in === 'string' && sign_in ? sign_in : wrong('sign_in'),
    timezone: typeof timezone === 'string' && isValidTimeZone(timezone) ? timezone : wrong('timezone'),
    start: start === null || (typeof start === 'number' && Number.isFinite(start)) ? start : wrong('start'),
    kinds: list<SlackChatKind>('kinds', SLACK_CHAT_KINDS),
    leaveOut: list('leave_out'),
    skip: list<SlackSkippable>('skip', SLACK_SKIPPABLE),
  };
}

type KeptChat = Omit<SlackChatPosition, 'days'> & { days: Record<string, string> };
type KeptRest = Omit<SlackPersonPosition, 'chats'> & { chats: string[] };

/** `<print>,<first>,<oldest>`, the times in base 36 and the last one left out when it is the first again. */
const packed = ({ days, ...rest }: SlackChatPosition): KeptChat => ({ ...rest, days: Object.fromEntries(Object.entries(days)
  .map(([day, { print, first, oldest }]) => [day, [print, first.toString(36), ...(oldest === first ? [] : [oldest.toString(36)])].join(',')])) });
const unpacked = ({ days, ...rest }: KeptChat): SlackChatPosition => ({ ...rest, days: Object.fromEntries(Object.entries(days).map(([day, text]) => {
  const [print, first, oldest] = text.split(',') as [string, string, string?];
  return [day, { print, first: parseInt(first, 36), oldest: parseInt(oldest ?? first, 36) }];
})) });

/** Puts the pages and the position into the brain. */
export function slackShelf(run: CollectorRun): SlackShelf {
  const keepRest = ({ chats, ...rest }: SlackPersonPosition) => run.keep({ ...rest, chats: Object.keys(chats) } satisfies KeptRest);
  return {
    assertOwnerOnly: async () => {
      if (!run.source.ownerOnly) throw new OperationError('invalid_params', `The source ${run.source.id} is shared, and what Slack shows one person is for that person alone. Nothing was read.`,
        'Make the source private to its owner again, then sync it.');
    },
    position: async () => {
      const rest = run.position<KeptRest>();
      if (!rest) return null;
      return { ...rest, chats: Object.fromEntries(rest.chats.flatMap(id => {
        const chat = run.position<KeptChat>(id);
        return chat ? [[id, unpacked(chat)]] : [];
      })) };
    },
    savePosition: async (position, chat) => {
      for (const id of chat === undefined ? Object.keys(position.chats) : [chat]) await run.keep(packed(position.chats[id]!), id);
      await keepRest(position);
    },
    savePage: async ({ path, markdown, chat, day }) => {
      const saved = await run.savePage({ item: `${chat}/${day}`, path, markdown, private: true, part: chat });
      if (saved.status === 'refused') throw Object.assign(new Error(saved.message), { code: saved.code });
      return saved.status === 'saved' || saved.status === 'pending';
    },
    removePage: async (_path, chat, day) => {
      const removed = await run.deletePage(`${chat}/${day}`, 'read_empty');
      if (removed.status === 'refused') throw Object.assign(new Error(removed.message), { code: removed.code });
    },
  };
}

/** `deps`: for tests. */
export async function collectSlackPerson(run: CollectorRun, deps: { fetchImpl?: ConnectorFetch; now?: () => number; sleep?: (ms: number) => Promise<void>; maxRequests?: number } = {}) {
  const choice = slackPersonChoice(run.source.settings);
  const shelf = slackShelf(run);
  await shelf.assertOwnerOnly();
  const key = resolveApiToken('slack', undefined, choice.signIn);
  if (!key) throw new ConnectorAuthError(`slack: no sign-in is saved under the name ${choice.signIn}. Save the User OAuth Token again: gbrain connectors auth slack --account ${choice.signIn} --token -`);
  const api = slackApi({ token: key.token, userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`, messagesPerRequest: 999,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl, minDelayMs: 0 } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.maxRequests ? { maxRequests: deps.maxRequests } : {}) });
  const [team, user] = run.source.account.id.split('/') as [string, string];
  const result = await readSlackAsPerson(api, shelf, choice, { signal: run.signal, account: { team, user }, ...(deps.now ? { now: deps.now } : {}) });
  if (result.read > 0) await connectorSignInWorked('slack', choice.signIn);
  return { stopped: result.stopped, more: result.moreHistory };
}

export const slackCollector: Collector = { service: SLACK_PERSON_SERVICE, collect: run => collectSlackPerson(run) };
