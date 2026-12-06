/**
 * Bounded SKILL.md reader for the resolver: name, description,
 * when_to_use, triggers, `disable-model-invocation`, `eligible`, `deprecated`,
 * `replaced_by` and `audience: owner` (a skill only the agent's owner sees), plus
 * the first 4 KB of the body. Reads at most 64 KB of a file. Leaf module
 * (alias-bounded js-yaml via data-frontmatter.ts and the one-line description rule only).
 *
 * The body rule matches the Step 1 catalog builder: drop the frontmatter
 * fence, trim, keep the first 4,096 UTF-8 bytes without a split character.
 */
import { CORE_SCHEMA } from 'js-yaml';
import { loadBoundedYaml } from '../../data-frontmatter.ts';
import { oneLineDescription } from '../../skill-description.ts';

export const SKILL_FILE_CAP_BYTES = 64 * 1024;
export const BODY_CAP_BYTES = 4 * 1024;
export const REF_FILE_CAP_BYTES = 16 * 1024;
export const REF_EXCERPT_BYTES = 1024;
const MAX_REF_HEADINGS = 8;
const MAX_REF_SECTION_CHARS = 512;
const GENERIC_REF_STEMS = new Set(['index', 'readme', 'overview', 'notes', 'guide', 'reference', 'references']);
const GENERIC_REF_HEADINGS = new Set([
  'overview', 'usage', 'when to use', 'triggers', 'steps', 'examples', 'example',
  'notes', 'parameters', 'arguments', 'options', 'output', 'prerequisites',
  'references', 'table of contents', 'troubleshooting', 'install', 'installation', 'setup', 'configuration',
]);

export interface ReferenceDoc {
  triggers: string[];
  description: string;
  body: string;
  primaryTriggerCount?: number;
}

export interface SkillDoc {
  name?: string;
  description: string;
  whenToUse?: string;
  triggers: string[];
  modelInvocable: boolean;
  eligible: boolean;
  deprecated: boolean;
  replacedBy?: string;
  audience?: 'owner';
  /** The valid `gbrain_jobs` entries; a skill without the key declares none. */
  jobs?: SkillJob[];
  body: string;
}

/** What a declared job needs in the brain before it can win its signal. */
export const SKILL_JOB_REQUIRES = ['gmail', 'calendar', 'transcripts'] as const;
export type SkillJobRequirement = (typeof SKILL_JOB_REQUIRES)[number];
/**
 * One `gbrain_jobs` entry, the shape gskills' registry/index.json uses too:
 * `{signal, job, requires, est_minutes_per_unit?, install?}`. `install` is
 * accepted and never kept: an installed skill needs no install line, and
 * gbrain never shows one as a command to run.
 */
export interface SkillJob { signal: string; job: string; requires: SkillJobRequirement[]; est_minutes_per_unit?: number }

export const SKILL_JOBS_MAX = 16;
export const SKILL_JOB_TEXT_MAX = 80;
export const SKILL_JOB_MINUTES_MAX = 600;
const SIGNAL_ID = /^[a-z][a-z0-9_]{0,63}$/;
const CONTROL = /\u001b\[[0-9;?]*[ -\/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * `gbrain_jobs` from parsed front matter or an adapter's JSON entry: the
 * valid entries (at most SKILL_JOBS_MAX, one per signal, the first kept) and
 * a sentence per entry left out. The job line has escape sequences, control
 * and bidi characters removed and whitespace folded, and is at most
 * SKILL_JOB_TEXT_MAX characters. A signal is kept as declared; which signals
 * exist is the reader's call.
 */
export function parseSkillJobs(v: unknown): { jobs: SkillJob[]; problems: string[] } {
  if (v === undefined || v === null) return { jobs: [], problems: [] };
  if (!Array.isArray(v)) return { jobs: [], problems: ['gbrain_jobs is not a list of jobs.'] };
  const jobs: SkillJob[] = [];
  const problems: string[] = [];
  v.forEach((e, i) => {
    const o = e && typeof e === 'object' && !Array.isArray(e) ? e as Record<string, unknown> : null;
    const bad = (why: string) => problems.push(`gbrain_jobs entry ${i + 1} ${why}`);
    if (!o) return bad('is not an object.');
    if (typeof o.signal !== 'string' || !SIGNAL_ID.test(o.signal)) return bad('has no signal id (lowercase letters, digits and underscores).');
    const job = typeof o.job === 'string' ? o.job.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim() : '';
    if (!job) return bad('has no job line.');
    if ([...job].length > SKILL_JOB_TEXT_MAX) return bad(`has a job line over ${SKILL_JOB_TEXT_MAX} characters.`);
    const requires = o.requires === undefined ? [] : o.requires;
    if (!Array.isArray(requires) || requires.some(r => !(SKILL_JOB_REQUIRES as readonly unknown[]).includes(r))) return bad(`has requires other than ${SKILL_JOB_REQUIRES.join(', ')}.`);
    const minutes = o.est_minutes_per_unit;
    if (minutes !== undefined && !(typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 && minutes <= SKILL_JOB_MINUTES_MAX)) return bad(`has est_minutes_per_unit outside 0 to ${SKILL_JOB_MINUTES_MAX}.`);
    if (o.install !== undefined && typeof o.install !== 'string') return bad('has an install that is not a string.');
    if (jobs.some(j => j.signal === o.signal)) return bad(`repeats the signal ${o.signal}.`);
    if (jobs.length >= SKILL_JOBS_MAX) return bad(`is past the first ${SKILL_JOBS_MAX} jobs.`);
    jobs.push({ signal: o.signal, job, requires: [...new Set(requires as SkillJobRequirement[])].sort(), ...(minutes !== undefined ? { est_minutes_per_unit: minutes as number } : {}) });
  });
  return { jobs, problems };
}

export const cleanText = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();

function sliceUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

export function boundBody(text: string): string {
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  return sliceUtf8(body, BODY_CAP_BYTES);
}

export function yamlFields(raw: string): Record<string, unknown> | null {
  try {
    const v = loadBoundedYaml(raw, { schema: CORE_SCHEMA, json: true });
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const DEPRECATED_LINE = /^deprecated:\s*["']?true["']?\s*(?:#.*)?$/im;

/** `deprecated: true` (or the string "true"); fails closed on a `deprecated: true` line when the front matter does not parse. The trigger index reads it through this too. */
export const isDeprecated = (fm: Record<string, unknown> | null, raw: string): boolean => fm ? fm.deprecated === true || fm.deprecated === 'true' : DEPRECATED_LINE.test(raw);

/** Any non-empty `audience` keeps a skill to the owner: only `owner` is defined, and an unknown value or a typo fails closed. */
export function restricted(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return cleanText(v) !== '';
  if (Array.isArray(v)) return v.some((x) => restricted(x));
  return true;
}

const AUDIENCE_LINE = /^\s*["']?audience["']?\s*:/im;

/** Fails closed: an `audience` key in any letter case, or, when the front matter does not parse or is never closed, any line that looks like one. */
function ownerOnly(text: string, raw: string | null, fm: Record<string, unknown> | null): boolean {
  if (fm) return Object.entries(fm).some(([k, v]) => k.toLowerCase() === 'audience' && restricted(v));
  if (raw !== null) return AUDIENCE_LINE.test(raw);
  return /^\s*---[ \t]*\n/.test(text) && AUDIENCE_LINE.test(text);
}

function stringList(v: unknown): string[] {
  if (typeof v === 'string') return [cleanText(v)].filter(Boolean);
  if (!Array.isArray(v)) return [];
  return v.filter(x => typeof x === 'string' || typeof x === 'number').map(cleanText).filter(Boolean);
}

/** Parse one SKILL.md text (already bounded to SKILL_FILE_CAP_BYTES). */
export function parseSkillDoc(input: string): SkillDoc {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const raw = m ? m[1] : '';
  const fm = m ? yamlFields(raw) : null;
  const bodyText = m ? text.slice(m[0].length) : text;
  const yamlDescription = fm && typeof fm.description === 'string' ? cleanText(fm.description) : '';
  const description = yamlDescription || cleanText(oneLineDescription(raw, bodyText.replace(/^\n/, '')));
  const whenToUse = fm ? cleanText(fm.when_to_use ?? fm['when-to-use'] ?? '') : '';
  const replacedBy = fm && typeof fm.replaced_by === 'string' ? cleanText(fm.replaced_by) : '';
  const jobs = fm ? parseSkillJobs(fm.gbrain_jobs).jobs : [];
  return {
    name: fm && (typeof fm.name === 'string' || typeof fm.name === 'number') ? cleanText(fm.name) || undefined : undefined,
    description,
    ...(whenToUse ? { whenToUse } : {}),
    triggers: fm ? stringList(fm.triggers) : [],
    modelInvocable: !(fm && (fm['disable-model-invocation'] === true || fm['disable-model-invocation'] === 'true')),
    eligible: !(fm && (fm.eligible === false || fm.eligible === 'false')),
    deprecated: isDeprecated(fm, raw),
    ...(replacedBy ? { replacedBy } : {}),
    ...(ownerOnly(text, m ? raw : null, fm) ? { audience: 'owner' as const } : {}),
    ...(jobs.length ? { jobs } : {}),
    body: boundBody(text),
  };
}

/** Parse one bounded reference doc under `<skillDir>/references/*.md`: child name/stem, frontmatter triggers/description, non-generic headings, trigger section and bounded excerpt. */
export function parseReferenceDoc(input: string, stemName: string): ReferenceDoc {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const raw = m ? m[1]! : '';
  const fm = m ? yamlFields(raw) : null;
  const bodyText = (m ? text.slice(m[0].length) : text).trim();
  const triggers: string[] = [];
  const seen = new Set<string>();
  const addTrigger = (v: string) => {
    const t = cleanText(v);
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    triggers.push(t);
  };
  const stemClean = cleanText(stemName.replace(/[-_]+/g, ' '));
  if (stemClean && !GENERIC_REF_STEMS.has(stemClean.toLowerCase())) addTrigger(stemClean);
  if (fm && (typeof fm.name === 'string' || typeof fm.name === 'number')) addTrigger(String(fm.name).replace(/[-_:]+/g, ' '));
  if (fm) for (const t of stringList(fm.triggers)) addTrigger(t);

  const headings: string[] = [];
  const triggerSectionLines: string[] = [];
  const bodyLines: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;
  let inTriggerSection = false;
  let sawTriggerLine = false;
  let sawTriggerBullet = false;
  let lastBulletAdmitted = false;
  let lastWasProseTrigger = false;
  let sawBlankAfterTrigger = false;
  let triggerChars = 0;
  for (const line of bodyText.split('\n')) {
    const trimmed = line.trim();
    if (fenceLen > 0) {
      if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && trimmed.slice(fenceLen).replaceAll(fenceChar, '').trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
      bodyLines.push(line);
      continue;
    }
    const fmLine = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fmLine) {
      const marker = fmLine[1]!;
      const rest = fmLine[2]!;
      if (!(marker[0] === '`' && rest.includes(marker))) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      }
      bodyLines.push(line);
      continue;
    }
    const hm = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (hm) {
      const level = hm[1]!.length;
      let rawHeading = hm[2]!;
      let end = rawHeading.length;
      while (end > 0 && rawHeading[end - 1] === '#') end--;
      if (end < rawHeading.length && (end === 0 || /\s/.test(rawHeading[end - 1]!))) rawHeading = rawHeading.slice(0, end);
      const heading = cleanText(rawHeading.replace(/[`*_]/g, ''));
      const lower = heading.toLowerCase();
      inTriggerSection = level <= 3 && (lower === 'when to use' || lower === 'triggers' || lower === 'trigger phrases');
      sawTriggerLine = false;
      sawTriggerBullet = false;
      lastBulletAdmitted = false;
      lastWasProseTrigger = false;
      sawBlankAfterTrigger = false;
      if (level <= 3 && heading && !GENERIC_REF_HEADINGS.has(lower) && headings.length < MAX_REF_HEADINGS) headings.push(heading);
      if (!inTriggerSection) bodyLines.push(line);
      continue;
    }
    if (!inTriggerSection) {
      bodyLines.push(line);
      continue;
    }
    if (!trimmed) {
      if (sawTriggerLine) sawBlankAfterTrigger = true;
      lastWasProseTrigger = false;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const isBullet = /^(?:[-*+]|\d+[.)])\s+/.test(trimmed);
    if (sawTriggerBullet) {
      if (isBullet) {
        sawBlankAfterTrigger = false;
        lastWasProseTrigger = false;
      } else if (!sawBlankAfterTrigger && indent >= 2 && triggerSectionLines.length > 0) {
        if (lastBulletAdmitted && triggerChars < MAX_REF_SECTION_CHARS) {
          const cont = cleanText(trimmed);
          if (cont) {
            const piece = cont.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
            if (piece) {
              triggerSectionLines[triggerSectionLines.length - 1] += ` ${piece}`;
              triggerChars += piece.length + 1;
            }
          }
        }
        continue;
      } else {
        inTriggerSection = false;
        lastBulletAdmitted = false;
        lastWasProseTrigger = false;
        bodyLines.push(line);
        continue;
      }
    } else if (sawBlankAfterTrigger && !isBullet) {
      inTriggerSection = false;
      lastWasProseTrigger = false;
      bodyLines.push(line);
      continue;
    } else if (!isBullet && !lastWasProseTrigger && trimmed.endsWith(':')) {
      sawBlankAfterTrigger = false;
      continue;
    } else if (!isBullet && lastWasProseTrigger && !sawBlankAfterTrigger && triggerSectionLines.length > 0) {
      if (triggerChars < MAX_REF_SECTION_CHARS) {
        const cont = cleanText(trimmed);
        if (cont) {
          const piece = cont.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
          if (piece) {
            triggerSectionLines[triggerSectionLines.length - 1] += ` ${piece}`;
            triggerChars += piece.length + 1;
          }
        }
      }
      continue;
    }
    if (isBullet) lastBulletAdmitted = false;
    if (triggerChars < MAX_REF_SECTION_CHARS) {
      const cleaned = cleanText(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ''));
      if (cleaned) {
        const piece = cleaned.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
        if (piece) {
          triggerSectionLines.push(piece);
          triggerChars += piece.length + 1;
          sawTriggerLine = true;
          sawBlankAfterTrigger = false;
          if (isBullet) {
            sawTriggerBullet = true;
            lastBulletAdmitted = true;
            lastWasProseTrigger = false;
          } else {
            lastWasProseTrigger = true;
          }
        }
      }
    }
  }
  if (headings.length > 0) addTrigger(headings[0]!);
  const primaryTriggerCount = triggers.length;
  for (let i = 1; i < headings.length; i++) addTrigger(headings[i]!);
  for (const line of triggerSectionLines) addTrigger(line);

  const proseBody = bodyLines.join('\n').trim();
  const yamlDesc = fm && typeof fm.description === 'string' ? cleanText(fm.description) : '';
  const whenToUse = fm ? cleanText(fm.when_to_use ?? fm['when-to-use'] ?? '') : '';
  const firstDesc = yamlDesc || (proseBody ? cleanText(oneLineDescription(raw, proseBody)) : '');
  const description = whenToUse ? `${firstDesc} ${whenToUse}`.trim() : firstDesc;
  return { triggers, description, body: sliceUtf8(proseBody, REF_EXCERPT_BYTES), primaryTriggerCount };
}
