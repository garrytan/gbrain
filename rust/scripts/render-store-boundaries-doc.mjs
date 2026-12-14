#!/usr/bin/env node
// Redraws the generated parts of docs/designs/RUST_STORE_CRATE_BOUNDARIES.md from the store crate's live
// cross-domain imports, as rust/scripts/check-store-boundaries.mjs resolves them.
//
// Every run redraws every Appendix A row (its "Sites" and "Imported items" cells; "Lands in" is the plan and is
// kept), each Appendix A domain heading's pair count, the section 2.1 module lists from domains.tsv, and the section 4 totals: the pair and site counts, the domain-pair
// matrix and the per-kind table. The items cell lists the first four imported items of the full sorted list, then
// `+N` for the rest, so a pair with live imports never renders an empty cell.
// Usage:
//   node rust/scripts/render-store-boundaries-doc.mjs           rewrite the document in place
//   node rust/scripts/render-store-boundaries-doc.mjs --check   exit 1 when the document differs from a redraw,
//                                                               or a pair with import sites has an empty items cell
//   --root <dir>                                                use <dir> instead of this repository
// Exit: 0 clean, 1 stale or blank, 2 usage or setup error.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, crossDomainEdges, loadData } from './check-store-boundaries.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const DOC_REL = 'docs/designs/RUST_STORE_CRATE_BOUNDARIES.md';
const DOMAINS = ['core', 'pages', 'access', 'links', 'search', 'facts', 'sync', 'ops'];
const SHOWN = 4;
const ROW = /^\| `([^`]+)` \| `([^`]+)` \| ([^|]*) \| (.*) \| ([^|]*) \|$/;

/** Every cross-domain module pair with its site count, whether only tests import it, and its full sorted items. */
export function livePairs(root) {
  const result = check(root);
  if (result.setupError) throw new Error(result.setupError);
  const { analysis, data } = result;
  const pairs = new Map();
  for (const e of crossDomainEdges(analysis, data.domainOf)) {
    const key = `${e.from}\t${e.to}`;
    const g = pairs.get(key) ?? { from: e.from, to: e.to, fromDomain: data.domainOf.get(e.from), toDomain: data.domainOf.get(e.to), sites: 0, prod: 0, items: new Set() };
    g.sites++;
    if (!e.test) g.prod++;
    g.items.add(e.item.replace(/^(crate|super(::super)*|self)::/, ''));
    pairs.set(key, g);
  }
  for (const g of pairs.values()) g.items = [...g.items].sort();
  return pairs;
}

/** Each domain's top-level modules from domains.tsv (`(root)` is lib.rs, in `core`), sorted. */
export function domainModules(root) {
  const data = loadData(root);
  if (!data || data.error) throw new Error(data?.error ?? 'missing rust/scripts/store-boundaries/domains.tsv');
  const out = new Map();
  for (const [module, domain] of data.domainOf) out.set(domain, [...(out.get(domain) ?? []), module]);
  for (const list of out.values()) list.sort();
  return out;
}

export function itemsCell(items) {
  const shown = items.slice(0, SHOWN).map((i) => `\`${i}\``).join(', ');
  return items.length > SHOWN ? `${shown}, +${items.length - SHOWN}` : shown;
}

function sitesCell(g) {
  return `${g.sites}${g.prod === 0 ? ' (test)' : ''}`;
}

/** The kind a pair counts under in the section 4 table, from where its plan says it lands. */
function kindOf(g, lands) {
  if (lands.startsWith('dep ') || lands.startsWith('dev-dep ')) return 'Allowed direction';
  if (g.fromDomain === 'core') return 'Against the order, the importer is in `core`';
  if (lands === 'facade tests') return 'Against the order, tests only';
  if (lands.startsWith('core (type')) return 'Against the order, only types or constants imported';
  if (lands.startsWith('core (helper')) return 'Against the order, only pure Postgres-semantics helpers (and types) imported';
  if (lands.startsWith('facade (call')) return 'Against the order, other functions imported';
  throw new Error(`no kind for ${g.from} -> ${g.to} landing in "${lands}"`);
}

const grouped = (n) => n.toLocaleString('en-US');

/** The document with every generated part redrawn, and the rows whose pair has sites but an empty items cell. */
export function render(doc, pairs, modules = null) {
  const cut = doc.indexOf('## Appendix A:');
  if (cut < 0) throw new Error('no "## Appendix A:" heading');
  const blank = [];
  const lands = new Map();
  const seen = new Set();
  const appendix = doc.slice(cut).split('\n');
  for (let i = 0; i < appendix.length; i++) {
    const m = ROW.exec(appendix[i]);
    if (!m) continue;
    const key = `${m[1]}\t${m[2]}`;
    const g = pairs.get(key);
    if (!g) throw new Error(`Appendix A row ${m[1]} -> ${m[2]} has no live import`);
    if (m[4].trim() === '') blank.push(`${m[1]} -> ${m[2]}`);
    seen.add(key);
    lands.set(key, m[5].trim());
    appendix[i] = `| \`${m[1]}\` | \`${m[2]}\` | ${sitesCell(g)} | ${itemsCell(g.items)} | ${m[5].trim()} |`;
  }
  const missing = [...pairs.keys()].filter((k) => !seen.has(k));
  if (missing.length) throw new Error(`live pairs with no Appendix A row: ${missing.map((k) => k.replaceAll('\t', ' -> ')).join(', ')}`);
  // Each domain heading counts the module pairs of its two domains, the corrected owner pairs listed apart included.
  for (let i = 0; i < appendix.length; i++) {
    const h = /^(### (\S+) → (\S+) \()\d+( module pairs, .*\))$/.exec(appendix[i]);
    if (!h) continue;
    const n = [...pairs.values()].filter((g) => g.fromDomain === h[2] && g.toDomain === h[3]).length;
    appendix[i] = `${h[1]}${n}${h[4]}`;
  }
  let head = doc.slice(0, cut);
  // Section 2.1: the modules column of each domain row lists every module domains.tsv gives that domain.
  if (modules) {
    head = head.replace(/^\| (\w+) \| ([^|\n]+) \| `[^|\n]*` \|$/gm, (line, domain, owns) => {
      const list = modules.get(domain);
      return DOMAINS.includes(domain) && list ? `| ${domain} | ${owns} | ${list.map((m) => `\`${m}\``).join(', ')} |` : line;
    });
  }
  const all = [...pairs.values()];
  const sites = all.reduce((s, g) => s + g.sites, 0);
  head = head.replace(/\*\*\d+ module pairs\*\* with\n\*\*[\d,]+ resolved import sites\*\*/,
    `**${all.length} module pairs** with\n**${grouped(sites)} resolved import sites**`);
  // The domain-pair matrix: module pairs per (from, to) domain; bold marks stay as drawn.
  head = head.replace(/^\| (\w+) ((?:\| [^|\n]+ )+)\|$/gm, (line, from, cells) => {
    if (!DOMAINS.includes(from)) return line;
    const cols = cells.split('|').slice(1).map((c) => c.trim());
    if (cols.length !== DOMAINS.length - 1) return line;
    const out = cols.map((c, j) => {
      const to = DOMAINS[j + 1];
      if (c === '·') return c;
      const n = all.filter((g) => g.fromDomain === from && g.toDomain === to).length;
      return c.startsWith('**') ? `**${n}**` : `${n}`;
    });
    return `| ${from} | ${out.join(' | ')} |`;
  });
  const kinds = new Map();
  for (const [key, g] of pairs) {
    const k = kindOf(g, lands.get(key));
    const t = kinds.get(k) ?? { pairs: 0, sites: 0 };
    t.pairs++;
    t.sites += g.sites;
    kinds.set(k, t);
  }
  head = head.replace(/^\| (Allowed direction|Against the order[^|]*) \| [\d,]+ \| [\d,]+ \|/gm, (line, kind) => {
    const t = kinds.get(kind.trim()) ?? { pairs: 0, sites: 0 };
    return `| ${kind} | ${grouped(t.pairs)} | ${grouped(t.sites)} |`;
  });
  return { doc: head + appendix.join('\n'), blank };
}

function main(argv) {
  let root = resolve(dirname(SCRIPT), '..', '..');
  let mode = 'write';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check') mode = 'check';
    else if (argv[i] === '--root') root = resolve(argv[++i] ?? '');
    else {
      process.stderr.write(`unknown arg: ${argv[i]}\n`);
      return 2;
    }
  }
  const path = join(root, DOC_REL);
  let doc, next;
  try {
    doc = readFileSync(path, 'utf8');
    next = render(doc, livePairs(root), domainModules(root));
  } catch (error) {
    process.stderr.write(`render-store-boundaries-doc: ${error.message}\n`);
    return 2;
  }
  if (mode === 'write') {
    if (next.doc !== doc) writeFileSync(path, next.doc);
    return 0;
  }
  let status = 0;
  if (next.blank.length) {
    status = 1;
    process.stdout.write(`FAIL  blank_items: ${next.blank.length} Appendix A rows with import sites have an empty items cell: ${next.blank.join(', ')}\n`);
  }
  if (next.doc !== doc) {
    status = 1;
    const a = doc.split('\n');
    const b = next.doc.split('\n');
    const line = a.findIndex((l, i) => l !== b[i]);
    process.stdout.write(`FAIL  stale_doc: ${DOC_REL}:${line + 1} differs from a redraw; run node rust/scripts/render-store-boundaries-doc.mjs\n`);
  }
  if (!status) process.stdout.write(`ok: ${DOC_REL} matches the live imports\n`);
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) process.exitCode = main(process.argv.slice(2));
