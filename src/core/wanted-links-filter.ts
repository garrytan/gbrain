/**
 * Pure filtering predicates for wanted_links (#12830).
 *
 * Kept zero-dependency so both link-extraction.ts and wanted-links-store.ts
 * (which derived-links.ts imports on every engine) can share the exact same
 * rules without introducing an import cycle.
 */

/**
 * Non-note binary, media, document, archive, font, and build-artifact file
 * extensions that should never become wanted_links targets when unresolved.
 * Excludes TLDs and code extensions (e.g. .io, .ai, .so, .ts, .js, .md) so
 * company slugs (`companies/acme.io`) and code pages remain unaffected.
 */
export const NON_NOTE_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'tif', 'tiff',
  'heic', 'heif', 'avif', 'psd', 'eps', 'sketch', 'fig',
  'mp3', 'mp4', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'webm', 'mov', 'avi',
  'mkv', 'm4v', 'wmv',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'rtf', 'epub', 'csv', 'tsv', 'parquet', 'sqlite',
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg', 'pkg', 'deb',
  'rpm', 'exe', 'dll', 'dylib', 'wasm', 'iso', 'apk', 'ipa',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'map', 'lock', 'log', 'bak', 'tmp', 'swp',
]);

const TRAILING_ASSET_EXT_RE = /\.([a-z0-9]{2,8})$/i;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SHELL_OPERATOR_RE = /=~|&&|\|\||==|!=|["`;]|\$\(|\$\{/;
const SHELL_VAR_RE = /(?:^|[\s"'(!=<>[,])\$(?:[A-Za-z_][A-Za-z0-9_]*|[?@*!#$-])/;
const SHELL_POSITIONAL_ONLY_RE = /^\$[0-9]$/;
const SHELL_SINGLE_QUOTED_RE = /(?:^|[\s(=!<>])'[^']*'(?:$|[\s)=!<>&|;])/;
const SHELL_UNARY_TEST_RE = /^(?:!\s+)?-[abcdefghknoprstuvwxzGLNORS]\s+\S/;
const SHELL_NEGATION_RE = /^!\s+\S/;
const SHELL_BINARY_TEST_RE = /\s(?:-(?:eq|ne|lt|le|gt|ge|nt|ot|ef)|=|<|>)\s/;

/**
 * Whether an origin page is an imported transcript that must not populate
 * `wanted_links`. Checks the DB-backed `source_kind` provenance column
 * (`transcript:*`) as well as `frontmatter.source_kind` (`transcript:*`) and
 * `frontmatter.transcript_import` so both DB-stamped and legacy/serialized
 * transcript pages are excluded consistently across all writers.
 */
export function isTranscriptOriginForWantedLinks(page: {
  source_kind?: string | null;
  frontmatter?: Record<string, unknown> | null;
}): boolean {
  const sourceKind = typeof page.source_kind === 'string' ? page.source_kind.trim().toLowerCase() : '';
  if (sourceKind.startsWith('transcript:')) return true;
  const fm = page.frontmatter && typeof page.frontmatter === 'object' ? page.frontmatter : null;
  if (!fm) return false;
  const fmSourceKind = typeof fm.source_kind === 'string' ? fm.source_kind.trim().toLowerCase() : '';
  if (fmSourceKind.startsWith('transcript:')) return true;
  const ti = fm.transcript_import;
  return ti === true || (typeof ti === 'object' && ti !== null);
}

/**
 * Whether a wikilink or wanted target looks like a bash/shell expression
 * rather than a note title or page slug. Allows legitimate handwritten note
 * titles with apostrophes (`O'Reilly`, `Founder's Guide`), single ampersands
 * (`R&D Strategy`), parentheses (`Project (2026)`), dollar amounts (`$10M Plan`),
 * and trailing punctuation (`Ship It!`).
 */
export function isShellExpressionTarget(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (CONTROL_CHARS_RE.test(s)) return true;
  if (SHELL_OPERATOR_RE.test(s)) return true;
  if (SHELL_VAR_RE.test(s) || SHELL_POSITIONAL_ONLY_RE.test(s)) return true;
  if (SHELL_SINGLE_QUOTED_RE.test(s)) return true;
  if (SHELL_UNARY_TEST_RE.test(s) || SHELL_NEGATION_RE.test(s)) return true;
  if (SHELL_BINARY_TEST_RE.test(s)) return true;
  return false;
}

/**
 * Whether a target path or filename ends with a non-note asset extension
 * (images, PDFs, audio/video, archives, fonts, spreadsheets, artifacts).
 */
export function isNonNoteAssetTarget(raw: string): boolean {
  const s = raw.trim().replace(/[?#].*$/, '');
  if (!s) return false;
  const base = s.slice(s.lastIndexOf('/') + 1);
  const match = TRAILING_ASSET_EXT_RE.exec(base);
  if (!match) return false;
  return NON_NOTE_ASSET_EXTENSIONS.has(match[1]!.toLowerCase());
}

/**
 * Shared target-level eligibility check for wanted_links rows (both slug and
 * bare-name refs). Caller still runs `validateSlug` for `ref_kind === 'slug'`.
 */
export function isAllowedWantedTarget(refKind: 'slug' | 'name', targetRef: string): boolean {
  const trimmed = targetRef.trim();
  if (!trimmed) return false;
  if (isShellExpressionTarget(trimmed) || isNonNoteAssetTarget(trimmed)) return false;
  if (refKind === 'name' && /[\\/]/.test(trimmed)) return false;
  return true;
}
