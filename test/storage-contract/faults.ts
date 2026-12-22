/**
 * One planted fault at a time, placed between a scenario and any engine by
 * changing requests or answers. A scenario that misses its fault proves nothing.
 */
import { claimsIn, FACTS_BEGIN, slugOf } from './pages.ts';
import type { Adapter, Answer, Brain, Caller, OwnerPage } from './types.ts';

type Args = Record<string, any>;
/** `seen` changes what the owner's copy of a page looks like. */
type Plant = (brain: Brain) => Partial<Brain> & { seen?: (slug: string, own: OwnerPage | null) => OwnerPage | null };

const extend = (answer: Answer, text: string): Answer => ({ ...answer, text: `${answer.text}${text}` });
const refused = (code: string): Answer => ({ ok: false, code, data: null, text: JSON.stringify({ error: code }) });

/** After a save, the owner's copy and the file read as if the engine had stored `spoil(text)`. */
const spoiledBySave = (spoil: (text: string) => string): Plant => brain => {
  const saved = new Set<string>();
  return {
    async save(caller, route, page) { saved.add(page.slug); return brain.save(caller, route, page); },
    async editWord(caller, slug, revision, from, to) { saved.add(slug); return brain.editWord(caller, slug, revision, from, to); },
    seen: (slug, own) => (own && saved.has(slug) ? { ...own, text: spoil(own.text) } : own),
    async readFile(path) { const text = await brain.readFile(path); return text !== null && saved.has(slugOf(path)) ? spoil(text) : text; },
  };
};

const reduced = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '');

export const FAULTS: Record<string, Record<string, Plant>> = {
  W1: {
    'a marker quoted in code cuts the page': spoiledBySave(text => text.split(`\`${FACTS_BEGIN}\``)[0]),
    'the quote wrapper of a read is saved': spoiledBySave(text => `[quoted text]\n${text}`),
    'a number loses its zero': spoiledBySave(text => text.replace('zip: 02134', 'zip: 2134')),
    'a hidden fact is dropped': spoiledBySave(text => text.replace(/^\|.*\| private \|.*\n/gm, '')),
  },
  W2: {
    'a partial copy is accepted': brain => {
      const cut = new Map<string, string>();
      return {
        async save(caller, route, page) {
          const answer = await brain.save(caller, route, page);
          if (answer.ok) return answer;
          cut.set(page.slug, page.content);
          return { ok: true, code: null, data: null, text: '{"status":"saved"}' };
        },
        seen: (slug, own) => (own && cut.has(slug) ? { ...own, text: cut.get(slug)! } : own),
        readFile: async path => cut.get(slugOf(path)) ?? brain.readFile(path),
      };
    },
    'an edit rewrites the properties': spoiledBySave(text => text.replace(/^type: note$/m, 'type: "note"')),
  },
  W4: {
    'the last writer wins and both are told it was saved': brain => ({
      save: async (caller, route, page) => {
        const answer = await brain.save(caller, route, page);
        return answer.ok ? answer : { ok: true, code: null, data: null, text: '{"status":"saved"}' };
      },
    }),
    'one acknowledged line is dropped': () => ({ seen: (_slug, own) => own && { ...own, text: own.text.replace('Line 7 of bob.', '') } }),
  },
  I1: {
    'a move is a delete and an add': brain => {
      const fresh = new Set<string>();
      return {
        writeFile: async (path, bytes, source) => { if (!await brain.ownerPage(slugOf(path))) fresh.add(slugOf(path)); return brain.writeFile(path, bytes, source); },
        ownerVersions: async slug => (fresh.has(slug) && slug.includes('quay') ? 0 : brain.ownerVersions(slug)),
      };
    },
    'a typed link is lost when the page that holds it is edited': brain => {
      let edits = 0;
      return {
        writeFile: async (path, bytes, source) => { if (path.startsWith('people/')) edits++; return brain.writeFile(path, bytes, source); },
        ownerLinks: async slug => (await brain.ownerLinks(slug)).filter(link => edits < 2 || !link.includes('works_at')),
      };
    },
  },
  I3: {
    'a rebuilt page loses the accent of its name': brain => {
      let saved = false;
      return {
        ownerCall: async (tool, args) => {
          if (tool === 'put_page') saved = true;
          const answer = await brain.ownerCall(tool, args);
          return tool === 'list_pages' && !saved ? { ...answer, data: JSON.parse(JSON.stringify(answer.data).replaceAll('café', 'cafe')) } : answer;
        },
      };
    },
    'a second import doubles the facts': brain => {
      let imports = 0;
      return { sync: () => { imports++; return brain.sync(); }, seen: (_slug, own) => own && (imports > 2 ? { ...own, facts: [...own.facts, ...own.facts] } : own) };
    },
  },
  I4: {
    'the second file overwrites the first': brain => ({ ownerPage: async (slug, source) => brain.ownerPage(slug, slug === 'notes/shared-name' ? 'second' : source) }),
  },
  D2: {
    'reading the note again brings the old fact back': brain => {
      let old: { id: unknown; fact: string } | undefined, back = false;
      return {
        sync: async () => { const said = await brain.sync(); back = !!old; return said; },
        ownerCall: async (tool, args: Args) => {
          if (tool === 'remember' && args.replaces) old = (await brain.ownerCall('recall', { entity: args.entity })).data.facts.find((f: { id: unknown }) => String(f.id) === args.replaces);
          const answer = await brain.ownerCall(tool, args);
          return tool === 'recall' && back ? { ...answer, data: { ...answer.data, facts: [...answer.data.facts, old] } } : answer;
        },
      };
    },
  },
  I2: {
    'names are compared as a-z0-9': brain => {
      const first = new Map<string, string>();
      return {
        ownerCall: async (tool, args: Args) => {
          if (!args.entity) return brain.ownerCall(tool, args);
          if (!first.has(reduced(args.entity))) first.set(reduced(args.entity), args.entity);
          return brain.ownerCall(tool, { ...args, entity: first.get(reduced(args.entity)) });
        },
      };
    },
    'maintenance merges two pages': brain => {
      const written: string[] = [];
      const merged = new Set<string>();
      return {
        writeFile: async (path, bytes) => { written.push(path); return brain.writeFile(path, bytes); },
        maintain: async () => {
          await brain.maintain();
          written.forEach((path, i) => { if (written.findIndex(p => reduced(p) === reduced(path)) < i) merged.add(path); });
        },
        seen: (slug, own) => (merged.has(`${slug}.md`) ? null : own),
        readFile: async path => (merged.has(path) ? null : brain.readFile(path)),
      };
    },
  },
  D1: {
    'extraction saves a forgotten fact again': brain => {
      const files = new Map<string, string>();
      let forgot = false, back = false;
      return {
        writeFile: async (path, bytes) => { files.set(path, bytes); return brain.writeFile(path, bytes); },
        sync: async () => { const said = await brain.sync(); back = forgot; return said; },
        ownerCall: async (tool, args) => {
          const answer = await brain.ownerCall(tool, args);
          if (tool === 'forget') forgot = true;
          return tool === 'recall' && back ? extend(answer, JSON.stringify([...files.values()].flatMap(claimsIn))) : answer;
        },
      };
    },
    'a file that reappears brings its deleted page back': brain => {
      const deleted = new Set<string>();
      const back = new Map<string, string>();
      return {
        ownerCall: async (tool, args: Args) => {
          if (tool === 'delete_page') deleted.add(args.slug);
          if (tool === 'restore_page') deleted.delete(args.slug);
          return brain.ownerCall(tool, args);
        },
        writeFile: async (path, bytes) => { if (deleted.has(slugOf(path))) back.set(slugOf(path), bytes); return brain.writeFile(path, bytes); },
        call: async (caller: Caller, tool, args: Args) => {
          const text = tool === 'get_page' ? back.get(args.slug) : undefined;
          return text ? { ok: true, code: null, data: { content: text }, text } : brain.call(caller, tool, args);
        },
      };
    },
    'a stale save revives a deleted page': brain => {
      const revived = new Map<string, Answer>();
      return {
        save: async (caller, route, page) => {
          const answer = await brain.save(caller, route, page);
          if (await brain.ownerPage(page.slug)) return answer;
          const saved: Answer = { ok: true, code: null, data: { ...page }, text: JSON.stringify(page) };
          revived.set(page.slug, saved);
          return saved;
        },
        call: async (caller: Caller, tool, args: Args) => (tool === 'get_page' && revived.get(args.slug)) || brain.call(caller, tool, args),
      };
    },
    'a fact two notes state goes with one of them': brain => {
      const lost: string[] = [];
      return {
        ownerCall: async (tool, args: Args) => {
          if (tool === 'delete_page') lost.push(...claimsIn((await brain.ownerPage(args.slug))?.text ?? '').map(c => c.claim));
          const answer = await brain.ownerCall(tool, args);
          return tool === 'recall' ? { ...answer, text: lost.reduce((text, claim) => text.replaceAll(claim, ''), answer.text) } : answer;
        },
      };
    },
  },
};

export function plant(adapter: Adapter, fault: Plant): Adapter {
  return {
    ...adapter,
    open: async () => {
      const brain = await adapter.open();
      const { seen, ...changed } = fault(brain);
      if (seen) {
        changed.ownerPage = async (slug, source) => seen(slug, await brain.ownerPage(slug, source));
        changed.ownerPages = async (slugs, source) => (await brain.ownerPages(slugs, source)).map((own, i) => seen(slugs[i], own));
      }
      return new Proxy(brain, {
        get(target, key) {
          if (key in changed) return changed[key as keyof Brain];
          const value = target[key as keyof Brain];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}
