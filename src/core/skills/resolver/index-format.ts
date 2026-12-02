/**
 * The on-disk skill index (`index.bin`): a term dictionary plus flat
 * numeric postings for core skill fields, disjunctive trigger/routing
 * phrases, and per-file child reference docs, read lazily so a turn touches
 * only the postings of its own terms.
 *
 *   0   8 bytes  magic "GBSKIDX1"
 *   8   u32 LE   header length H
 *   12  32 bytes sha256 of the header JSON
 *   44  H bytes  header JSON (format, ranker, tokenizer, counts, sections)
 *   ... sections, each 8-byte aligned:
 *       avg            f64 x 3              mean core field length (name, description, body)
 *       lens           u32 x n x 3          core field lengths per skill
 *       termOff        u32 x (terms + 1)    offsets into the decoded term string
 *       termDf         u32 x terms          skill-level document frequency per term (core U phrases U refs)
 *       postOff        u32 x (terms + 1)    first core posting of each term
 *       postDoc        u32 x postings       skill number of each core posting
 *       postTf         u16 x postings x 3   core term frequency per field (name, description, body)
 *       docPhraseCount u32 x n              unique phrase count per skill (parent + child refs)
 *       phraseDoc      u32 x phrases        owning skill number per phrase unit
 *       phraseRef      u32 x phrases        0 for parent phrase, or (ref unit index + 1) for child-scoped phrase
 *       phraseKind     u8  x phrases        0 = triggers, 1 = routing
 *       phraseIdf      f64 x phrases        catalog IDF mass (sum of idf over unique terms in the phrase)
 *       phrasePostOff  u32 x (terms + 1)    first phrase posting of each term
 *       phrasePostId   u32 x phrasePosts    phrase unit index of each posting
 *       docRefCount    u32 x n              folded child reference doc count per skill
 *       refAvg         f64 x 2              mean child ref length (description, body)
 *       refDoc         u32 x refs           owning skill number per child ref unit
 *       refLens        u32 x refs x 2       child ref field lengths (description, body)
 *       refPostOff     u32 x (terms + 1)    first child ref posting of each term
 *       refPostId      u32 x refPosts       child ref unit index of each posting
 *       refPostTf      u16 x refPosts x 2   child ref term frequency per field (description, body)
 *       metaOff        u32 x (n + 1)        offsets into the meta blob
 *       terms          utf-8                terms joined by "\n", sorted by JS string order
 *       meta           utf-8                one JSON object per skill: {id, name, summary, path?, ns?, t, dep?, rep?, aud?, jobs?}
 *
 * The same records, variant and parameters always give the same bytes: no
 * clock, generation or path of the index itself goes in. The build receipt
 * (receipt.json) carries the build time, generation and the sha256 of these
 * bytes (index_hash). The turn path checks the magic, the header checksum
 * and the total size; the full hash is checked at build, status and doctor.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ResolverError } from './errors.ts';
import { lexTerms, TOKENIZER_ID } from './tokenize.ts';
import type { SkillRecord } from './sources.ts';
import type { ReferenceDoc, SkillJob } from './frontmatter.ts';

export const INDEX_FORMAT = 1;
export const RANKER_ID = 'bm25f-a5';
export const RANKER_VERSION = 3;
export const FIELDS = ['name', 'description', 'triggers', 'routing', 'body'] as const;
export type Field = (typeof FIELDS)[number];
export const CORE_FIELDS = ['name', 'description', 'body'] as const;
export type CoreField = (typeof CORE_FIELDS)[number];
export type Variant = 'D' | 'T';
export interface Bm25Params { k1: number; b: number; w: Record<Field, number> }

/**
 * BM25F v3 parameters: core fields (name, description, body), disjunctive
 * per-phrase units (triggers, routing), and per-file child reference docs
 * are scored cleanly without flattening hoisted triggers across unrelated
 * sub-workflows.
 */
export const VARIANT_PARAMS: Readonly<Record<Variant, Bm25Params>> = {
  D: { k1: 1.2, b: 0.35, w: { name: 2.2, description: 1.1, triggers: 2.2, routing: 2.2, body: 0.35 } },
  T: { k1: 1.2, b: 0.35, w: { name: 1.8, description: 1.1, triggers: 2.4, routing: 2.4, body: 0.35 } },
};
/** sha256 of the Step 1 dev split (data/dev.jsonl) the constants were tuned on. */
export const CALIBRATION_SPLIT_SHA256 = '7b39cb156940ea522d0d7053c67a550c40ef18170df4499f2961cf163742ba76';
export const HINT_CHARS = 120;
/** Unique terms one skill may post; far above what a 4 KB body and a bounded description produce. */
export const MAX_TERMS_PER_SKILL = 4096;

const MAGIC = 'GBSKIDX1';
const PREFIX = 44;
/** Term-dictionary prefix for exact selector lookup of stopword-only or distinct-id skills (never emitted by lexTerms/queryTerms, excluded from lens/avg). */
export const EXACT_NAME_PREFIX = '\u0001';

export function summaryOf(description: string): string {
  if (description.length <= HINT_CHARS) return description;
  const c = description.slice(0, HINT_CHARS);
  const sp = c.lastIndexOf(' ');
  return `${(sp > 40 ? c.slice(0, sp) : c).replace(/[\s,.;:]+$/, '')}…`;
}

export function fieldText(s: SkillRecord, f: Field, _variant: Variant): string {
  if (f === 'name') return s.name.replace(/[-_:]/g, ' ');
  if (f === 'description') return [s.description, s.whenToUse, s.refDescription].filter(Boolean).join(' ');
  if (f === 'triggers') return [...s.triggers, ...(s.refTriggers ?? [])].join(' . ');
  if (f === 'routing') return s.routing.join(' . ');
  return s.refBody ? `${s.body}\n${s.refBody}` : s.body;
}

/** Split multi-phrase RESOLVER routing rows (e.g. '"check forecast", "rain today"') into individual disjunctive phrases. */
export function splitRoutingPhrases(raw: string): string[] {
  const s = raw.trim();
  if (!s) return [];
  const segments: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '"' && (inQuote || s.indexOf('"', i + 1) !== -1)) { inQuote = !inQuote; cur += ch; }
    else if (!inQuote && (ch === ';' || ch === '|')) {
      const t = cur.trim();
      if (t) segments.push(t);
      cur = '';
    } else cur += ch;
  }
  const tail = cur.trim();
  if (tail) segments.push(tail);
  const out: string[] = [];
  for (const part of segments) {
    if (part.includes('"')) {
      const quoted: string[] = [];
      const residual = part.replace(/"([^"]{2,})"/g, (_, inner: string) => {
        const t = inner.trim();
        if (t) quoted.push(t);
        return ' ';
      });
      if (quoted.length >= 2) {
        const residualTerms = lexTerms(residual);
        if (residualTerms.length === 0 || quoted.every(q => lexTerms(q).length >= 2)) {
          out.push(...quoted);
          if (residual.includes(',')) {
            for (const piece of residual.split(',')) {
              const extra = piece.replace(/\s+/g, ' ').trim();
              if (extra && lexTerms(extra).length >= 1) out.push(extra);
            }
          } else if (residualTerms.length >= 2) {
            const extra = residual.replace(/\s+/g, ' ').trim();
            if (extra) out.push(extra);
          }
          continue;
        }
      }
      if (/^"[^"]+"$/.test(part)) {
        const unwrapped = part.slice(1, -1).trim();
        if (unwrapped) { out.push(unwrapped); continue; }
      }
    }
    out.push(part);
  }
  return out;
}

/** aud: 1 marks an `audience: owner` skill, never offered outside its owner's sessions; jobs is its `gbrain_jobs`, written only when it declares some. */
export interface SkillMeta { id: string; name: string; summary: string; path?: string; ns?: string; t: 0 | 1; dep?: 1; rep?: string; aud?: 1; jobs?: SkillJob[] }

export type SectionName =
  | 'avg' | 'lens' | 'termOff' | 'termDf' | 'postOff' | 'postDoc' | 'postTf'
  | 'docPhraseCount' | 'phraseDoc' | 'phraseRef' | 'phraseKind' | 'phraseIdf' | 'phrasePostOff' | 'phrasePostId'
  | 'docRefCount' | 'refAvg' | 'refDoc' | 'refLens' | 'refPostOff' | 'refPostId' | 'refPostTf'
  | 'metaOff' | 'terms' | 'meta';

export interface IndexHeader {
  format: number; endian: 'le'; ranker: { id: string; version: number; variant: Variant; params: Bm25Params }; tokenizer: string;
  n_skills: number; n_terms: number; n_postings: number;
  n_phrases: number; n_phrase_postings: number;
  n_refs: number; n_ref_postings: number;
  truncated_skills: number;
  ids_sorted?: false;
  sections: Record<SectionName, [number, number]>;
}

const align8 = (n: number) => (n + 7) & ~7;

function refDocsOf(s: SkillRecord): readonly ReferenceDoc[] {
  if (s.refs && s.refs.length > 0) return s.refs;
  if (s.refTriggers?.length || s.refDescription || s.refBody) {
    return [{ triggers: s.refTriggers ?? [], description: s.refDescription ?? '', body: s.refBody ?? '' }];
  }
  return [];
}

interface CollectedIndex {
  lens: Uint32Array;
  docPhraseCount: Uint32Array;
  docRefCount: Uint32Array;
  termDfMap: Map<string, number>;
  coreDocs: Map<string, number[]>;
  coreTfs: Map<string, number[]>;
  refPostIds: Map<string, number[]>;
  refPostTfs: Map<string, number[]>;
  rawPhrases: Array<{ doc: number; refPlus1: number; kind: 0 | 1; terms: string[] }>;
  rawRefs: Array<{ doc: number; descLen: number; bodyLen: number }>;
  truncatedSkills: number;
}

function collectIndexData(records: readonly SkillRecord[]): CollectedIndex {
  const n = records.length;
  const lens = new Uint32Array(n * 3);
  const docPhraseCount = new Uint32Array(n);
  const docRefCount = new Uint32Array(n);
  const termDfMap = new Map<string, number>();
  const coreDocs = new Map<string, number[]>();
  const coreTfs = new Map<string, number[]>();
  const refPostIds = new Map<string, number[]>();
  const refPostTfs = new Map<string, number[]>();
  const rawPhrases: Array<{ doc: number; refPlus1: number; kind: 0 | 1; terms: string[] }> = [];
  const rawRefs: Array<{ doc: number; descLen: number; bodyLen: number }> = [];
  let truncatedSkills = 0;

  records.forEach((s, doc) => {
    const skillTerms = new Set<string>();
    const perCore = new Map<string, [number, number, number]>();
    let truncated = false;

    const admitTerm = (t: string): boolean => {
      if (skillTerms.has(t)) return true;
      if (skillTerms.size >= MAX_TERMS_PER_SKILL) { truncated = true; return false; }
      skillTerms.add(t);
      return true;
    };

    const nameToks = lexTerms(s.name.replace(/[-_:]/g, ' '));
    const descToks = lexTerms([s.description, s.whenToUse].filter(Boolean).join(' '));
    const bodyToks = lexTerms(s.body);
    const nameTokenSet = new Set(nameToks);
    const coreToks: [string[], string[], string[]] = [nameToks, descToks, bodyToks];
    for (let fi = 0; fi < 3; fi++) {
      const toks = coreToks[fi]!;
      lens[doc * 3 + fi] = toks.length;
      for (const t of toks) {
        if (!admitTerm(t)) continue;
        let v = perCore.get(t);
        if (!v) { v = [0, 0, 0]; perCore.set(t, v); }
        if (v[fi]! < 0xffff) v[fi]!++;
      }
    }

    const seenPhraseScope = new Set<string>();
    const uniqueSkillPhrases = new Set<string>();
    const addPhrase = (raw: string, kind: 0 | 1, refPlus1: number) => {
      const toks = lexTerms(raw);
      if (toks.length === 0) return;
      const uniq: string[] = [];
      const localSeen = new Set<string>();
      for (const t of toks) {
        if (localSeen.has(t)) continue;
        localSeen.add(t);
        uniq.push(t);
      }
      let newNeeded = 0;
      for (const t of uniq) if (!skillTerms.has(t)) newNeeded++;
      if (skillTerms.size + newNeeded > MAX_TERMS_PER_SKILL) {
        truncated = true;
        return;
      }
      for (const t of uniq) skillTerms.add(t);
      const normKey = [...uniq].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(' ');
      uniqueSkillPhrases.add(normKey);
      const scopeKey = `${kind}:${refPlus1}:${normKey}`;
      if (seenPhraseScope.has(scopeKey)) return;
      seenPhraseScope.add(scopeKey);
      rawPhrases.push({ doc, refPlus1, kind, terms: uniq });
    };

    for (const tr of s.triggers) addPhrase(tr, 0, 0);
    for (const rt of s.routing) for (const sub of splitRoutingPhrases(rt)) addPhrase(sub, 1, 0);

    const refDocs = refDocsOf(s);
    docRefCount[doc] = refDocs.length;
    const baseRefIdx = rawRefs.length;
    const parsedRefToks: Array<{ refIdx: number; rdToks: string[]; rbToks: string[] }> = [];
    for (let ri = 0; ri < refDocs.length; ri++) {
      const r = refDocs[ri]!;
      const refIdx = baseRefIdx + ri;
      const rdToks = lexTerms(r.description);
      const rbToks = lexTerms(r.body);
      rawRefs.push({ doc, descLen: rdToks.length, bodyLen: rbToks.length });
      parsedRefToks.push({ refIdx, rdToks, rbToks });
      for (const tr of r.triggers) addPhrase(tr, 0, refIdx + 1);
    }
    for (const { refIdx, rdToks, rbToks } of parsedRefToks) {
      const perRef = new Map<string, [number, number]>();
      for (const t of rdToks) {
        if (!admitTerm(t)) continue;
        let v = perRef.get(t);
        if (!v) { v = [0, 0]; perRef.set(t, v); }
        if (v[0] < 0xffff) v[0]++;
      }
      for (const t of rbToks) {
        if (!admitTerm(t)) continue;
        let v = perRef.get(t);
        if (!v) { v = [0, 0]; perRef.set(t, v); }
        if (v[1] < 0xffff) v[1]++;
      }
      for (const [t, tf] of perRef) {
        let ids = refPostIds.get(t);
        if (!ids) { ids = []; refPostIds.set(t, ids); refPostTfs.set(t, []); }
        ids.push(refIdx);
        refPostTfs.get(t)!.push(tf[0], tf[1]);
      }
    }

    docPhraseCount[doc] = uniqueSkillPhrases.size;

    for (const raw of new Set([s.id.normalize('NFKC').toLowerCase(), s.name.normalize('NFKC').toLowerCase()])) {
      if (raw.length < 2 || raw.includes('\n')) continue;
      const rawTerms = lexTerms(raw);
      if (rawTerms.length === 0 || !rawTerms.some(t => nameTokenSet.has(t))) {
        const key = `${EXACT_NAME_PREFIX}${raw}`;
        if (!perCore.has(key)) {
          perCore.set(key, [1, 0, 0]);
          skillTerms.add(key);
        }
      }
    }

    if (truncated) truncatedSkills++;

    for (const t of skillTerms) termDfMap.set(t, (termDfMap.get(t) ?? 0) + 1);
    for (const [t, tf] of perCore) {
      let d = coreDocs.get(t);
      if (!d) { d = []; coreDocs.set(t, d); coreTfs.set(t, []); }
      d.push(doc);
      coreTfs.get(t)!.push(tf[0], tf[1], tf[2]);
    }
  });

  return { lens, docPhraseCount, docRefCount, termDfMap, coreDocs, coreTfs, refPostIds, refPostTfs, rawPhrases, rawRefs, truncatedSkills };
}

/** Encode records (in the given order) into index bytes. */
export function encodeIndex(records: readonly SkillRecord[], variant: Variant): { bytes: Uint8Array; truncatedSkills: number } {
  const n = records.length;
  const { lens, docPhraseCount, docRefCount, termDfMap, coreDocs, coreTfs, refPostIds, refPostTfs, rawPhrases, rawRefs, truncatedSkills } = collectIndexData(records);

  const avg = new Float64Array(3);
  for (let fi = 0; fi < 3; fi++) {
    let sum = 0;
    let count = 0;
    for (let d = 0; d < n; d++) {
      const l = lens[d * 3 + fi]!;
      if (l > 0) { sum += l; count++; }
    }
    avg[fi] = Math.max(1e-9, count ? sum / count : 0);
  }

  const nRefs = rawRefs.length;
  const refDoc = new Uint32Array(nRefs);
  const refLens = new Uint32Array(nRefs * 2);
  let rdSum = 0, rdCnt = 0, rbSum = 0, rbCnt = 0;
  for (let c = 0; c < nRefs; c++) {
    const r = rawRefs[c]!;
    refDoc[c] = r.doc;
    refLens[c * 2] = r.descLen;
    refLens[c * 2 + 1] = r.bodyLen;
    if (r.descLen > 0) { rdSum += r.descLen; rdCnt++; }
    if (r.bodyLen > 0) { rbSum += r.bodyLen; rbCnt++; }
  }
  const refAvg = new Float64Array([
    Math.max(1e-9, rdCnt ? rdSum / rdCnt : 1),
    Math.max(1e-9, rbCnt ? rbSum / rbCnt : 1),
  ]);

  const nPhrases = rawPhrases.length;
  const phraseDoc = new Uint32Array(nPhrases);
  const phraseRef = new Uint32Array(nPhrases);
  const phraseKind = new Uint8Array(nPhrases);
  const phraseIdf = new Float64Array(nPhrases);
  const phrasePostMap = new Map<string, number[]>();
  for (let u = 0; u < nPhrases; u++) {
    const rp = rawPhrases[u]!;
    phraseDoc[u] = rp.doc;
    phraseRef[u] = rp.refPlus1;
    phraseKind[u] = rp.kind;
    let idfTotal = 0;
    for (const t of rp.terms) {
      const df = termDfMap.get(t)!;
      idfTotal += Math.log(1 + (n - df + 0.5) / (df + 0.5));
      let arr = phrasePostMap.get(t);
      if (!arr) { arr = []; phrasePostMap.set(t, arr); }
      arr.push(u);
    }
    phraseIdf[u] = idfTotal;
  }

  const terms = [...termDfMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const termStr = terms.join('\n');
  const termOff = new Uint32Array(terms.length + 1);
  const termDf = new Uint32Array(terms.length);
  const postOff = new Uint32Array(terms.length + 1);
  const phrasePostOff = new Uint32Array(terms.length + 1);
  const refPostOff = new Uint32Array(terms.length + 1);

  let pos = 0;
  let nPost = 0;
  let nPhrasePost = 0;
  let nRefPost = 0;
  terms.forEach((t, i) => {
    termOff[i] = pos;
    pos += t.length + 1;
    termDf[i] = termDfMap.get(t)!;
    postOff[i] = nPost;
    nPost += coreDocs.get(t)?.length ?? 0;
    phrasePostOff[i] = nPhrasePost;
    nPhrasePost += phrasePostMap.get(t)?.length ?? 0;
    refPostOff[i] = nRefPost;
    nRefPost += refPostIds.get(t)?.length ?? 0;
  });
  termOff[terms.length] = pos;
  postOff[terms.length] = nPost;
  phrasePostOff[terms.length] = nPhrasePost;
  refPostOff[terms.length] = nRefPost;

  const postDoc = new Uint32Array(nPost);
  const postTf = new Uint16Array(nPost * 3);
  const phrasePostId = new Uint32Array(nPhrasePost);
  const refPostId = new Uint32Array(nRefPost);
  const refPostTf = new Uint16Array(nRefPost * 2);

  let kc = 0;
  let kp = 0;
  let kr = 0;
  for (const t of terms) {
    const cd = coreDocs.get(t);
    if (cd) {
      const ct = coreTfs.get(t)!;
      for (let j = 0; j < cd.length; j++, kc++) {
        postDoc[kc] = cd[j]!;
        postTf[kc * 3] = ct[j * 3]!;
        postTf[kc * 3 + 1] = ct[j * 3 + 1]!;
        postTf[kc * 3 + 2] = ct[j * 3 + 2]!;
      }
    }
    const pp = phrasePostMap.get(t);
    if (pp) {
      for (let j = 0; j < pp.length; j++, kp++) phrasePostId[kp] = pp[j]!;
    }
    const rp = refPostIds.get(t);
    if (rp) {
      const rt = refPostTfs.get(t)!;
      for (let j = 0; j < rp.length; j++, kr++) {
        refPostId[kr] = rp[j]!;
        refPostTf[kr * 2] = rt[j * 2]!;
        refPostTf[kr * 2 + 1] = rt[j * 2 + 1]!;
      }
    }
  }

  const metaLines = records.map(s => JSON.stringify({
    id: s.id,
    name: s.name,
    summary: summaryOf(s.description),
    ...(s.path ? { path: s.path } : {}),
    ...(s.namespace ? { ns: s.namespace } : {}),
    t: s.triggers.length || s.routing.length ? 1 : 0,
    ...(s.deprecated ? { dep: 1, ...(s.replacedBy ? { rep: s.replacedBy } : {}) } : {}),
    ...(s.audience === 'owner' ? { aud: 1 } : {}),
    ...(s.jobs ? { jobs: s.jobs } : {}),
  }));
  const enc = new TextEncoder();
  const metaParts = metaLines.map(l => enc.encode(l));
  const metaOff = new Uint32Array(n + 1);
  let mpos = 0;
  metaParts.forEach((p, i) => { metaOff[i] = mpos; mpos += p.length; });
  metaOff[n] = mpos;
  const meta = new Uint8Array(mpos);
  mpos = 0;
  for (const p of metaParts) { meta.set(p, mpos); mpos += p.length; }
  const termBytes = enc.encode(termStr);

  const parts: [SectionName, Uint8Array][] = [
    ['avg', new Uint8Array(avg.buffer)],
    ['lens', new Uint8Array(lens.buffer)],
    ['termOff', new Uint8Array(termOff.buffer)],
    ['termDf', new Uint8Array(termDf.buffer)],
    ['postOff', new Uint8Array(postOff.buffer)],
    ['postDoc', new Uint8Array(postDoc.buffer)],
    ['postTf', new Uint8Array(postTf.buffer)],
    ['docPhraseCount', new Uint8Array(docPhraseCount.buffer)],
    ['phraseDoc', new Uint8Array(phraseDoc.buffer)],
    ['phraseRef', new Uint8Array(phraseRef.buffer)],
    ['phraseKind', phraseKind],
    ['phraseIdf', new Uint8Array(phraseIdf.buffer)],
    ['phrasePostOff', new Uint8Array(phrasePostOff.buffer)],
    ['phrasePostId', new Uint8Array(phrasePostId.buffer)],
    ['docRefCount', new Uint8Array(docRefCount.buffer)],
    ['refAvg', new Uint8Array(refAvg.buffer)],
    ['refDoc', new Uint8Array(refDoc.buffer)],
    ['refLens', new Uint8Array(refLens.buffer)],
    ['refPostOff', new Uint8Array(refPostOff.buffer)],
    ['refPostId', new Uint8Array(refPostId.buffer)],
    ['refPostTf', new Uint8Array(refPostTf.buffer)],
    ['metaOff', new Uint8Array(metaOff.buffer)],
    ['terms', termBytes],
    ['meta', meta],
  ];
  const rel: Record<string, [number, number]> = {};
  let off = 0;
  for (const [name, b] of parts) { rel[name] = [off, b.length]; off = align8(off + b.length); }
  const bodyLen = off;

  let idsSorted = true;
  for (let i = 1; i < n; i++) if (records[i - 1]!.id > records[i]!.id) { idsSorted = false; break; }
  let headerJson = '';
  let base = 0;
  for (let i = 0; i < 4; i++) {
    const sections = Object.fromEntries(Object.entries(rel).map(([k2, [o, l]]) => [k2, [base + o, l]])) as IndexHeader['sections'];
    const header: IndexHeader = {
      format: INDEX_FORMAT, endian: 'le',
      ranker: { id: RANKER_ID, version: RANKER_VERSION, variant, params: VARIANT_PARAMS[variant] },
      tokenizer: TOKENIZER_ID,
      n_skills: n, n_terms: terms.length, n_postings: nPost,
      n_phrases: nPhrases, n_phrase_postings: nPhrasePost,
      n_refs: nRefs, n_ref_postings: nRefPost,
      truncated_skills: truncatedSkills,
      ...(idsSorted ? {} : { ids_sorted: false }),
      sections,
    };
    headerJson = JSON.stringify(header);
    const nextBase = align8(PREFIX + enc.encode(headerJson).length);
    if (nextBase === base) break;
    base = nextBase;
  }
  const hb = enc.encode(headerJson);
  const out = new Uint8Array(base + bodyLen);
  out.set(enc.encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(8, hb.length, true);
  out.set(createHash('sha256').update(hb).digest(), 12);
  out.set(hb, PREFIX);
  for (const [name, b] of parts) out.set(b, base + rel[name]![0]);
  return { bytes: out, truncatedSkills };
}

function incompatible(why: string, fixArgv?: string[]): ResolverError {
  return new ResolverError('skill_index_incompatible', `The skill index cannot be read by this gbrain (${why}).`, { suggestion: 'Rebuild the index with the command it was built with.', ...(fixArgv ? { argv: fixArgv } : {}) });
}

const RANK_SECTIONS: readonly SectionName[] = [
  'avg', 'lens', 'termOff', 'termDf', 'postOff', 'postDoc', 'postTf',
  'docPhraseCount', 'phraseDoc', 'phraseRef', 'phraseKind', 'phraseIdf', 'phrasePostOff', 'phrasePostId',
  'docRefCount', 'refAvg', 'refDoc', 'refLens', 'refPostOff', 'refPostId', 'refPostTf',
  'terms',
];

/** A lazily read index: dictionary, lengths and compact unit metadata up front, postings and skill metadata per request. */
export class IndexReader {
  readonly header: IndexHeader;
  readonly n: number;
  readonly avg: Float64Array;
  readonly lens: Uint32Array;
  readonly docPhraseCount: Uint32Array;
  readonly phraseDoc: Uint32Array;
  readonly phraseRef: Uint32Array;
  readonly phraseKind: Uint8Array;
  readonly phraseIdf: Float64Array;
  readonly docRefCount: Uint32Array;
  readonly refAvg: Float64Array;
  readonly refDoc: Uint32Array;
  readonly refLens: Uint32Array;
  private readonly termOff: Uint32Array;
  private readonly termDf: Uint32Array;
  private readonly postOff: Uint32Array;
  private readonly phrasePostOff: Uint32Array;
  private readonly refPostOff: Uint32Array;
  private readonly terms: string;
  private readonly metaOff: Uint32Array;
  private readonly fd: number;
  private readonly metaOnly: boolean;
  private readonly metaCache = new Map<number, SkillMeta>();
  private readonly decoder = new TextDecoder();
  private idSet: Set<string> | null = null;
  private idLookups = 0;

  private constructor(fd: number, header: IndexHeader, metaOnly: boolean) {
    this.fd = fd;
    this.header = header;
    this.n = header.n_skills;
    this.metaOnly = metaOnly;
    const s = header.sections;
    this.metaOff = new Uint32Array(this.read(...s.metaOff).buffer);
    if (metaOnly) {
      this.avg = new Float64Array(0);
      this.lens = new Uint32Array(0);
      this.docPhraseCount = new Uint32Array(0);
      this.phraseDoc = new Uint32Array(0);
      this.phraseRef = new Uint32Array(0);
      this.phraseKind = new Uint8Array(0);
      this.phraseIdf = new Float64Array(0);
      this.docRefCount = new Uint32Array(0);
      this.refAvg = new Float64Array(0);
      this.refDoc = new Uint32Array(0);
      this.refLens = new Uint32Array(0);
      this.termOff = new Uint32Array(0);
      this.termDf = new Uint32Array(0);
      this.postOff = new Uint32Array(0);
      this.phrasePostOff = new Uint32Array(0);
      this.refPostOff = new Uint32Array(0);
      this.terms = '';
    } else {
      this.avg = new Float64Array(this.read(...s.avg).buffer);
      this.lens = new Uint32Array(this.read(...s.lens).buffer);
      this.termOff = new Uint32Array(this.read(...s.termOff).buffer);
      this.termDf = new Uint32Array(this.read(...s.termDf).buffer);
      this.postOff = new Uint32Array(this.read(...s.postOff).buffer);
      this.docPhraseCount = new Uint32Array(this.read(...s.docPhraseCount).buffer);
      this.phraseDoc = new Uint32Array(this.read(...s.phraseDoc).buffer);
      this.phraseRef = new Uint32Array(this.read(...s.phraseRef).buffer);
      this.phraseKind = this.read(...s.phraseKind);
      this.phraseIdf = new Float64Array(this.read(...s.phraseIdf).buffer);
      this.phrasePostOff = new Uint32Array(this.read(...s.phrasePostOff).buffer);
      this.docRefCount = new Uint32Array(this.read(...s.docRefCount).buffer);
      this.refAvg = new Float64Array(this.read(...s.refAvg).buffer);
      this.refDoc = new Uint32Array(this.read(...s.refDoc).buffer);
      this.refLens = new Uint32Array(this.read(...s.refLens).buffer);
      this.refPostOff = new Uint32Array(this.read(...s.refPostOff).buffer);
      this.terms = new TextDecoder().decode(this.read(...s.terms));
      for (let f = 0; f < this.avg.length; f++) {
        if (!Number.isFinite(this.avg[f]!) || this.avg[f]! <= 0) throw incompatible('a damaged field-length table');
      }
      for (let f = 0; f < this.refAvg.length; f++) {
        if (!Number.isFinite(this.refAvg[f]!) || this.refAvg[f]! <= 0) throw incompatible('a damaged reference-length table');
      }
      for (let c = 0; c < header.n_refs; c++) {
        if (this.refDoc[c]! >= this.n) throw incompatible('a damaged reference metadata table');
      }
      for (let u = 0; u < header.n_phrases; u++) {
        const doc = this.phraseDoc[u]!;
        const rp = this.phraseRef[u]!;
        if (doc >= this.n || rp > header.n_refs || this.phraseKind[u]! > 1 || (rp > 0 && this.refDoc[rp - 1]! !== doc)) {
          throw incompatible('a damaged phrase metadata table');
        }
      }
    }
  }

  static open(path: string, fixArgv?: string[]): IndexReader {
    return IndexReader.openInternal(path, true, fixArgv);
  }

  /** Open for SkillMeta reads only (pins, doctor, moved-skill checks): accepts any INDEX_FORMAT=1 ranker version while keeping full checksum and section validation. */
  static openMeta(path: string, fixArgv?: string[]): IndexReader {
    return IndexReader.openInternal(path, false, fixArgv);
  }

  private static openInternal(path: string, requireCurrentRanker: boolean, fixArgv?: string[]): IndexReader {
    let fd: number;
    try { fd = openSync(path, 'r'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new ResolverError('skill_index_missing', 'The skill index file is missing.', { suggestion: 'Build it with gbrain skills index build.', ...(fixArgv ? { argv: fixArgv } : {}) });
      throw e;
    }
    try {
      const size = fstatSync(fd).size;
      const pre = new Uint8Array(PREFIX);
      if (size < PREFIX || readSync(fd, pre, 0, PREFIX, 0) !== PREFIX || new TextDecoder().decode(pre.subarray(0, 8)) !== MAGIC) throw incompatible('not a skill index', fixArgv);
      const hl = new DataView(pre.buffer).getUint32(8, true);
      if (hl > size - PREFIX || hl > 16 * 1024 * 1024) throw incompatible('a damaged header', fixArgv);
      const hb = new Uint8Array(hl);
      readSync(fd, hb, 0, hl, PREFIX);
      if (!Buffer.from(createHash('sha256').update(hb).digest()).equals(Buffer.from(pre.subarray(12, 44)))) throw incompatible('a damaged header', fixArgv);
      const header = JSON.parse(new TextDecoder().decode(hb)) as IndexHeader;
      if (header.format !== INDEX_FORMAT || header.endian !== 'le') {
        throw incompatible(`format ${header.format}, ranker ${header.ranker?.id} v${header.ranker?.version}`, fixArgv);
      }
      if (requireCurrentRanker && (header.ranker?.id !== RANKER_ID || header.ranker.version !== RANKER_VERSION || header.tokenizer !== TOKENIZER_ID)) {
        throw incompatible(`format ${header.format}, ranker ${header.ranker?.id} v${header.ranker?.version}`, fixArgv);
      }
      const validRange = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && v[0] >= 0 && Number.isSafeInteger(v[1]) && v[1] >= 0;
      const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      const s = header.sections as Record<string, unknown> | undefined;
      const entries = s && typeof s === 'object' ? Object.values(s) : [];
      if (!nonNegInt(header.n_skills) || entries.length === 0 || !entries.every(validRange) || !validRange(s?.metaOff) || !validRange(s?.meta) || s.metaOff[1] !== (header.n_skills + 1) * 4) {
        throw incompatible('a damaged metadata table', fixArgv);
      }
      if (requireCurrentRanker) {
        if (
          !nonNegInt(header.n_terms) || !nonNegInt(header.n_postings)
          || !nonNegInt(header.n_phrases) || !nonNegInt(header.n_phrase_postings)
          || !nonNegInt(header.n_refs) || !nonNegInt(header.n_ref_postings)
          || !RANK_SECTIONS.every(k => validRange(s?.[k]))
        ) {
          throw incompatible('a damaged index section table', fixArgv);
        }
        const sec = header.sections;
        if (
          sec.avg[1] !== 24 || sec.lens[1] !== header.n_skills * 12
          || sec.termOff[1] !== (header.n_terms + 1) * 4 || sec.termDf[1] !== header.n_terms * 4
          || sec.postOff[1] !== (header.n_terms + 1) * 4 || sec.postDoc[1] !== header.n_postings * 4 || sec.postTf[1] !== header.n_postings * 6
          || sec.docPhraseCount[1] !== header.n_skills * 4
          || sec.phraseDoc[1] !== header.n_phrases * 4 || sec.phraseRef[1] !== header.n_phrases * 4
          || sec.phraseKind[1] !== header.n_phrases || sec.phraseIdf[1] !== header.n_phrases * 8
          || sec.phrasePostOff[1] !== (header.n_terms + 1) * 4 || sec.phrasePostId[1] !== header.n_phrase_postings * 4
          || sec.docRefCount[1] !== header.n_skills * 4 || sec.refAvg[1] !== 16
          || sec.refDoc[1] !== header.n_refs * 4 || sec.refLens[1] !== header.n_refs * 8
          || sec.refPostOff[1] !== (header.n_terms + 1) * 4 || sec.refPostId[1] !== header.n_ref_postings * 4 || sec.refPostTf[1] !== header.n_ref_postings * 4
        ) {
          throw incompatible('a damaged index section table', fixArgv);
        }
      }
      const end = Math.max(...entries.map(([o, l]) => o + l));
      if (!Number.isFinite(end) || end > size || size - end > 8) throw incompatible('a truncated file', fixArgv);
      return new IndexReader(fd, header, !requireCurrentRanker);
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  }

  close(): void { try { closeSync(this.fd); } catch { /* closed */ } }

  private read(offset: number, length: number): Uint8Array {
    const b = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const r = readSync(this.fd, b, got, length - got, offset + got);
      if (r === 0) throw incompatible('a truncated file');
      got += r;
    }
    return b;
  }

  /** Index of a term in the sorted dictionary, or -1. */
  termIndex(term: string): number {
    if (this.metaOnly) throw incompatible('metadata-only index reader');
    let lo = 0;
    let hi = this.header.n_terms - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const t = this.terms.slice(this.termOff[mid]!, this.termOff[mid + 1]! - 1);
      if (t === term) return mid;
      if (t < term) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  df(ti: number): number {
    if (this.metaOnly) throw incompatible('metadata-only index reader');
    return this.termDf[ti]!;
  }

  /** Core-field postings (stride 3: name, description, body) and exact-name selector postings. */
  postings(ti: number): { docs: Uint32Array; tfs: Uint16Array } {
    if (this.metaOnly) throw incompatible('metadata-only index reader');
    const a = this.postOff[ti]!;
    const b = this.postOff[ti + 1]!;
    if (a > b || b > this.header.n_postings) throw incompatible('a damaged posting offset');
    const c = b - a;
    if (c === 0) return { docs: new Uint32Array(0), tfs: new Uint16Array(0) };
    const s = this.header.sections;
    const docs = new Uint32Array(this.read(s.postDoc[0] + a * 4, c * 4).buffer);
    for (let i = 0; i < docs.length; i++) if (docs[i]! >= this.n) throw incompatible('a damaged posting doc id');
    return {
      docs,
      tfs: new Uint16Array(this.read(s.postTf[0] + a * 6, c * 6).buffer),
    };
  }

  /** Phrase unit postings for term ti. */
  phrasePostings(ti: number): Uint32Array {
    if (this.metaOnly) throw incompatible('metadata-only index reader');
    const a = this.phrasePostOff[ti]!;
    const b = this.phrasePostOff[ti + 1]!;
    if (a > b || b > this.header.n_phrase_postings) throw incompatible('a damaged phrase posting offset');
    const c = b - a;
    if (c === 0) return new Uint32Array(0);
    const ids = new Uint32Array(this.read(this.header.sections.phrasePostId[0] + a * 4, c * 4).buffer);
    for (let i = 0; i < ids.length; i++) if (ids[i]! >= this.header.n_phrases) throw incompatible('a damaged phrase posting id');
    return ids;
  }

  /** Child reference doc postings (stride 2: description, body) for term ti. */
  refPostings(ti: number): { refs: Uint32Array; tfs: Uint16Array } {
    if (this.metaOnly) throw incompatible('metadata-only index reader');
    const a = this.refPostOff[ti]!;
    const b = this.refPostOff[ti + 1]!;
    if (a > b || b > this.header.n_ref_postings) throw incompatible('a damaged reference posting offset');
    const c = b - a;
    if (c === 0) return { refs: new Uint32Array(0), tfs: new Uint16Array(0) };
    const s = this.header.sections;
    const refs = new Uint32Array(this.read(s.refPostId[0] + a * 4, c * 4).buffer);
    for (let i = 0; i < refs.length; i++) if (refs[i]! >= this.header.n_refs) throw incompatible('a damaged reference posting id');
    return {
      refs,
      tfs: new Uint16Array(this.read(s.refPostTf[0] + a * 4, c * 4).buffer),
    };
  }

  meta(doc: number): SkillMeta {
    let m = this.metaCache.get(doc);
    if (!m) {
      const a = this.metaOff[doc]!;
      m = JSON.parse(this.decoder.decode(this.read(this.header.sections.meta[0] + a, this.metaOff[doc + 1]! - a))) as SkillMeta;
      this.metaCache.set(doc, m);
    }
    return m;
  }

  /** True when this index contains a skill with the given id. Binary-searches id-sorted indexes and switches to a single bulk meta read on heavy scans or unsorted indexes. */
  hasId(id: string, check?: () => void): boolean {
    if (this.n === 0) return false;
    if (this.idSet) return this.idSet.has(id);
    if (this.header.ids_sorted === false || ++this.idLookups > 64) return this.loadIdSet(check).has(id);
    let lo = 0;
    let hi = this.n - 1;
    let loId: string | null = null;
    let hiId: string | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const midId = this.meta(mid).id;
      if ((loId !== null && midId < loId) || (hiId !== null && midId > hiId)) return this.loadIdSet(check).has(id);
      if (midId === id) return true;
      if (midId < id) { lo = mid + 1; loId = midId; } else { hi = mid - 1; hiId = midId; }
    }
    return false;
  }

  private loadIdSet(check?: () => void): Set<string> {
    const ids = new Set<string>();
    const [off, len] = this.header.sections.meta;
    const raw = this.read(off, len);
    for (let d = 0; d < this.n; d++) {
      if ((d & 255) === 0) check?.();
      let m = this.metaCache.get(d);
      if (!m) {
        const a = this.metaOff[d]!;
        const b = this.metaOff[d + 1]!;
        if (a > b || b > len) throw incompatible('a damaged metadata table');
        m = JSON.parse(this.decoder.decode(raw.subarray(a, b))) as SkillMeta;
        this.metaCache.set(d, m);
      }
      ids.add(m.id);
    }
    this.idSet = ids;
    return ids;
  }
}
