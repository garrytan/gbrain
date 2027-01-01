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
  now = Date.parse('2027-01-02T10:00:00.000Z');
  get items(): FakeItem[] { return this.vaults[0]!.items!; }

  connect = async (token: string): Promise<OnePasswordClient> => {
    this.calls.push('sign in');
    if (this.fails) throw this.fails;
    if (token !== TOKEN) throw new Error(`invalid service account token, please make sure you provide a valid service account token: ${token}`);
    const guard = (name: string) => { this.calls.push(name); if (this.fails) throw this.fails; };
    return {
      vaults: async () => { guard('vaults'); return this.vaults.map(({ id, name, items = [] }) => ({ id, name, items: items.length })); },
      items: async vaultId => { guard('items'); return this.vaults.find(v => v.id === vaultId)!.items!.map(({ fields: _, ...item }) => structuredClone(item)); },
      fields: async (vaultId, ids) => {
        guard(`fields ${[...ids].sort().join(',')}`);
        return new Map(this.vaults.find(v => v.id === vaultId)!.items!.filter(i => ids.includes(i.id) && !this.withheld.has(i.id)).map(i => [i.id, { updated_at: i.updated_at, fields: structuredClone(i.fields) }]));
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
