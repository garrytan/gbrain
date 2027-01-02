/** A 1Password Connect server on this computer, built from its published API. It serves the vaults of a `FakeOnePassword`. */
import { connectOnePassword, type OnePasswordConnect } from '../../src/core/creds/onepassword-client.ts';
import type { FakeItem, FakeOnePassword } from './fake-onepassword.ts';

const part = (said: object): string => Buffer.from(JSON.stringify(said)).toString('base64url');
export const accessToken = (name: string): string => `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ '1password.com/auuid': 'MADEUPACCOUNT', aud: ['com.1password.connect'], sub: name })}.${'madeUpSignature'.repeat(3)}`;
export const ACCESS_TOKEN = accessToken('made-up-one');
const CATEGORY: Record<string, string> = { ApiCredentials: 'API_CREDENTIAL', Password: 'PASSWORD', Login: 'LOGIN' };
const json = (body: unknown, status = 200): Response => Response.json(body as object, { status });

export class FakeConnect {
  asked: string[] = [];
  /** Given instead of an answer, as `status` or a whole answer. `writes`: only to a change. */
  answers: number | (() => Response) | null = null;
  writes: number | (() => Response) | null = null;
  /** Items its copy doesn't have yet. */
  hides = new Set<string>();
  /** What its copy has instead of the newest version. */
  older = new Map<string, FakeItem>();
  /** Does what it is asked, and then doesn't answer. */
  swallows = false;
  /** More of an item, by its ID, in Connect's own form. */
  more = new Map<string, Record<string, unknown>>();
  bodies: any[] = [];
  #versions = new Map<string, number>();
  #server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async request => await this.#answer(request) });
  readonly address = `http://127.0.0.1:${this.#server.port}`;

  constructor(readonly fake: FakeOnePassword) {}
  async stop(): Promise<void> { await this.#server.stop(true); }
  /** Through the real client when a Connect server is asked, and otherwise to the vault in memory. */
  readonly connect: OnePasswordConnect = (token, asked, server) => server === null || server === undefined ? this.fake.connect(token, asked) : connectOnePassword(token, asked, server);

  #shown(item: FakeItem, whole: boolean): object {
    const was = this.older.get(item.id) ?? item, more = this.more.get(item.id);
    return {
      id: was.id, title: was.title, category: CATEGORY[was.category] ?? was.category, tags: was.tags, version: this.#versions.get(was.id) ?? 1, vault: { id: 'vault-1' },
      createdAt: '2026-01-01T00:00:00Z', updatedAt: was.updated_at.replace('.000Z', '.734512Z'), lastEditedBy: 'MADEUP', ...(whole ? { fields: [...was.fields.map(({ id, value }) => ({ id, label: id, type: 'CONCEALED', value })), { id: 'notesPlain', type: 'STRING', purpose: 'NOTES', label: 'notesPlain' }], ...more } : {}),
    };
  }

  async #answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url), { method } = request, writes = method !== 'GET';
    this.asked.push(`${method} ${pathname}`);
    if (request.headers.get('authorization') !== `Bearer ${ACCESS_TOKEN}`) return json({ status: 401, message: 'Invalid token signature' }, 401);
    for (const given of [this.answers, writes ? this.writes : null]) if (given !== null) return typeof given === 'function' ? given() : json({ status: given, message: 'made up' }, given);
    const [, v1, , vaultId, what, id] = pathname.split('/') as [string, string, string, string?, string?, string?];
    if (v1 !== 'v1') return new Response('404 page not found', { status: 404 });
    if (!vaultId) return json(this.fake.vaults.map(({ id, name, items = [] }) => ({ id, name, items: items.length, type: 'USER_CREATED' })));
    const vault = this.fake.vaults.find(v => v.id === vaultId), items = vault?.items;
    if (!items || what !== 'items') return json({ status: 403, message: `vault ${vaultId} is not in scope` }, 403);
    const now = new Date(this.fake.now).toISOString(), body: any = writes ? await request.json() : null;
    if (body) this.bodies.push(body);
    if (!id) {
      if (method === 'GET') return json(items.filter(item => !this.hides.has(item.id)).map(item => this.#shown(item, false)));
      const made: FakeItem = { id: `made-${this.asked.length}`, title: body.title, category: 'ApiCredentials', tags: body.tags, updated_at: now, fields: body.fields.map(({ id, value }: { id: string; value: string }) => ({ id, value })) };
      items.push(made);
      return this.swallows ? new Response('bad gateway', { status: 502 }) : json(this.#shown(made, true));
    }
    const item = items.find(i => i.id === id);
    if (!item || this.hides.has(id)) return json({ status: 404, message: `item ${id} not found` }, 404);
    if (method === 'GET') return json(this.#shown(item, true));
    if (method !== 'PUT') return json({ status: 405 }, 405);
    if (body.version !== (this.#versions.get(id) ?? 1)) return json({ status: 400, message: 'Network: (DB: (409) (Conflict), Internal server conflict.)' }, 400);
    this.#versions.set(id, body.version + 1);
    for (const field of item.fields) field.value = body.fields.find((f: { id: string }) => f.id === field.id).value;
    item.updated_at = now;
    return this.swallows ? new Response('bad gateway', { status: 502 }) : json(this.#shown(item, true));
  }
  /** Somebody changed it, and this server's copy has that. */
  changed(id: string): void { this.#versions.set(id, (this.#versions.get(id) ?? 1) + 1); }
}
