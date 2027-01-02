/**
 * Slack read as the person, as a collector (`connectors/saving.ts`): `person.ts` with the saved sign-in of one
 * account, its pages and its position in the brain, on every engine.
 *
 * The position is kept in parts, one for each conversation and one for the rest, because a person can be in hundreds of
 * conversations.
 */
import type { Collector, CollectorRun, CollectorSettings } from '../connectors/saving.ts';
import { ConnectorAuthError, type ConnectorFetch } from '../connectors/client.ts';
import { classifyConnectorError } from '../connectors/item-holds.ts';
import { connectorSignInWorked, resolveApiToken } from '../connectors/credentials.ts';
import { OperationError } from '../ops/contract.ts';
import { VERSION } from '../../version.ts';
import { slackApi } from './client.ts';
import { readSlackAsPerson, type SlackChatPosition, type SlackPersonPosition, type SlackPersonSettings, type SlackShelf } from './person.ts';
import { slackDayStartMs } from './render.ts';
import { isValidTimeZone } from './source-config.ts';
import { SLACK_CHAT_KINDS, SLACK_SKIPPABLE, type SlackChatKind, type SlackSkippable } from './types.ts';

export const SLACK_PERSON_SERVICE = 'slack';

/** What the owner chose, and the name of the saved sign-in. */
export interface SlackPersonChoice extends SlackPersonSettings { signIn: string }

export const slackAccountId = (who: { team: string; user: string }) => `${who.team}/${who.user}`;

/** Reads the settings, which `person-add.ts` writes. What isn't there was never chosen. What isn't understood is refused: read as "not chosen", it could bring in what the owner left out. */
export function slackPersonChoice(settings: CollectorSettings): SlackPersonChoice {
  const wrong = (name: string): never => {
    throw new OperationError('invalid_params', `The setting ${name} of this Slack source can't be read, so nothing was imported.`, 'Set it again, or update gbrain if a newer version wrote it.');
  };
  const list = <T extends string>(name: string, usual: readonly T[], known?: readonly T[]): readonly T[] => {
    const value = settings[name];
    if (value === undefined) return usual;
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || (known && !(known as readonly string[]).includes(v)))) return wrong(name);
    return value as T[];
  };
  const { sign_in, timezone: zone = 'UTC', start: from = null } = settings;
  const timezone = typeof zone === 'string' && isValidTimeZone(zone) ? zone : wrong('timezone');
  const start = typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from) ? slackDayStartMs(from, timezone) : from;
  return {
    signIn: typeof sign_in === 'string' && sign_in ? sign_in : wrong('sign_in'),
    timezone,
    start: start === null || (typeof start === 'number' && Number.isFinite(start)) ? start : wrong('start'),
    kinds: list<SlackChatKind>('kinds', SLACK_CHAT_KINDS, SLACK_CHAT_KINDS),
    leaveOut: list<string>('leave_out', []),
    skip: list<SlackSkippable>('skip', ['channel_join'], SLACK_SKIPPABLE),
  };
}

type KeptRest = Omit<SlackPersonPosition, 'chats'> & { chats: string[] };

/** The brain set the item aside itself. */
class RefusedByBrain extends Error {
  readonly code: string;
  constructor({ code, message }: { code: string; message: string }) { super(message); this.code = code; }
}

/** Puts the pages and the position into the brain. */
export function slackShelf(run: CollectorRun): SlackShelf {
  // A conversation counts once its part was written: an older part of it, from before other settings, must not come back.
  const written = new Set<string>();
  const keepRest = ({ chats, ...rest }: SlackPersonPosition) => run.keep({ ...rest, chats: Object.keys(chats).filter(id => written.has(id)) } satisfies KeptRest);
  return {
    assertOwnerOnly: async () => {
      if (!run.source.ownerOnly) throw new OperationError('invalid_params', `The source ${run.source.id} is shared, and what Slack shows one person is for that person alone. Nothing was read.`,
        'Make the source private to its owner again, then sync it.');
    },
    position: async () => {
      const rest = run.position<KeptRest>();
      if (!rest) return null;
      return { ...rest, chats: Object.fromEntries(rest.chats.flatMap(id => {
        const chat = run.position<SlackChatPosition>(id);
        if (chat) written.add(id);
        return chat ? [[id, chat]] : [];
      })) };
    },
    savePosition: async (position, chat) => {
      for (const id of chat === undefined ? Object.keys(position.chats) : [chat]) {
        await run.keep(position.chats[id]!, id);
        written.add(id);
      }
      await keepRest(position);
    },
    savePage: async ({ path, markdown, chat, day }) => {
      const saved = await run.savePage({ item: `${chat}/${day}`, path, markdown, private: true, part: chat });
      if (saved.status === 'refused') throw new RefusedByBrain(saved);
      return saved.status === 'saved' || saved.status === 'pending';
    },
    page: (_path, chat, day, asItStands) => run.page(`${chat}/${day}`, asItStands),
    days: async chat => {
      const days: string[] = [];
      for await (const { item } of run.items(chat)) days.push(item.slice(chat.length + 1));
      return days;
    },
    removePage: async (_path, chat, day) => {
      const removed = await run.deletePage(`${chat}/${day}`, 'read_empty');
      if (removed.status === 'refused') throw new RefusedByBrain(removed);
    },
    setAside: async (error, chat, day) => {
      if (error instanceof RefusedByBrain) return;
      // Without its class: a refusal that is about this conversation alone would end the run.
      const { code, message } = classifyConnectorError(error);
      await run.setAside({ item: day === undefined ? chat : `${chat}/${day}`, part: chat }, Object.assign(new Error(message), { code }));
    },
    // No page has a conversation's id alone, so this takes nothing away.
    readAgain: async chat => { await run.deletePage(chat, 'read_empty'); },
    toldOf: () => run.aside().map(({ item }) => { const [chat, day] = item.split('/') as [string, string?]; return { chat, ...(day ? { day } : {}) }; }),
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
  if (result.moreHistory) process.stderr.write(`[slack] ${run.source.id}: not everything is here yet. The next syncs go on with it.\n`);
  if (result.read > 0) await connectorSignInWorked('slack', choice.signIn);
  return { stopped: result.stopped, more: result.moreHistory };
}

export const slackCollector: Collector = {
  service: SLACK_PERSON_SERVICE,
  collect: run => collectSlackPerson(run),
  setup: {
    flags: ['account', 'start', 'timezone', 'conversations', 'leave-out', 'skip'],
    spec: async flags => (await import('./person-add.ts')).slackPersonSpec(flags),
    checkChange: (now, wanted) => {
      const [was, will] = [slackPersonChoice(now), slackPersonChoice(wanted)];
      const refuse = (what: string, fix: string): never => { throw new OperationError('invalid_params', `${what} Nothing was changed.`, fix); };
      if (will.timezone !== was.timezone) refuse(`The pages of this source are made by day in the time zone ${was.timezone}, and it can't change any more.`, 'Run the command again without --timezone.');
      if (was.start === null ? will.start !== null : will.start !== null && will.start > was.start) {
        refuse(`This source already has ${was.start === null ? 'everything Slack still shows' : `messages from ${new Date(was.start).toISOString()} on`}, and its start can only move earlier.`, 'Run the command again without --start, or with an earlier one.');
      }
    },
  },
};
