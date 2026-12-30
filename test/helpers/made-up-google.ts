/** Gmail, contacts and a calendar on this machine that answer as Google does, for the token `made-up`. `GBRAIN_GOOGLE_API_BASE_URL` leads there. */
import { fakeGmail, gmailFetch } from './connector-holds-fixture.ts';

export type Item = Record<string, unknown>;
export const contact = (id: string, name: string, email: string): Item => ({ resourceName: `people/${id}`, names: [{ displayName: name }], emailAddresses: [{ value: email }] });
export const event = (id: string, title: string, at: number): Item => ({ id, summary: title, status: 'confirmed', start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + 3_600_000).toISOString() } });

export function madeUpGoogle(account: string) {
  const mail = fakeGmail(account);
  /** Contacts and events: all, what changed since the last list, and whether the last token still counts. */
  const people = { all: [] as Item[], changed: [] as Item[], expired: false, lists: 0 };
  const events = { all: [] as Item[], changed: [] as Item[], expired: false, lists: 0 };
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const gmail = gmailFetch(mail);
  const listed = (what: typeof people, name: string, url: URL) => {
    if (!url.searchParams.get('syncToken')) { what.lists++; if (url.searchParams.get('requestSyncToken')) what.changed = []; return answer({ [name]: what.all, nextSyncToken: 'next' }); }
    if (what.expired) { what.expired = false; return answer({ error: { code: 410, message: 'expired', status: 'FAILED_PRECONDITION' } }, 410); }
    const changed = what.changed;
    what.changed = [];
    return answer({ [name]: changed, nextSyncToken: 'next' });
  };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get('authorization') !== 'Bearer made-up') return answer({ error: { code: 401, message: 'no' } }, 401);
    if (url.pathname.startsWith('/gmail/')) return gmail(req.url);
    if (url.pathname.endsWith('/userinfo')) return answer({ email: account });
    if (url.pathname.endsWith('/people/me/connections')) return listed(people, 'connections', url);
    if (url.pathname.endsWith('/contactGroups')) return answer({ contactGroups: [] });
    const one = /\/v1\/(people\/[^/?]+)$/.exec(url.pathname)?.[1];
    if (one) { const is = people.all.find(p => p.resourceName === one); return is ? answer(is) : answer({ error: { code: 404, message: 'gone' } }, 404); }
    if (url.pathname.endsWith('/events')) {
      if (url.searchParams.get('syncToken')) return listed(events, 'items', url);
      const [from, to] = ['timeMin', 'timeMax'].map(k => Date.parse(url.searchParams.get(k)!));
      events.lists++;
      events.changed = [];
      return answer({ items: events.all.filter(e => { const at = Date.parse((e.start as { dateTime: string }).dateTime); return at >= from! && at < to!; }), nextSyncToken: 'next' });
    }
    const single = /\/events\/([^/?]+)$/.exec(url.pathname)?.[1];
    if (single) { const is = events.all.find(e => e.id === single); return is ? answer(is) : answer({ error: { code: 404, message: 'gone' } }, 404); }
    return answer({ error: { code: 400, message: `unhandled ${url.pathname}` } }, 400);
  } });
  /** A thread gets one more message, and Gmail's history says so. */
  function more(id: string, body: string, labelIds = ['INBOX']) {
    const { messages } = mail.threads.get(id)!;
    messages.push({ id: `${id}000${messages.length}`, ms: messages.at(-1)!.ms + 1000, body, labelIds });
    changed(id);
  }
  /** Gmail's history now ends after these. */
  function changed(...ids: string[]) {
    mail.profileHistoryId = String(Number(mail.profileHistoryId) + 100);
    mail.historyResponseId = String(Number(mail.profileHistoryId) + 50);
    mail.history = ids;
  }
  return { mail, people, events, more, changed, server };
}
