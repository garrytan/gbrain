/**
 * Pure skill-sync helpers shared by G2 (personal follow) and G6 (team share):
 * - Deterministic skill folder -> put_skill file closure mapping
 * - Owner-only audience frontmatter enforcement on materialized followed skills
 * - G8 known-person-names scanning over bounded skill files
 * - Receiving-machine lint, size and secret verification before installing a followed revision
 *
 * Pure module: no filesystem, environment, network or database reads.
 */
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { KnownNameKind, KnownPerson } from '../ops/known-names.ts';
import { scanText } from '../secret-scan.ts';
import type { SharedSkillFileInput, SkillFileClass } from '../shared-skills/model.ts';
import { parseSkillDoc, yamlFields } from './resolver/frontmatter.ts';

export const PERSONAL_SKILLS_SOURCE_DEFAULT = 'personal-skills';
export const PERSONAL_SKILLS_PACK_ID = 'personal-skills';
export const SHARE_PACK_ID_DEFAULT = 'shared-skills';
export const SKILL_SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_MD_MAX = 16 * 1024;
const DESC_MAX = 1024;
const MAX_FILES = 64;
const MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 4;
const NAME_HITS_CAP = 200;

const SCRIPT_EXTS = new Set(['.sh', '.bash', '.zsh', '.py', '.ts', '.js', '.mjs', '.cjs', '.rb', '.pl', '.ps1', '.bat', '.cmd']);
const REFERENCE_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.xml', '.html', '.css', '.sql']);

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function extOf(relPath: string): string {
  const slash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function classifySkillFile(relPath: string, mode?: number): SkillFileClass {
  const norm = relPath.replace(/\\/g, '/');
  if (norm === 'SKILL.md') return 'prose';
  if ((mode ?? 0) & 0o111) return 'script';
  const ext = extOf(norm);
  if (SCRIPT_EXTS.has(ext)) return 'script';
  if (REFERENCE_EXTS.has(ext)) return 'reference';
  return 'asset';
}

export function inferMediaType(relPath: string): string {
  const ext = extOf(relPath);
  switch (ext) {
    case '.md': return 'text/markdown';
    case '.json': return 'application/json';
    case '.yaml':
    case '.yml': return 'application/yaml';
    case '.txt':
    case '.csv':
    case '.tsv':
    case '.toml':
    case '.sql':
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.py':
    case '.ts':
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.rb':
    case '.pl':
    case '.css': return 'text/plain';
    case '.html': return 'text/html';
    case '.xml': return 'application/xml';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.svg': return 'image/svg+xml';
    case '.pdf': return 'application/pdf';
    default: return 'application/octet-stream';
  }
}

export interface BundleFileMeta { path: string; sha256: string; bytes: number }

export interface BuiltPutSkillBundle {
  files: SharedSkillFileInput[];
  total_bytes: number;
  file_hashes: Record<string, string>;
  file_classes: SkillFileClass[];
  description: string;
  triggers: string[];
}

/**
 * Map a skill folder's immutable bounded inventory into a complete put_skill
 * file closure under skills/<name>/..., with SKILL.md depending on every other
 * file so normalizeSkillFiles accepts the full tree.
 */
export function buildPutSkillFiles(
  name: string,
  files: readonly BundleFileMeta[],
  contents: ReadonlyMap<string, Buffer>,
  opts: { modes?: ReadonlyMap<string, number>; audience?: readonly string[] } = {},
): BuiltPutSkillBundle {
  const audience = opts.audience?.length ? [...opts.audience] : ['readers'];
  const kept = files
    .filter(f => f.path.split(/[\/]/)[0]?.toLowerCase() !== 'skillopt')
    .map(f => ({ ...f, norm: f.path.replace(/\\/g, '/') }))
    .sort((a, b) => a.norm.localeCompare(b.norm));

  const nonMain = kept.filter(f => f.norm !== 'SKILL.md').map(f => `skills/${name}/${f.norm}`);
  const out: SharedSkillFileInput[] = [];
  const fileHashes: Record<string, string> = {};
  const classes = new Set<SkillFileClass>();
  let totalBytes = 0;
  let description = '';
  let triggers: string[] = [];

  for (const f of kept) {
    const buf = contents.get(f.path);
    if (!buf) throw new Error(`Missing file bytes for ${f.path}`);
    const canonicalPath = `skills/${name}/${f.norm}`;
    const fileClass = classifySkillFile(f.norm, opts.modes?.get(f.path));
    classes.add(fileClass);
    const isText = isUtf8(buf) && !buf.includes(0);
    const encoding: 'utf8' | 'base64' = isText ? 'utf8' : 'base64';
    const content = isText ? buf.toString('utf8') : buf.toString('base64');
    if (f.norm === 'SKILL.md') {
      const doc = parseSkillDoc(content);
      description = doc.description;
      triggers = doc.triggers;
    }
    out.push({
      path: canonicalPath,
      content,
      encoding,
      file_class: fileClass,
      audience,
      media_type: inferMediaType(f.norm),
      depends_on: f.norm === 'SKILL.md' ? nonMain : [],
    });
    fileHashes[canonicalPath] = sha256(buf);
    totalBytes += buf.length;
  }

  return {
    files: out,
    total_bytes: totalBytes,
    file_hashes: fileHashes,
    file_classes: [...classes].sort(),
    description,
    triggers,
  };
}

/**
 * Guarantee that a materialized followed SKILL.md from an owner-only source
 * carries `audience: owner` in its YAML frontmatter regardless of what the
 * remote author wrote, so every harness's native resolver enforces owner-only
 * visibility (d21).
 */
export function enforceOwnerAudienceFrontmatter(skillMdText: string): string {
  const m = /^\uFEFF?(---)[ \t]*(\r?\n)([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(skillMdText);
  if (!m) {
    const empty = /^\uFEFF?(---)[ \t]*(\r?\n)---[ \t]*(\r?\n|$)/.exec(skillMdText);
    if (!empty) return skillMdText;
    const nl = empty[2]!;
    return '---' + nl + 'audience: owner' + nl + '---' + empty[3]! + skillMdText.slice(empty[0].length);
  }
  const [, , nl, yamlBody, closeTail] = m;
  const lines = yamlBody!.split(/\r?\n/);
  const cleaned: string[] = [];
  let skippingBlock = false;
  for (const line of lines) {
    if (skippingBlock) {
      if (/^[ \t]+/.test(line) || /^[ \t]*-/.test(line) || line.trim() === '') continue;
      skippingBlock = false;
    }
    if (/^["']?audience["']?[ \t]*:/i.test(line)) {
      const rest = line.slice(line.indexOf(':') + 1).trim();
      const withoutComment = rest.replace(/[ \t]+#.*$/, '').trim();
      if (withoutComment === '' || withoutComment.startsWith('#') || /^[|>][0-9+-]*$/.test(withoutComment)) skippingBlock = true;
      continue;
    }
    cleaned.push(line);
  }
  cleaned.push('audience: owner');
  return '---' + nl! + cleaned.join(nl!) + nl! + '---' + closeTail! + skillMdText.slice(m[0].length);
}

export interface NameHit {
  file: string;
  line: number;
  slug: string;
  kind: KnownNameKind;
}

const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;
const MULTI_SEP_RE = /^[\s_-]$/;

function isWordCharBefore(s: string, idx: number): boolean {
  if (idx <= 0) return false;
  let cp = s.codePointAt(idx - 1)!;
  if (cp >= 0xdc00 && cp <= 0xdfff && idx >= 2) {
    const hi = s.charCodeAt(idx - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) cp = s.codePointAt(idx - 2)!;
  }
  return WORD_CHAR_RE.test(String.fromCodePoint(cp));
}

function isWordCharAt(s: string, idx: number): boolean {
  if (idx >= s.length) return false;
  return WORD_CHAR_RE.test(String.fromCodePoint(s.codePointAt(idx)!));
}

function matchesSingleToken(hay: string, needle: string): boolean {
  let from = 0;
  while (from <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) return false;
    if (!isWordCharBefore(hay, idx) && !isWordCharAt(hay, idx + needle.length)) return true;
    from = idx + 1;
  }
  return false;
}

function findMultiTokenMatches(hayLower: string, tokensLower: readonly string[], stopAfterFirst: boolean): number[] {
  const first = tokensLower[0]!;
  const out: number[] = [];
  let from = 0;
  while (from <= hayLower.length - first.length) {
    const idx = hayLower.indexOf(first, from);
    if (idx === -1) break;
    from = idx + 1;
    if (isWordCharBefore(hayLower, idx)) continue;
    let pos = idx + first.length;
    let matched = true;
    for (let t = 1; t < tokensLower.length; t++) {
      const sepStart = pos;
      while (pos < hayLower.length && MULTI_SEP_RE.test(hayLower[pos]!)) pos++;
      if (pos === sepStart) { matched = false; break; }
      const tok = tokensLower[t]!;
      if (!hayLower.startsWith(tok, pos)) { matched = false; break; }
      pos += tok.length;
    }
    if (matched && !isWordCharAt(hayLower, pos)) {
      out.push(idx);
      if (stopAfterFirst) return out;
      from = pos;
    }
  }
  return out;
}

type CompiledMatcher =
  | { slug: string; kind: KnownNameKind; multiToken: false; caseInsensitive: boolean; needle: string }
  | { slug: string; kind: KnownNameKind; multiToken: true; tokensLower: string[] };

function matchesLine(m: CompiledMatcher, raw: string, lower: string): boolean {
  if (m.multiToken) return findMultiTokenMatches(lower, m.tokensLower, true).length > 0;
  return matchesSingleToken(m.caseInsensitive ? lower : raw, m.needle);
}

function compileNameMatchers(people: readonly KnownPerson[]): CompiledMatcher[] {
  const out: CompiledMatcher[] = [];
  const seen = new Set<string>();
  for (const person of people) {
    for (const n of person.names) {
      const text = n.text.normalize('NFKC').trim();
      if (!text) continue;
      if (n.kind === 'handle') {
        const bare = text.startsWith('@') ? text : '@' + text;
        if (bare.length < 3) continue;
        const lower = bare.toLowerCase();
        const key = 'h:' + lower;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ slug: person.slug, kind: 'handle', multiToken: false, caseInsensitive: true, needle: lower });
        continue;
      }
      if (!n.single_token) {
        const tokens = text.split(/\s+/).filter(Boolean).map(t => t.toLowerCase());
        if (tokens.length < 2) continue;
        const key = 'm:' + tokens.join(' ');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ slug: person.slug, kind: n.kind, multiToken: true, tokensLower: tokens });
        continue;
      }
      if (text.length < 3) continue;
      const caseInsensitive = text.length >= 4;
      const needle = caseInsensitive ? text.toLowerCase() : text;
      const key = 's:' + needle;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ slug: person.slug, kind: n.kind, multiToken: false, caseInsensitive, needle });
    }
  }
  return out;
}

/**
 * Scan every outbound file path and UTF-8 file in a bounded skill inventory
 * against G8 known person names (NFKC-normalized, including line-wrapped
 * multi-word names). Returns file, line (0 for path matches, 1-based for
 * content), matched person slug and match kind (capped at 200).
 */
export function scanKnownNames(
  files: readonly BundleFileMeta[],
  contents: ReadonlyMap<string, Buffer>,
  people: readonly KnownPerson[],
): NameHit[] {
  if (!people.length) return [];
  const matchers = compileNameMatchers(people);
  if (!matchers.length) return [];
  const multiMatchers = matchers.filter((m): m is Extract<CompiledMatcher, { multiToken: true }> => m.multiToken);
  const hits: NameHit[] = [];
  const seenHit = new Set<string>();
  const record = (file: string, line: number, slug: string, kind: KnownNameKind): boolean => {
    const key = file + ':' + line + ':' + slug;
    if (seenHit.has(key)) return false;
    seenHit.add(key);
    hits.push({ file, line, slug, kind });
    return hits.length >= NAME_HITS_CAP;
  };
  for (const f of files) {
    const normPath = f.path.normalize('NFKC');
    const normPathLower = normPath.toLowerCase();
    for (const m of matchers) {
      if (matchesLine(m, normPath, normPathLower) && record(f.path, 0, m.slug, m.kind)) return hits;
    }
    const buf = contents.get(f.path);
    if (!buf || !isUtf8(buf) || buf.includes(0)) continue;
    const rawLines = buf.toString('utf8').split(/\r?\n/);
    const normLinesLower: string[] = [];
    const lowerLineStarts: number[] = [];
    let offset = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]!.normalize('NFKC');
      const lineLower = line.toLowerCase();
      normLinesLower.push(lineLower);
      lowerLineStarts.push(offset);
      offset += lineLower.length + 1;
      if (!line.trim()) continue;
      for (const m of matchers) {
        if (matchesLine(m, line, lineLower) && record(f.path, i + 1, m.slug, m.kind)) return hits;
      }
    }
    if (multiMatchers.length > 0 && normLinesLower.length > 1) {
      const joinedLower = normLinesLower.join('\n');
      for (const m of multiMatchers) {
        for (const idx of findMultiTokenMatches(joinedLower, m.tokensLower, false)) {
          let lineNum = 1;
          for (let j = lowerLineStarts.length - 1; j >= 0; j--) {
            if (lowerLineStarts[j]! <= idx) { lineNum = j + 1; break; }
          }
          if (record(f.path, lineNum, m.slug, m.kind)) return hits;
        }
      }
    }
  }
  return hits;
}

export type FollowedValidation =
  | { ok: true; inventory_sha256: string }
  | { ok: false; reasons: string[]; secrets: Array<{ file: string; line: number; pattern: string }> };

/**
 * Receiving-machine check for a followed skill revision (d18): validates path
 * confinement, size bounds, SKILL.md frontmatter and secrets BEFORE anything
 * is written to the live followed folder.
 */
export function isSafeRelativeSkillPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.endsWith('/') || rel.includes('\\') || /[\x00-\x1f\x7f]/.test(rel)) return false;
  const segs = rel.split('/');
  return segs.length <= MAX_DEPTH + 1 && !segs.some(s => !s || s === '.' || s === '..' || s.startsWith('.'));
}

export function validateFollowedBundle(
  name: string,
  files: ReadonlyMap<string, Buffer>,
  opts: { requireOwnerAudience?: boolean } = {},
): FollowedValidation {
  const reasons: string[] = [];
  const secrets: Array<{ file: string; line: number; pattern: string }> = [];
  if (!SKILL_NAME_RE.test(name)) reasons.push(`invalid skill name "${name}"`);
  if (files.size < 1) reasons.push('empty skill bundle');
  if (files.size > MAX_FILES) reasons.push(`bundle has ${files.size} files (limit ${MAX_FILES})`);

  let totalBytes = 0;
  const sortedPaths = [...files.keys()].sort();
  const invParts: string[] = [];
  const lowerSeen = new Map<string, string>();
  const dirPrefixes = new Set<string>();
  const validLowerPaths: Array<{ rel: string; lower: string }> = [];

  for (const rel of sortedPaths) {
    const buf = files.get(rel)!;
    totalBytes += buf.length;
    if (!isSafeRelativeSkillPath(rel)) {
      reasons.push(`unsafe file path "${rel}"`);
      continue;
    }
    const lower = rel.toLowerCase();
    const priorCase = lowerSeen.get(lower);
    if (priorCase !== undefined) {
      reasons.push(`case-colliding file paths "${priorCase}" and "${rel}"`);
      continue;
    }
    lowerSeen.set(lower, rel);
    const segs = lower.split('/');
    if (rel !== 'SKILL.md' && segs[segs.length - 1] === 'skill.md') {
      reasons.push(`unexpected nested or mis-cased SKILL.md at "${rel}"`);
      continue;
    }
    for (let i = 1; i < segs.length; i++) {
      dirPrefixes.add(segs.slice(0, i).join('/'));
    }
    validLowerPaths.push({ rel, lower });
    invParts.push(rel + '\0' + sha256(buf));
    if (!isUtf8(buf) || buf.includes(0)) {
      reasons.push(`file "${rel}" is binary or not valid UTF-8 text`);
      continue;
    }
    const text = buf.toString('utf8');
    for (const hit of scanText(text)) secrets.push({ file: rel, line: hit.line, pattern: hit.pattern });
  }
  for (const { rel, lower } of validLowerPaths) {
    if (dirPrefixes.has(lower)) {
      reasons.push(`file path "${rel}" collides with a directory prefix`);
    }
  }

  if (totalBytes > MAX_BYTES) reasons.push(`bundle is ${totalBytes} bytes (limit ${MAX_BYTES})`);

  const skillMdBuf = files.get('SKILL.md');
  if (!skillMdBuf) {
    reasons.push('SKILL.md is missing');
  } else if (!isUtf8(skillMdBuf) || skillMdBuf.includes(0)) {
    reasons.push('SKILL.md is not valid UTF-8 text');
  } else {
    const maxSkillMd = opts.requireOwnerAudience !== false ? SKILL_MD_MAX + 32 : SKILL_MD_MAX;
    if (skillMdBuf.length > maxSkillMd) reasons.push(`SKILL.md is ${skillMdBuf.length} bytes (limit ${SKILL_MD_MAX})`);
    const text = skillMdBuf.toString('utf8');
    const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.replace(/^\uFEFF/, ''));
    const fm = fmMatch ? yamlFields(fmMatch[1]!) : null;
    if (!fm) {
      reasons.push('SKILL.md has no YAML frontmatter');
    } else {
      const fmName = typeof fm.name === 'string' ? fm.name.trim() : '';
      if (!fmName || !SKILL_NAME_RE.test(fmName)) reasons.push('frontmatter name is missing or invalid');
      else if (fmName !== name) reasons.push(`frontmatter name "${fmName}" does not match skill "${name}"`);
      const desc = typeof fm.description === 'string' ? fm.description.trim() : '';
      if (!desc) reasons.push('frontmatter description is empty');
      else if (Buffer.byteLength(desc) > DESC_MAX) reasons.push(`description exceeds ${DESC_MAX} bytes`);
      if (opts.requireOwnerAudience !== false) {
        const parsed = parseSkillDoc(text);
        if (fm.audience !== 'owner' || parsed.audience !== 'owner') {
          reasons.push('SKILL.md frontmatter audience is not owner');
        }
      }
    }
  }

  if (secrets.length > 0) reasons.push(`${secrets.length} secret(s) detected`);
  if (reasons.length > 0) return { ok: false, reasons, secrets };
  return { ok: true, inventory_sha256: sha256(invParts.join('\n')) };
}
