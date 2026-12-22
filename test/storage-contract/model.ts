/**
 * A small in-memory store that keeps the contract's promises. It is not an
 * engine and proves nothing about one: it shows that every scenario can be
 * passed, and gives the planted faults of faults.ts something correct to break.
 */
import { randomUUID } from 'node:crypto';
import { claimsIn, FACTS_BEGIN, FACTS_END, slugOf, TAKES_BEGIN, TAKES_END } from './pages.ts';
import type { Adapter, Answer, Brain, Caller, SavedPage } from './types.ts';

interface Page { text: string; revision: string; deleted: boolean; earlier: number }
interface Fact { id: number; entity: string; claim: string; sources: Set<string>; forgotten: boolean; replacedBy?: number }
interface Link { from: string; to: string; type: string; since: string }

const property = (text: string, key: string) => text.match(new RegExp(`^${key}:\\s*(.*?)\\r?$`, 'm'))?.[1];
const titleOf = (slug: string, text: string) => { const t = property(text, 'title') ?? slug; return t.startsWith('"') ? JSON.parse(t) as string : t; };
const tagsOf = (text: string) => property(text, 'tags')?.replace(/[[\]]/g, '').split(',').map(t => t.trim()).filter(Boolean) ?? [];
const sameName = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
const isPrivateRow = (line: string) => /^\|.*\| private \|/.test(line);
const rows = (text: string, begin: string, end: string) => {
  const table = text.match(new RegExp(`^${begin}\\r?\\n([\\s\\S]*?)^${end}`, 'm'))?.[1] ?? '';
  return table.split('\n').slice(2).map(row => row.split('|')[2]?.trim()).filter((c): c is string => !!c && !c.startsWith('~~'));
};
const eventsOf = (text: string) => [...text.matchAll(/^- \*\*(.+?)\*\* \| (.+)$/gm)].map(m => `${m[1]}: ${m[2]}`);

class ModelBrain implements Brain {
  readonly saveRoutes = ['put_page', 'upload'];
  private pages = new Map<string, Page>();
  private files = new Map<string, string>();
  private imported = new Map<string, string>();
  private facts: Fact[] = [];
  private links: Link[] = [];
  /** Old name of a moved page to its new one. */
  private moved = new Map<string, string>();
  private requests = new Map<string, Answer>();

  /** The page an exact name or slug means; otherwise the name itself. */
  private entity(name: string): string {
    if (this.pages.has(name)) return name;
    for (const [slug, p] of this.pages) if (!p.deleted && sameName(titleOf(slug, p.text), name)) return slug;
    return name.normalize('NFC');
  }

  private live(slug: string) { return this.pages.get(slug)?.deleted === false; }
  private get livePages() { return [...this.pages].filter(([, p]) => !p.deleted); }

  private shown(text: string): string { return text.split('\n').filter(line => !isPrivateRow(line)).join('\n'); }

  private answer(data: unknown): Answer { return { ok: true, code: null, data, text: JSON.stringify(data) }; }
  private refuse(code: string, message: string): Answer { return { ok: false, code, data: null, text: JSON.stringify({ error: code, message }) }; }

  /** Everything a write needs before it may change a page; null when it may. */
  private stopped(args: Record<string, any>): Answer | null {
    if (!this.live(args.slug)) return this.refuse('not_found', `no page ${args.slug}`);
    if (args.expected_revision !== undefined && args.expected_revision !== this.pages.get(args.slug)!.revision) return this.refuse('revision_conflict', 'the page changed since it was read');
    return null;
  }

  private linksOf(slug: string): Link[] {
    const now = (name: string): string => (this.moved.has(name) ? now(this.moved.get(name)!) : name);
    const written = [...this.pages].filter(([, p]) => !p.deleted).flatMap(([from, p]) => [...p.text.matchAll(/\[\[(.+?)\]\]/g)].map(m => ({ from, to: now(m[1]), type: 'mentions', since: '' })));
    return [...this.links, ...written].filter(l => l.from === slug || l.to === slug);
  }

  private ask(caller: Caller | 'owner', tool: string, args: Record<string, any>): Answer {
    const missing = this.refuse('not_found', `no page ${args.slug}`);
    switch (tool) {
      case 'get_page': {
        const p = this.pages.get(args.slug);
        if (!this.live(args.slug) && !(p && caller === 'owner' && args.include_deleted)) return missing;
        return this.answer({ slug: args.slug, revision: p!.revision, content: caller === 'owner' ? p!.text : this.shown(p!.text) });
      }
      case 'search': {
        return this.answer({ hits: this.livePages.filter(([, p]) => p.text.includes(args.query)).map(([slug, p]) => ({ slug, title: titleOf(slug, p.text) })) });
      }
      case 'list_pages': return this.answer({ pages: this.livePages.filter(([, p]) => !args.tag || tagsOf(p.text).includes(args.tag)).map(([slug]) => slug) });
      case 'recall': {
        const subject = args.entity && this.entity(args.entity);
        const facts = this.facts.filter(f => !f.forgotten && (!f.replacedBy || args.include_expired) && (!subject || f.entity === subject) && (!args.query || f.claim.includes(args.query)));
        return this.answer({ facts: facts.map(f => ({ id: f.id, fact: f.claim, superseded_by: f.replacedBy ?? null })) });
      }
      case 'remember': {
        const fact = this.learn(this.entity(args.entity), args.fact, 'remembered');
        const old = this.facts.find(f => String(f.id) === args.replaces);
        if (old) old.replacedBy = fact.id;
        return this.answer({ status: 'saved' });
      }
      case 'forget': {
        const fact = this.facts.find(f => String(f.id) === args.id);
        if (!fact) return this.refuse('not_found', 'no such fact');
        fact.forgotten = true;
        return this.answer({ status: 'forgotten' });
      }
      case 'delete_page': {
        if (!this.live(args.slug)) return missing;
        this.pages.get(args.slug)!.deleted = true;
        this.files.delete(`${args.slug}.md`);
        this.imported.delete(args.slug);
        this.unlearn(args.slug);
        return this.answer({ status: 'deleted' });
      }
      case 'restore_page': {
        const p = this.pages.get(args.slug);
        if (!p?.deleted) return missing;
        this.store(args.slug, p.text);
        for (const { entity, claim } of claimsIn(p.text)) this.learn(this.entity(entity), claim, args.slug);
        return this.answer({ status: 'restored' });
      }
      case 'put_page': {
        const p = this.pages.get(args.slug);
        if (caller === 'owner') {
          if (p && !p.deleted && args.expected_revision !== p.revision) return this.refuse('revision_conflict', 'the page changed since it was read');
          this.store(args.slug, args.content);
          this.relearn(args.slug, args.content);
          return this.answer({ status: 'saved' });
        }
        if (!args.expected_revision) {
          if (p || this.files.has(`${args.slug}.md`)) return this.refuse('name_unavailable', 'this name cannot be used');
          this.store(args.slug, args.content);
          return this.answer({ status: 'saved' });
        }
        const stop = this.stopped(args);
        if (stop) return stop;
        if (args.content === this.shown(p!.text)) return this.answer({ status: 'unchanged' });
        const [seen, sent, kept] = [this.shown(p!.text).split('\n'), String(args.content).split('\n'), p!.text.split('\n')];
        if (args.shorten) {
          let next = 0;
          this.store(args.slug, kept.filter(line => isPrivateRow(line) || (line === sent[next] && ++next)).join('\n'));
          return this.answer({ status: 'updated' });
        }
        if (seen.length !== sent.length) return this.refuse('partial_copy', 'the lines sent do not line up with the page');
        let at = 0;
        this.store(args.slug, kept.map(line => (isPrivateRow(line) ? line : sent[at++])).join('\n'));
        return this.answer({ status: 'updated' });
      }
      case 'edit_page': {
        const stop = this.stopped(args);
        if (stop) return stop;
        const text = this.pages.get(args.slug)!.text;
        this.store(args.slug, args.edits.reduce((t: string, e: { old_text: string; new_text: string }) => t.replace(e.old_text, e.new_text), text));
        return this.answer({ status: 'updated' });
      }
      case 'append_page': {
        const stop = this.stopped(args);
        if (stop) return stop;
        this.store(args.slug, `${this.pages.get(args.slug)!.text}${args.text}`);
        return this.answer({ status: 'updated' });
      }
      case 'add_link': {
        if (!this.live(args.from) || !this.live(args.to)) return this.refuse('not_found', 'no such page');
        this.links.push({ from: args.from, to: args.to, type: args.link_type, since: args.valid_from ?? '' });
        return this.answer({ status: 'ok' });
      }
    }
    return this.refuse('unknown_tool', tool);
  }

  private store(slug: string, text: string) {
    const before = this.pages.get(slug);
    this.pages.set(slug, { text, revision: randomUUID(), deleted: false, earlier: before ? before.earlier + 1 : 0 });
    this.files.set(`${slug}.md`, text);
    this.imported.set(slug, text);
  }

  private learn(entity: string, claim: string, source: string): Fact {
    const known = this.facts.find(f => f.entity === entity && f.claim === claim);
    if (known) { known.sources.add(source); if (source === 'remembered') known.forgotten = false; return known; }
    const fact = { id: this.facts.length + 1, entity, claim, sources: new Set([source]), forgotten: false };
    this.facts.push(fact);
    return fact;
  }

  private move(from: string, to: string, text: string) {
    const page = this.pages.get(from)!;
    this.pages.set(to, { ...page, text, earlier: page.earlier + (text === page.text ? 0 : 1) });
    this.pages.delete(from);
    this.imported.delete(from);
    this.imported.set(to, text);
    this.moved.set(from, to);
    for (const link of this.links) { if (link.from === from) link.from = to; if (link.to === from) link.to = to; }
    for (const f of this.facts) { if (f.entity === from) f.entity = to; if (f.sources.delete(from)) f.sources.add(to); }
  }

  private relearn(slug: string, text: string) {
    this.unlearn(slug);
    for (const { entity, claim } of claimsIn(text)) this.learn(this.entity(entity), claim, slug);
  }

  private unlearn(source: string) {
    for (const f of this.facts) f.sources.delete(source);
    this.facts = this.facts.filter(f => f.forgotten || f.replacedBy || f.sources.size);
  }

  async call(caller: Caller, tool: string, args: Record<string, unknown>) { return this.ask(caller, tool, args); }
  async save(caller: Caller, _route: string, p: SavedPage) {
    return this.ask(caller, 'put_page', { slug: p.slug, content: p.content, expected_revision: p.revision });
  }
  async editWord(caller: Caller, slug: string, revision: string, from: string, to: string) {
    const read = this.ask(caller, 'get_page', { slug });
    return read.ok ? this.ask(caller, 'put_page', { slug, expected_revision: revision, content: read.data.content.replace(from, to) }) : read;
  }
  async partialReads(caller: Caller, slug: string) {
    const lines: string[] = this.ask(caller, 'get_page', { slug }).data.content.split('\n');
    return [{ kind: 'a window', content: lines.slice(0, 20).join('\n') }, { kind: 'the reading view', content: lines.slice(lines.indexOf('---', 1) + 2).join('\n') }];
  }
  async shorten(caller: Caller, p: SavedPage) {
    return this.ask(caller, 'put_page', { slug: p.slug, content: p.content, expected_revision: p.revision, shorten: true });
  }
  async append(caller: Caller, slug: string, text: string, requestId: string) {
    const answer = this.requests.get(requestId) ?? this.ask(caller, 'append_page', { slug, text });
    this.requests.set(requestId, answer);
    return answer;
  }
  async settled(_caller: Caller, answer: Answer) { return answer; }
  async ownerLinks(slug: string) { return this.linksOf(slug).map(l => `${l.from === slug ? `to ${l.to}` : `from ${l.from}`}, ${l.type} ${l.since}`).sort(); }
  async ownerVersions(slug: string) { return this.pages.get(slug)?.earlier ?? 0; }
  async ownerPage(slug: string, source?: string) {
    const p = this.pages.get(source ? `${source}:${slug}` : slug);
    return p && !p.deleted ? {
      text: p.text, facts: rows(p.text, FACTS_BEGIN, FACTS_END), takes: rows(p.text, TAKES_BEGIN, TAKES_END), events: eventsOf(p.text), tags: tagsOf(p.text),
    } : null;
  }
  async ownerPages(slugs: readonly string[]) { return Promise.all(slugs.map(slug => this.ownerPage(slug))); }
  async ownerCall(tool: string, args: Record<string, unknown>) { return this.ask('owner', tool, args); }

  async writeFile(path: string, bytes: string, source?: string) { this.files.set(source ? `${source}:${path}` : path, bytes); }
  async readFile(path: string, source?: string) { return this.files.get(source ? `${source}:${path}` : path) ?? null; }
  async listFiles() { return [...this.files.keys()].sort(); }
  async touchFiles() {}
  async addSource() {}
  async removeFile(path: string, source?: string) { this.files.delete(source ? `${source}:${path}` : path); }
  async sync() {
    const held = [...this.files.keys()].filter(path => this.pages.get(slugOf(path))?.deleted);
    const said: string[] = [];
    for (const [slug, old] of [...this.imported]) {
      if (this.files.has(`${slug}.md`)) continue;
      const added = [...this.files].filter(([path]) => !this.imported.has(slugOf(path)));
      const same = (key: string) => (text: string) => property(old, key) !== undefined && property(old, key) === property(text, key);
      const to = added.find(([, text]) => text === old) ?? added.find(([, text]) => same('id')(text) || same('title')(text));
      if (to) this.move(slug, slugOf(to[0]), to[1]);
      else if (added.length) said.push(`a new page starts at ${added.map(([path]) => path)}; ${slug} keeps what it had`);
    }
    const changed = [...this.files].filter(([path, text]) => !held.includes(path) && this.imported.get(slugOf(path)) !== text);
    for (const [path, text] of changed) this.store(slugOf(path), text);
    for (const [path, text] of changed) this.relearn(slugOf(path), text);
    for (const slug of [...this.imported.keys()]) if (!this.files.has(`${slug}.md`)) this.ask('owner', 'delete_page', { slug });
    return `${said.join('\n')}\n${changed.length} file(s) imported; held because their page was deleted: ${held.join(', ')}`;
  }
  async maintain() {}
  async close() {}
}

export const model: Adapter = {
  engine: 'model', version: '1',
  capabilities: new Set(['members', 'file-sync', 'extraction', 'maintenance'] as const),
  open: async () => new ModelBrain(),
};
