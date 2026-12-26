// hosts/projects joined people/companies after the 2026-08-06 memory eval: a
// bare infra token ("hive") fell through to slugify and recall returned
// nothing while the canonical hosts/<token> page + its facts sat one prefix
// away. `infra/` is deliberately NOT here — it is a mixed namespace of
// analysis/runbook documents (`infra/hive-dependency-audit-…`), and any such
// doc would trip the ambiguity gate and re-break bare-token resolution.
export const PREFIX_EXPANSION_DIRS = ['people', 'companies', 'hosts', 'projects'] as const;
/** Directories a bare entity name resolves under (findExactBasenameCandidates); factEntitySlugs reads the same set. */
export const BASENAME_DIRS = [...PREFIX_EXPANSION_DIRS, 'concepts'] as const;
/** GBRA-574 + GST-4795: directories whose page at <dir>/<key> covers a bare name key's facts for privacy and adoption: basename, identity, and fact-entity directories. */
export const NAME_KEY_PAGE_DIRS = [...BASENAME_DIRS, 'funds', 'orgs', 'organizations', 'deals', 'teams', 'products', 'services', 'vendors'] as const;

/** GST-7207: whether `key` is written the way name-key.ts writes a file name or a name with signs. */
export const isRenamedKeySql = (key: string): string => `(strpos(${key}, '/') = 0 AND ${key} ~ '([.]mdx?$|--(plus|sharp)([-./]|$))')`;

const unsignedSql = (key: string): string => `regexp_replace(${key}, '--(plus|sharp)(?=[-./]|$)', '', 'g')`;

/** The key a name had before GST-7207, from the one it has now: oldKey (name-key.ts) as SQL. */
export const oldKeySql = (key: string): string => `regexp_replace(${unsignedSql(key)}, '[.](mdx?)$', '-\\1')`;

/**
 * The pages a bare name key's facts are about, as a SQL array: `<dir>/<key>` under the NAME_KEY_PAGE_DIRS. A key GST-7207
 * writes also stands for the pages of the key the name had before and, for a file name of two or more words, of the page that file holds (`CLAUDE.md` is no page called Claude).
 */
export function nameKeyPagesSql(key: string): string {
  const inDirs = (slug: string) => NAME_KEY_PAGE_DIRS.map(dir => `'${dir}/' || ${slug}`).join(', ');
  const file = `regexp_replace(${unsignedSql(key)}, '[.]mdx?$', '')`;
  return `ARRAY[${inDirs(key)}] || CASE WHEN ${isRenamedKeySql(key)} THEN ARRAY[${oldKeySql(key)}, ${inDirs(oldKeySql(key))}] || CASE WHEN strpos(${file}, '-') > 0 THEN ARRAY[${file}, ${inDirs(file)}] ELSE ARRAY[]::text[] END ELSE ARRAY[]::text[] END`;
}
