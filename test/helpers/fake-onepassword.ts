/** A 1Password vault in memory. It counts what is asked, and can fail the way the real one does. */
import type { OnePasswordClient, OnePasswordField } from '../../src/core/creds/onepassword-client.ts';

export const TOKEN = `ops_${'fakeServiceAccountToken'.repeat(3)}`;
export interface FakeItem { id: string; title: string; category: string; tags: string[]; updated_at: string; fields: OnePasswordField[] }

export class FakeOnePassword {
  vaults: Array<{ id: string; name: string; items?: FakeItem[] }> = [{ id: 'vault-1', name: 'GBrain', items: [] }];
  /** Thrown by the next calls, as the library does. */
  fails: unknown = null;
  /** Items 1Password lists but doesn't hand over. */
  withheld = new Set<string>();
  calls: string[] = [];
  /** Other tokens that work, each with the vaults it opens. */
  tokens: Record<string, string[]> = {};
  /** Thrown by writes only, as the library does. */
  writeFails: unknown = null;
  archived: FakeItem[] = [];
  now = Date.parse('2027-01-02T10:00:00.000Z');
  get items(): FakeItem[] { return this.vaults[0]!.items!; }

  connect = async (token: string, asked = () => {}): Promise<OnePasswordClient> => {
    this.calls.push('sign in'); asked();
    if (this.fails) throw this.fails;
    const opens = this.tokens[token] ?? (token === TOKEN ? this.vaults.map(v => v.id) : undefined);
    if (!opens) throw new Error(`invalid service account token, please make sure you provide a valid service account token: ${token}`);
    const guard = (name: string) => { this.calls.push(name); asked(); if (this.fails) throw this.fails; };
    return {
      vaults: async () => { guard('vaults'); return this.vaults.filter(v => opens.includes(v.id)).map(({ id, name, items = [] }) => ({ id, name, items: items.length })); },
      items: async vaultId => { guard('items'); return this.vaults.find(v => v.id === vaultId)!.items!.map(({ fields: _, ...item }) => structuredClone(item)); },
      fields: async (vaultId, ids) => {
        guard(`fields ${[...ids].sort().join(',')}`);
        return new Map(this.vaults.find(v => v.id === vaultId)!.items!.filter(i => ids.includes(i.id) && !this.withheld.has(i.id)).map(i => [i.id, { updated_at: i.updated_at, fields: structuredClone(i.fields) }]));
      },
      create: async (vaultId, { title, tags, key }) => {
        guard(`create ${title}`); if (this.writeFails) throw this.writeFails;
        const item: FakeItem = { id: `made-${this.calls.length}`, title, category: 'ApiCredentials', tags, updated_at: new Date(this.now).toISOString(), fields: [{ id: 'credential', value: key }] };
        this.vaults.find(v => v.id === vaultId)!.items!.push(item);
        return { id: item.id, updated_at: item.updated_at };
      },
      change: async (vaultId, { id, updated_at }, field, value) => {
        guard(`change ${id}`);
        const item = this.vaults.find(v => v.id === vaultId)!.items!.find(i => i.id === id)!;
        if (item.updated_at !== updated_at) return null;
        if (this.writeFails) throw this.writeFails;
        item.fields.find(f => f.id === field)!.value = value; item.updated_at = new Date(this.now).toISOString();
        return { id, updated_at: item.updated_at };
      },
      archive: async (vaultId, { id, updated_at }) => {
        guard(`archive ${id}`);
        const items = this.vaults.find(v => v.id === vaultId)!.items!, item = items.find(i => i.id === id)!;
        if (item.updated_at !== updated_at) return false;
        if (this.writeFails) throw this.writeFails;
        this.archived.push(...items.splice(items.indexOf(item), 1));
        return true;
      },
    };
  };

  add(title: string, tags: string | string[], value: string, category = 'ApiCredentials', id = `item-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`): FakeItem {
    const item: FakeItem = { id, title, category, tags: [tags].flat(), updated_at: new Date(this.now).toISOString(), fields: [{ id: category === 'Password' ? 'password' : 'credential', value }] };
    this.items.push(item);
    return item;
  }
  edit(item: FakeItem, change: Partial<FakeItem> & { value?: string }): void {
    const { value, ...rest } = change;
    Object.assign(item, rest, { updated_at: new Date(this.now).toISOString() });
    if (value !== undefined) item.fields[0]!.value = value;
  }
  drop(item: FakeItem): void { this.items.splice(this.items.indexOf(item), 1); }
}
