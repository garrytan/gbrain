/**
 * Frontmatter inference — synthesize YAML frontmatter from filesystem metadata.
 *
 * ## Why this exists
 *
 * GBrain's sync and import pipelines work fine without frontmatter — gray-matter
 * returns the full content as body, and `inferType`/`inferTitle` in markdown.ts
 * provide fallbacks. But the inferred metadata is minimal:
 *
 *   - `type` defaults to 'concept' for most paths
 *   - `title` is the slugified filename ("2010 04 13 Apr 13 Founders Mtg")
 *   - No `date` field, no `source` metadata, no folder-aware tagging
 *
 * This module provides **rich inference** — directory-aware type mapping, date
 * extraction from filenames, title cleanup (strip date prefixes, HTML entities),
 * heading extraction from content, and source/folder tagging. It produces a
 * complete frontmatter block that can be:
 *
 *   1. Written back to the file on disk (via `gbrain frontmatter generate --fix`)
 *   2. Used at import time without modifying the file (DB-only inference)
 *   3. Shown as a dry-run preview (via `gbrain frontmatter generate --dry-run`)
 *
 * ## Design principles
 *
 *   - **Never overwrite existing frontmatter.** If a file already has `---`, skip it.
 *   - **Infer from filesystem first, content second.** Directory path → type, filename → date + title,
 *     first `#` heading → title fallback, content → entity hints.
 *   - **Deterministic.** Same file always produces the same frontmatter. No LLM calls, no network.
 *   - **Extensible via rules.** The `DIRECTORY_RULES` table maps path patterns to type + source + tags.
 *     Adding a new directory convention = adding one rule.
 *   - **Safe.** centralized backups on write, `--dry-run` by default in CLI,
 *     idempotent.
 *
 * ## How it fits in the pipeline
 *
 * ```
 *   Sync/Import
 *     → file has frontmatter? → normal import (existing path)
 *     → file has NO frontmatter?
 *       → inferFrontmatter(filePath, content) → synthesize frontmatter
 *       → prepend to content → import as usual
 *       → optionally write back to disk (--write-back flag)
 * ```
 *
 * The inference runs BEFORE `parseMarkdown`, so the downstream pipeline sees
 * well-formed frontmatter and all the existing validation/chunking/embedding
 * logic works unchanged.
 *
 * ## Directory rules table
 *
 * Each rule matches a path pattern (case-insensitive prefix) and provides:
 *   - `type`: page type for the brain schema
 *   - `source`: optional source tag (e.g., "apple-notes", "therapy")
 *   - `tags`: optional additional tags
 *   - `datePattern`: where to look for dates — 'filename' (YYYY-MM-DD prefix),
 *     'dirname' (parent dir name), or 'none'
 *   - `titleStrategy`: how to extract title — 'filename' (strip date prefix),
 *     'heading' (first # in content), 'filename-full' (no date strip)
 */

import { basename, dirname, relative } from 'path';

// ─── Types ───────────────────────────────────────────────────────────

export interface InferredFrontmatter {
  title: string;
  type: string;
  date?: string;
  source?: string;
  tags?: string[];
  /** True if the file already has frontmatter (inference skipped). */
  skipped?: boolean;
  /** The rule that matched, for debugging. */
  matchedRule?: string;
}

export interface DirectoryRule {
  /** Case-insensitive path prefix to match (e.g., 'apple notes/'). */
  pathPrefix: string;
  /** Page type to assign. */
  type: string;
  /** Optional source tag. */
  source?: string;
  /** Optional tags to add. */
  tags?: string[];
  /** Where to look for dates. Default: 'filename'. */
  datePattern?: 'filename' | 'dirname' | 'none';
  /** How to extract title. Default: 'filename'. */
  titleStrategy?: 'filename' | 'heading' | 'filename-full';
}

// ─── Directory Rules ─────────────────────────────────────────────────
// Ordered from most specific to least specific. First match wins.
// Add new directory conventions here.

export const DIRECTORY_RULES: DirectoryRule[] = [
  // Apple Notes — bulk import from Apple Notes app. Filenames are
  // "YYYY-MM-DD Title.md" with HTML-styled content.
  {
    pathPrefix: 'apple notes/youtube shows/',
    type: 'apple-note',
    source: 'apple-notes',
    tags: ['youtube', 'shows'],
    datePattern: 'filename',
    titleStrategy: 'filename',
  },
  {
    pathPrefix: 'apple notes/photo-cameras/',
    type: 'apple-note',
    source: 'apple-notes',
    tags: ['photography'],
    datePattern: 'filename',
    titleStrategy: 'filename',
  },
  // Catch-all for Apple Notes not in a subfolder
  {
    pathPrefix: 'apple notes/',
    type: 'apple-note',
    source: 'apple-notes',
    datePattern: 'filename',
    titleStrategy: 'filename',
  },

  // Calendar diarization files
  {
    pathPrefix: 'daily/calendar/',
    type: 'calendar-index',
    source: 'calendar',
    datePattern: 'filename',
    titleStrategy: 'filename',
  },

  // Documentation/workspace repos. These make generated frontmatter useful
  // instead of flattening everything to the catch-all `note` type.
  { pathPrefix: 'docs/runbooks/', type: 'guide', source: 'docs', tags: ['runbook'], titleStrategy: 'heading' },
  { pathPrefix: 'runbooks/', type: 'guide', source: 'docs', tags: ['runbook'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/guides/', type: 'guide', source: 'docs', tags: ['guide'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/policies/', type: 'guide', source: 'docs', tags: ['policy'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/projects/', type: 'project', source: 'docs', tags: ['project'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/audits/', type: 'analysis', source: 'docs', tags: ['audit'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/research/', type: 'analysis', source: 'docs', tags: ['research'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/evaos/', type: 'architecture', source: 'docs', tags: ['evaos'], titleStrategy: 'heading' },
  { pathPrefix: 'docs/architecture/', type: 'architecture', source: 'docs', titleStrategy: 'heading' },
  { pathPrefix: 'docs/providers/', type: 'source', source: 'docs', tags: ['provider'], titleStrategy: 'heading' },
  { pathPrefix: 'security/', type: 'guide', source: 'docs', tags: ['security'], titleStrategy: 'heading' },
  { pathPrefix: 'support/', type: 'source', source: 'docs', tags: ['support'], titleStrategy: 'heading' },
  { pathPrefix: 'notes/', type: 'note', titleStrategy: 'heading' },

  // Personal sections
  {
    pathPrefix: 'personal/therapy/',
    type: 'therapy-session',
    source: 'therapy',
    datePattern: 'filename',
    titleStrategy: 'filename',
  },
  {
    pathPrefix: 'personal/reflections/',
    type: 'reflection',
    source: 'personal',
    datePattern: 'filename',
    titleStrategy: 'heading',
  },
  {
    pathPrefix: 'personal/',
    type: 'personal',
    source: 'personal',
    datePattern: 'none',
    titleStrategy: 'heading',
  },

  // Writing
  {
    pathPrefix: 'writing/essays/',
    type: 'essay',
    source: 'writing',
    datePattern: 'filename',
    titleStrategy: 'heading',
  },
  {
    pathPrefix: 'writing/ideas/',
    type: 'idea',
    source: 'writing',
    datePattern: 'filename',
    titleStrategy: 'heading',
  },
  {
    pathPrefix: 'writing/',
    type: 'writing',
    source: 'writing',
    datePattern: 'filename',
    titleStrategy: 'heading',
  },

  // Entity directories — these should already have frontmatter in most cases,
  // but the 55 people pages etc. that don't get handled here.
  { pathPrefix: 'people/', type: 'person', titleStrategy: 'heading' },
  { pathPrefix: 'companies/', type: 'company', titleStrategy: 'heading' },
  { pathPrefix: 'projects/', type: 'project', titleStrategy: 'heading' },
  { pathPrefix: 'civic/', type: 'civic', titleStrategy: 'heading' },
  { pathPrefix: 'events/', type: 'event', titleStrategy: 'heading', datePattern: 'filename' },
  { pathPrefix: 'meetings/', type: 'meeting', titleStrategy: 'heading', datePattern: 'filename' },
  { pathPrefix: 'media/', type: 'media', titleStrategy: 'heading' },

  // Catch-all for any remaining files. The CLI does not write this rule by
  // default; users must pass --include-catch-all so `type: note` means an
  // intentional fallback instead of "the script did not know what this was".
  { pathPrefix: '', type: 'note', titleStrategy: 'heading' },
];

// ─── Date extraction ─────────────────────────────────────────────────

/** Extract YYYY-MM-DD date from a filename like "2010-04-13 Apr 13 founders mtg.md" */
export function extractDateFromFilename(filename: string): string | null {
  // Pattern 1: YYYY-MM-DD prefix (with - or space separator after)
  const m1 = filename.match(/^(\d{4}-\d{2}-\d{2})[\s_-]/);
  if (m1) return m1[1];

  // Pattern 2: YYYY-MM-DD anywhere in filename
  const m2 = filename.match(/(\d{4}-\d{2}-\d{2})/);
  if (m2) return m2[1];

  // Pattern 3: "YYYY MM DD" with spaces
  const m3 = filename.match(/^(\d{4})\s+(\d{2})\s+(\d{2})\s/);
  if (m3) return `${m3[1]}-${m3[2]}-${m3[3]}`;

  return null;
}

// ─── Title extraction ────────────────────────────────────────────────

/** Extract title from filename, stripping date prefix and extension. */
export function extractTitleFromFilename(filename: string): string {
  // Remove .md extension
  let title = filename.replace(/\.md$/i, '');

  // Strip YYYY-MM-DD prefix (with separator)
  title = title.replace(/^\d{4}-\d{2}-\d{2}[\s_-]+/, '');

  // Strip YYYY MM DD prefix (space-separated)
  title = title.replace(/^\d{4}\s+\d{2}\s+\d{2}\s+/, '');

  // Clean up: title case, replace dashes/underscores with spaces
  title = title
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Don't title-case if it already has mixed case (e.g., "YC presidency")
  if (title === title.toLowerCase() || title === title.toUpperCase()) {
    title = title.replace(/\b\w/g, c => c.toUpperCase());
  }

  return title || 'Untitled';
}

/** Extract title from first heading (# ...) in content. */
export function extractTitleFromHeading(content: string): string | null {
  const lines = content.split('\n');
  for (const line of lines.slice(0, 20)) {
    const m = line.match(/^#\s+(.+)/);
    if (m) return m[1].trim();
  }
  return null;
}

// ─── Core inference ──────────────────────────────────────────────────

/**
 * Infer frontmatter for a file that has none.
 *
 * @param relativePath - Path relative to brain root (e.g., "Apple Notes/2010-04-13 Apr 13 founders mtg.md")
 * @param content - File content (may be empty)
 * @returns Inferred frontmatter fields
 */
export function inferFrontmatter(relativePath: string, content: string): InferredFrontmatter {
  // Check if file already has frontmatter
  const firstNonEmpty = content.split('\n').find(l => l.trim().length > 0);
  if (firstNonEmpty?.trim() === '---') {
    return { title: '', type: '', skipped: true };
  }

  const lowerPath = relativePath.toLowerCase();
  const filename = basename(relativePath);

  // Find matching rule
  let matchedRule: DirectoryRule | undefined;
  for (const rule of DIRECTORY_RULES) {
    if (lowerPath.startsWith(rule.pathPrefix.toLowerCase())) {
      matchedRule = rule;
      break;
    }
  }

  // Default rule if none matched
  if (!matchedRule) {
    matchedRule = { pathPrefix: '', type: 'note', titleStrategy: 'heading' };
  }

  // Extract date
  let date: string | undefined;
  const datePattern = matchedRule.datePattern ?? 'filename';
  if (datePattern === 'filename') {
    date = extractDateFromFilename(filename) ?? undefined;
  }

  // Extract title
  let title: string;
  const titleStrategy = matchedRule.titleStrategy ?? 'filename';
  if (titleStrategy === 'heading') {
    title = extractTitleFromHeading(content) ?? extractTitleFromFilename(filename);
  } else if (titleStrategy === 'filename-full') {
    title = filename.replace(/\.md$/i, '').replace(/[-_]/g, ' ').trim();
  } else {
    title = extractTitleFromFilename(filename);
  }

  // Build tags from rule + subfolder
  const tags = [...(matchedRule.tags ?? [])];
  // Add subfolder as tag for Apple Notes (e.g., "YC", "Politics")
  if (matchedRule.source === 'apple-notes' && matchedRule.pathPrefix === 'apple notes/') {
    const parts = relativePath.split('/');
    if (parts.length > 2) {
      const subfolder = parts[1].toLowerCase().replace(/\s+/g, '-');
      if (!tags.includes(subfolder)) tags.push(subfolder);
    }
  }

  return {
    title,
    type: matchedRule.type,
    date,
    source: matchedRule.source,
    tags: tags.length > 0 ? tags : undefined,
    matchedRule: matchedRule.pathPrefix || '(default)',
  };
}

/**
 * Is `title` safe to emit as an UNQUOTED YAML plain scalar?
 *
 * This is an allowlist on purpose. The previous denylist of "special" chars
 * (`/[:"\'#\[\]{}|>&*!?,]/`) could never be complete, and every gap corrupted
 * a page at import time:
 *   - a leading backtick or `@` (YAML c-reserved) threw a parse error — the
 *     failure that blocked `docs/guides/skillopt.md` and two siblings, since
 *     gbrain doc H1s are routinely `` `gbrain <cmd>` ``;
 *   - a leading `%` (directive indicator) threw the same way;
 *   - a leading `- ` parsed as a sequence entry, so `title` came back
 *     `undefined` — silent, and worse than the throw;
 *   - `true` / `2026` coerced to a boolean / number (the #1948/#1939 class).
 *
 * Inverting to an allowlist makes the worst case a redundant pair of quotes
 * instead of a broken or silently-wrong import. Non-ASCII titles (em dashes,
 * CJK) are quoted rather than enumerated — harmless, and it keeps the safe
 * set small enough to reason about.
 */
export function isSafePlainYamlScalar(title: string): boolean {
  // Must start with an ASCII letter: excludes every YAML indicator, plus the
  // digit-leading titles that would coerce to a number.
  if (!/^[A-Za-z][A-Za-z0-9 _.()/-]*$/.test(title)) return false;
  // Trailing whitespace does not survive a round trip.
  if (/\s$/.test(title)) return false;
  // YAML 1.1 boolean/null keywords js-yaml still coerces.
  return !/^(y|yes|n|no|true|false|on|off|null)$/i.test(title);
}

/**
 * One YAML scalar for a frontmatter (or pack YAML) line: plain when
 * `isSafePlainYamlScalar` proves it safe, otherwise a JSON double-quoted
 * string (valid YAML for every string, newlines and `---` included).
 */
export function yamlScalar(value: string): string {
  return isSafePlainYamlScalar(value) ? value : JSON.stringify(value);
}

/**
 * Generate a YAML frontmatter block from inferred fields.
 * Returns the `---\n...\n---\n` string to prepend to content.
 */
export function serializeFrontmatter(fm: InferredFrontmatter): string {
  if (fm.skipped) return '';

  const lines: string[] = ['---'];

  // Title — emit as a plain scalar ONLY when provably safe (see
  // isSafePlainYamlScalar). Everything else is quoted.
  lines.push(
    `title: ${yamlScalar(fm.title)}`,
  );

  lines.push(`type: ${fm.type}`);

  if (fm.date) {
    lines.push(`date: "${fm.date}"`);
  }

  if (fm.source) {
    lines.push(`source: ${fm.source}`);
  }

  if (fm.tags && fm.tags.length > 0) {
    // Single-quoted YAML flow is the canonical form (matches the auto-fix
    // engine's step 3a output and v0.37.5.0's YAML-aware validator). Fall
    // back to JSON.stringify (double quotes) only when the value contains an
    // apostrophe — YAML's single-quote escaping (`''`) reads poorly.
    lines.push(`tags: [${fm.tags.map(t => t.includes("'") ? JSON.stringify(t) : `'${t}'`).join(', ')}]`);
  }

  lines.push('---');
  return lines.join('\n') + '\n';
}

/**
 * Apply frontmatter inference to file content.
 * Returns the content with frontmatter prepended, or the original content if it already has frontmatter.
 */
export function applyInference(relativePath: string, content: string): { content: string; inferred: InferredFrontmatter } {
  const inferred = inferFrontmatter(relativePath, content);
  if (inferred.skipped) {
    return { content, inferred };
  }
  const fm = serializeFrontmatter(inferred);
  return { content: fm + '\n' + content, inferred };
}

/**
 * #6605: a canonical file read the way the importer reads it. A file with no frontmatter under a
 * directory-inference rule is imported with the frontmatter and tags inferred from its path
 * (`applyInference` after stripping a BOM: import-prepare.ts, import-file.ts), so comparing its raw bytes
 * with the stored row reads every untouched file as drift. `sourcePath` is the path the importer infers
 * from (`scannerSourcePath`). Inference is deterministic, so this reproduces what the import stored;
 * `inferred` is false when no rule applies (the bytes are read as they are).
 */
export function readCanonicalAsImported(bytes: string, sourcePath: string): { content: string; inferred: boolean } {
  const inference = applyInference(sourcePath, bytes.replace(/^\uFEFF/, ''));
  return inference.inferred.skipped === true ? { content: bytes, inferred: false } : { content: inference.content, inferred: true };
}
