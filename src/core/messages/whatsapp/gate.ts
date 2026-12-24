/**
 * What the collector may send to WhatsApp: only what a linked device needs to receive messages, the messages the owner
 * sends with `gbrain messages send`, and the group he creates with `gbrain messages group` (../outbox.ts). Everything else a person could notice (any other message, a reaction, typing, "online", a read or played receipt, a call, a changed profile, group or
 * setting) is refused before it reaches the connection. The list says what is allowed; anything else is refused.
 */
export interface Frame { tag: string; attrs: Record<string, string | undefined>; content?: unknown }

const children = (frame: Frame): Frame[] => (Array.isArray(frame.content) ? frame.content as Frame[] : []);
const has = (frame: Frame, tag: string): boolean => children(frame).some(child => child.tag === tag || has(child, tag));
/** The user part of a WhatsApp ID, with its server: `1555…:7@s.whatsapp.net` and `1555…@s.whatsapp.net` are one user. */
const userOf = (id: string | undefined): string => (id ?? '').replace(/^([^@:_]*)[^@]*@/, '$1@');

/** Requests that only read. `w:mex` is left out: it also carries changes. */
const READS: ReadonlySet<string> = new Set(['encrypt', 'usync', 'w:p', 'abt', 'privacy', 'blocklist', 'w:g2', 'w:sync:app:state', 'w:m', 'md']);
/** `set` requests a linked device cannot do without, each with the one thing it may hold. */
const SETS: Readonly<Record<string, (frame: Frame) => boolean>> = {
  passive: () => true,
  // This device's own keys.
  encrypt: () => true,
  // Where to fetch the message history from.
  'w:m': () => true,
  // Linking this device, and removing it.
  md: frame => children(frame).every(child => child.tag === 'link_code_companion_reg' || child.tag === 'remove-companion-device'),
  // Reads the names of chats; a `patch` inside would change something.
  'w:sync:app:state': frame => !has(frame, 'patch'),
  'urn:xmpp:whatsapp:dirty': () => true,
};
/** Receipts that say "this device has it" or "please send it again". `read`, `read-self` and `played` are not among them. */
const RECEIPTS: ReadonlySet<string | undefined> = new Set([undefined, 'inactive', 'sender', 'peer_msg', 'hist_sync', 'retry']);

/** Whether the owner's message with this ID goes to this chat. */
type Sends = (id: string, to: string) => boolean;
/** A group the owner has asked for, with the IDs of its members. */
export interface NewGroup { name: string; members: readonly string[] }

/** Whether this request creates exactly this group and does nothing else. */
function creates(frame: Frame, group: NewGroup | null): boolean {
  const [part, ...more] = children(frame);
  if (!group || frame.attrs.to !== '@g.us' || more.length || part?.tag !== 'create' || part.attrs.subject !== group.name) return false;
  const people = children(part);
  return people.length === group.members.length && people.every(({ tag, attrs, content }) => tag === 'participant' && !content && group.members.includes(attrs.jid ?? ''))
    && new Set(people.map(({ attrs }) => attrs.jid)).size === group.members.length;
}

function allowed(frame: Frame, own: readonly (string | null | undefined)[], sends: Sends, group: NewGroup | null): boolean {
  const { tag, attrs } = frame;
  switch (tag) {
    case 'ack':
    case 'ib': return true;
    case 'receipt': return RECEIPTS.has(attrs.type);
    // Without a type WhatsApp takes a presence as "available".
    case 'presence': return attrs.type === 'unavailable';
    // One the owner sends, to whom he sends it or to his own other devices, or a question to his own phone for a missing key or message.
    case 'message': {
      const toOwn = own.some(id => !!id && userOf(id) === userOf(attrs.to));
      return !!attrs.id && !!attrs.to && sends(attrs.id, toOwn && attrs.recipient || attrs.to) || attrs.category === 'peer' && toOwn;
    }
    case 'iq':
      if (attrs.type === 'result') return true;
      if (attrs.type === 'get') return READS.has(attrs.xmlns ?? '');
      if (attrs.type === 'set' && attrs.xmlns === 'w:g2') return creates(frame, group);
      return attrs.type === 'set' && !!attrs.xmlns && Object.hasOwn(SETS, attrs.xmlns) && SETS[attrs.xmlns]!(frame);
    default: return false;
  }
}

/** An error when `frame` may not be sent, else null. `own` are the owner's own IDs; `sends` knows his messages, `group` is the one he is creating now. */
export function refuseFrame(frame: Frame, own: readonly (string | null | undefined)[], sends: Sends = () => false, group: NewGroup | null = null): Error | null {
  if (allowed(frame, own, sends, group)) return null;
  const what = [frame.tag, frame.attrs.type, frame.attrs.xmlns].filter(Boolean).join(' ');
  return new Error(`GBrain sends nothing to WhatsApp by itself, so it did not send "${what}".`);
}
