/**
 * A made-up brain of any size, as Markdown files in Git repositories. Everything in it is invented, and the same number and seed give the same files.
 *
 * Every sentence has a word of its own (`q1x2y3`), so a search for it has one right answer, and `vectorOf` gives each passage a place near the others
 * of its topic. The question that `askLike` makes has the same place and shares no word with the passage: only a search by meaning finds that.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Writable } from 'node:stream';

export const DIMS = 1024;
const TOPICS = 4000;
export const SOURCES = ['default', 'team', 'archive', 'alice', 'vault'] as const;
export type SourceName = typeof SOURCES[number];
/** `vault` is the owner's alone as a whole. `alice` is a member's own. The others are open, and some of their pages are private. */
const SHARES = [0.55, 0.8, 0.95, 0.98, 1];
export const OWNER = 'olga';
/** Who a source belongs to, as the engine's own rows say it. */
export const COPIES: Partial<Record<SourceName, object>> = { alice: { owners: ['alice'] }, vault: { private_to: 'owner' } };
export const MEMBERS = [OWNER, 'alice', 'bob', 'carol'];

export class Random {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  next(): number { this.s = (this.s + 0x6d2b79f5) >>> 0; let t = this.s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  below(n: number): number { return Math.floor(this.next() * n); }
  gauss(): number { return Math.sqrt(-2 * Math.log(1 - this.next())) * Math.cos(2 * Math.PI * this.next()); }
}
const mix = (a: number, b: number) => (Math.imul(a + 1, 2654435761) ^ Math.imul(b + 1, 40503)) >>> 0;

const PARTS = ['ba', 'ce', 'di', 'fo', 'gu', 'ha', 'je', 'ki', 'lo', 'mu', 'na', 'pe', 'ri', 'so', 'tu', 'va', 'we', 'xi', 'yo', 'zu', 'sta', 'tre', 'pli', 'cro', 'nd', 'rk', 'st', 'ns'];
const word = (n: number) => { let w = ''; for (let k = n + 30; k; k = Math.floor(k / PARTS.length)) w += PARTS[k % PARTS.length]; return w; };
const WORDS = Array.from({ length: 60_000 }, (_, i) => word(i));
const SAID = (() => { const r = new Random(7); return Array.from({ length: 40_000 }, () => Array.from({ length: 6 + r.below(16) }, () => WORDS[Math.max(0, Math.floor(WORDS.length ** r.next()) - 1)]!).join(' ')); })();
export const topicWord = (t: number) => `topic${t.toString(36)}zu`;
export const askLike = (word: string, topic: number) => `like${word}t${topic.toString(36).padStart(3, '0')}`;

/** How many pages each kind has, the largest first. Mail lies in folders by month, everything else in one folder each. */
const KINDS: [kind: string, folder: string, upTo: number][] = [['email', 'mail', 0.3], ['person', 'people', 0.48], ['atom', 'atoms', 0.64], ['note', 'notes', 0.76], ['company', 'companies', 0.86], ['meeting', 'meetings', 0.94], ['concept', 'concepts', 1]];

const capital = (w: string) => w[0]!.toUpperCase() + w.slice(1);
const FIRST = Array.from({ length: 400 }, (_, i) => capital(word(2000 + 37 * i)));
/** Titles that very many pages of a real brain share. */
const USUAL: Record<string, string[]> = { meeting: ['Weekly sync', 'Team meeting', 'Standup', 'Board meeting', 'Planning', 'Office hours', 'Review', 'Dinner'], note: ['Notes', 'Ideas', 'Todo', 'Untitled', 'Draft', 'Reading list'], email: ['Re: introduction', 'Re: invoice', 'Your receipt', 'Newsletter', 'Re: schedule'] };

export interface Made { source: SourceName; path: string; slug: string; isPrivate: boolean; title: string; aliases: string[]; topic: number; text: string; /** Each sentence's own word, and those of the private rows, which no search finds. */ words: string[]; hidden: string[] }
export class Brain {
  /**
   * `links`: how many a place in the text has that has any. `named`: people and companies have names and other names, many pages share a title, and
   * the text speaks of people by name, as in a real brain.
   */
  constructor(readonly pages: number, readonly seed = 1, readonly links = 1, readonly named = false) {}
  /** What a page is called in a `named` brain. Few people have the most common first names, and some share the whole name. */
  called(i: number, kind: string): { title: string; aliases: string[] } | null {
    const r = new Random(mix(i, this.seed + 5)), some = (n: number) => WORDS[Math.floor(n ** r.next() * WORDS.length / n) % WORDS.length]!;
    if (kind === 'person') {
      const first = FIRST[Math.floor(r.next() ** 2 * FIRST.length)]!, last = capital(some(30_000));
      return { title: `${first} ${last}`, aliases: r.next() < 0.3 ? [first, `${first[0]}. ${last}`, `@${first.toLowerCase()}${i.toString(36)}`] : [] };
    }
    if (kind === 'company') { const a = capital(some(20_000)), b = capital(some(500)); return { title: `${a} ${b}`, aliases: r.next() < 0.3 ? [a, `${a[0]}${b[0]}${i.toString(36)}`.toUpperCase()] : [] }; }
    if (kind === 'concept') return { title: capital(some(60_000)), aliases: [] };
    const usual = USUAL[kind];
    return usual && r.next() < 0.4 ? { title: usual[Math.floor(r.next() ** 2 * usual.length)]!, aliases: [] } : null;
  }
  /** Somebody whom the text speaks of. Most of it is about few. */
  somebody(r: Random): number { for (;;) { const i = Math.floor(r.next() ** 3 * this.pages); if (this.place(i).kind === 'person') return i; } }
  /** Where a page is, without making it. */
  place(i: number) {
    const r = new Random(mix(i, this.seed));
    const s = r.next(), k = r.next(), source = SOURCES[SHARES.findIndex(x => s < x)]!, [kind, folder] = KINDS.find(x => k < x[2])!;
    const name = `${kind}-${i.toString(36)}-example`, month = `202${r.below(7)}/${String(1 + r.below(12)).padStart(2, '0')}`;
    const slug = kind === 'email' ? `${folder}/${month}/${name}` : `${folder}/${name}`;
    return { source, kind, slug, path: `${slug}.md`, isPrivate: source === 'vault' || r.next() < 0.02, topic: r.below(TOPICS), r };
  }
  make(i: number): Made {
    const { source, kind, slug, path, isPrivate, topic, r } = this.place(i);
    const size = Math.min(2 << 20, Math.max(120, Math.exp(7.2 + 1.4 * r.gauss()))), words: string[] = [], hidden: string[] = [];
    const say = (into = words) => { const w = `${i.toString(36)}x${(words.length + hidden.length).toString(36)}`; into.push(w); return `${SAID[r.below(SAID.length)]} q${w}${r.next() < 0.3 ? ` ${topicWord(topic)}` : ''}.`; };
    const day = () => `202${r.below(7)}-${String(1 + r.below(12)).padStart(2, '0')}-${String(1 + r.below(28)).padStart(2, '0')}`;
    const own = `${SAID[r.below(SAID.length)]!.split(' ').slice(0, 3).join(' ')} ${i.toString(36)}`, { title, aliases } = (this.named ? this.called(i, kind) : null) ?? { title: own, aliases: [] as string[] };
    const parts = [`---\ntitle: ${title}\ntype: ${kind}\n${aliases.length > 0 ? `aliases: ${JSON.stringify(aliases)}\n` : ''}tags: [area-${r.below(30)}, ${topicWord(topic)}]\ndate: ${day()}\n${isPrivate && source !== 'vault' ? 'visibility: private\n' : ''}---\n# ${title}\n\n`];
    let length = parts[0]!.length;
    const add = (s: string) => { parts.push(s); length += s.length; };
    while (length < size * 0.85) {
      // Most links go to few pages.
      const link = r.next() < 0.45 ? ` See ${Array.from({ length: this.links }, () => `[[${this.place(Math.floor(r.next() ** 3 * this.pages)).slug}]]`).join(', ')}.` : '';
      const who = this.named && r.next() < 0.3 ? this.called(this.somebody(r), 'person')!.title : '';
      add(`${who ? `${r.next() < 0.5 ? who : who.split(' ')[0]} ` : ''}${say()}${link}${r.next() < 0.25 ? '\n\n' : ' '}`);
    }
    if (r.next() < 0.05) {
      add('\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n');
      for (let n = 1 + r.below(4), k = 1; k <= n; k++) { const own = r.next() < 0.1; add(`| ${k} | ${say(own ? hidden : words)} | fact | 1.0 | ${own ? 'private' : 'world'} | medium | ${day()} |  | made up |  |\n`); }
      add('<!--- gbrain:facts:end -->\n');
    }
    if (size > 600) { add('\n\n## Timeline\n\n'); do add(`- **${day()}** | made up — ${say()}\n`); while (length < size); }
    return { source, path, slug, isPrivate, title, aliases, topic, text: parts.join('').replace(/ +\n/g, '\n').trimEnd() + '\n', words, hidden };
  }
}

const centres = new Map<number, Float32Array>();
const noise = (() => { const r = new Random(11); return Float32Array.from({ length: 1 << 20 }, () => r.gauss()); })();
/** One that a word has says where it is, so a word gives the same place in a passage and in a question. */
export function vectorOf(text: string): Float32Array {
  const asked = /\blike([0-9a-z]+)t([0-9a-z]{3})\b/.exec(text);
  const topic = asked ? [asked[2]] : /\btopic([0-9a-z]+)zu\b/.exec(text)?.slice(1), own = asked ?? /\bq([0-9a-z]+x[0-9a-z]+)\b/.exec(text);
  const t = topic ? parseInt(topic[0]!, 36) : 0;
  let centre = centres.get(t);
  if (!centre) { const r = new Random(mix(t, 99)); centres.set(t, centre = Float32Array.from({ length: DIMS }, () => r.gauss())); }
  let h = 2166136261;
  for (const c of own?.[1] ?? text) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const r = new Random(h), a = r.below(noise.length - DIMS), b = r.below(noise.length - DIMS), out = new Float32Array(DIMS);
  let sum = 0;
  for (let i = 0; i < DIMS; i++) { const x = centre[i]! + noise[a + i]! + 0.7 * noise[b + i]!; out[i] = x; sum += x * x; }
  const f = 1 / Math.sqrt(sum);
  for (let i = 0; i < DIMS; i++) out[i]! *= f;
  return out;
}

/** The brain as it was made, without what a measurement saved into it. */
export function asMade(root: string): void { for (const source of SOURCES) { run('git', ['reset', '-q', '--hard', 'made'], join(root, source)); run('git', ['clean', '-qfdx'], join(root, source)); } }

export function run(program: string, args: string[], cwd?: string): string {
  const p = Bun.spawnSync([program, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', maxBuffer: 1 << 30 });
  if (p.exitCode !== 0) throw new Error(`${program} ${args.join(' ')}: ${p.stderr.toString().slice(-2000)}`);
  return p.stdout.toString();
}

interface Repo { dir: string; p: ChildProcessByStdio<Writable, null, null>; files: Made[]; commits: number }
/** The brain as one repository for each source, committed in pieces of 5,000 files as a brain grows. */
export async function write(root: string, brain: Brain): Promise<void> {
  const gits = new Map(SOURCES.map(source => {
    const dir = join(root, source);
    mkdirSync(dir, { recursive: true });
    run('git', ['init', '-q', '-b', 'main', '.'], dir);
    run('git', ['config', 'user.name', 'person'], dir);
    run('git', ['config', 'user.email', 'person@example.com'], dir);
    const p = spawn('git', ['fast-import', '--quiet'], { cwd: dir, stdio: ['pipe', 'ignore', 'inherit'] });
    return [source, { dir, p, files: [] as Made[], commits: 0 }] as [SourceName, Repo];
  }));
  const commit = async (g: Repo) => {
    const parts: (string | Buffer)[] = [`commit refs/heads/main\ncommitter person <person@example.com> ${1_700_000_000 + g.commits++ * 60} +0000\ndata 5\npages\n`];
    for (const m of g.files) { const b = Buffer.from(m.text); parts.push(`M 100644 inline ${m.path}\ndata ${b.length}\n`, b, '\n'); }
    g.files = [];
    if (!g.p.stdin.write(Buffer.concat(parts.map(x => typeof x === 'string' ? Buffer.from(x) : x)))) await once(g.p.stdin, 'drain');
  };
  for (let i = 0; i < brain.pages; i++) {
    const m = brain.make(i), g = gits.get(m.source)!;
    if (g.files.push(m) === 5000) await commit(g);
  }
  for (const g of gits.values()) {
    if (g.files.length > 0) await commit(g);
    const ended = once(g.p, 'exit');
    g.p.stdin.end();
    if ((await ended)[0] !== 0) throw new Error('git fast-import failed');
    run('git', ['reset', '-q', '--hard'], g.dir);
  }
  for (const g of gits.values()) run('git', ['tag', 'made'], g.dir);
  writeFileSync(join(root, 'made.json'), JSON.stringify({ pages: brain.pages, seed: brain.seed, links: brain.links }));
}

if (import.meta.main) {
  const [root, pages, seed, links] = process.argv.slice(2);
  if (!root || !(Number(pages) > 0)) { console.error('usage: bun scripts/rust-next-scale/brain.ts <new folder> <pages> [seed] [links in a place, 5 for about 7 a page]'); process.exit(2); }
  const began = performance.now();
  await write(root, new Brain(Number(pages), Number(seed ?? 1), Number(links ?? 1)));
  console.log(JSON.stringify({ pages: Number(pages), seconds: Math.round((performance.now() - began) / 1000) }));
}
