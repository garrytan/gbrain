/**
 * Messages from chat apps that hand each message over once (WhatsApp, Signal), and from the owner's Mac (iMessage).
 * A collector turns what its app sends into `ChatMessage`, puts it in the queue on disk (queue.ts) and records how each
 * run went; the save step (save.ts) adds the waiting messages to their pages. MESSAGE CONNECTIONS (GST-7281).
 */
export type MessageApp = 'whatsapp' | 'signal' | 'imessage';
export const MESSAGE_APPS: readonly MessageApp[] = ['whatsapp', 'signal', 'imessage'];
export const isMessageApp = (value: unknown): value is MessageApp => MESSAGE_APPS.includes(value as MessageApp);

/**
 * One linked account: the app, or `<app>:<name>` for another number beside it. Each has its own queue, collector, sign-in
 * and source. `default` is no name: the first number's login is kept under it.
 */
export type Connection = string;
export const isConnection = (value: unknown): value is Connection => typeof value === 'string' && /^(whatsapp|signal|imessage)(:(?!default$)[a-z0-9][a-z0-9-]{0,30})?$/.test(value);
export const appOf = (connection: Connection): MessageApp => connection.split(':')[0] as MessageApp;

/** The config key with the name a brain goes by in the files of the chat apps (`brain` in the queue's state): their messages go only into the brain they belong to. */
export const MESSAGES_BRAIN_KEY = 'messages.brain';

export interface ChatMessage {
  /** Unique within the app: the same message delivered twice has the same key. */
  key: string;
  /** The keys it has here if it came before one of its IDs was known to belong to the other. */
  otherKeys?: readonly string[];
  /** The app's own ID of the chat, never shown in a slug, a path or a log line. */
  chat: string;
  chatName: string | null;
  group: boolean;
  /** ISO 8601 UTC. */
  sentAt: string;
  direction: 'in' | 'out';
  /** The app's own ID of the person who wrote it; null only for the owner's own messages. */
  sender: string | null;
  senderName: string | null;
  /** The owner saved this person under that name; otherwise it is only what the person calls himself. */
  senderSaved: boolean;
  text: string | null;
  /** What came with the text, in a word each: `photo`, `voice note`. */
  attachments: string[];
  /** The message this one replies or reacts to: its possible keys here, and who wrote it (`null`: the owner). */
  answers?: { keys: readonly string[]; by: { sender: string; senderName: string | null; senderSaved: boolean } | null };
  /** A reaction or a vote. Whoever only does that in a group has not written there. */
  sign?: true;
  /** Set when this message changes an earlier one: the earlier text stays on the page. `keys`: its possible keys here, when it wasn't here yet. */
  change?: { kind: 'edited' | 'deleted'; sentAt: string | null; keys?: readonly string[] };
}
