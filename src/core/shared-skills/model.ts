export type SkillFileClass = 'prose' | 'reference' | 'asset' | 'script';
export interface SharedSkillKey {
  brain_id: string;
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  name: string;
}
export interface SharedSkillFile {
  path: string;
  file_class: SkillFileClass;
  audience: string[];
  media_type: string;
  size: number;
  sha256: string;
  depends_on: string[];
}
export interface StoredSkillFile extends SharedSkillFile { content: string; }
export interface SharedSkillFileInput {
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
  file_class: SkillFileClass;
  audience?: string[];
  media_type?: string;
  depends_on?: string[];
}
export interface SharedSkillPolicy {
  version: 1;
  enabled: boolean;
  classes: SkillFileClass[];
  audiences: string[];
  requirements: string[];
  allow_follow: boolean;
}
export interface SharedSkillPutInput {
  request_id?: string;
  expected_revision: string | null;
  source_id?: string;
  source_incarnation?: string;
  pack_id: string;
  name: string;
  description?: string;
  triggers?: string[];
  requirements?: string[];
  files: SharedSkillFileInput[];
  private?: boolean;
}
/** One skill another skill needs, pinned to an exact revision and its content digest. */
export interface SkillDependencyRef {
  qualified_id: string;
  source_incarnation: string;
  revision: string;
  content_digest: string;
  required: boolean;
}
export interface SkillMetadata {
  description: string;
  when_to_use?: string;
  /** Cross-skill dependencies; `files[].depends_on` stays the file closure inside one skill. */
  depends_on?: SkillDependencyRef[];
  triggers: string[];
  requirements: string[];
  private: boolean;
  audience: string[];
  writes_pages: boolean;
  mutating: boolean;
  file_policy: Array<Pick<SharedSkillFile, 'file_class' | 'audience'>>;
  /** #5150: false when the SKILL.md declared no `tools`, so readers inherit the caller's brain tools; absent on revisions published before it was recorded. */
  tools_declared?: boolean;
}
/** What a file's bytes are, without the bytes: `sha256` is bare hex, `content_digest` the same hash as `sha256:<hex>`. */
export interface SkillAssetEntry extends Pick<SharedSkillFile, 'path' | 'file_class' | 'media_type' | 'size' | 'sha256'> { content_digest: string; }
export interface SharedSkillSummary extends SharedSkillKey, Omit<SkillMetadata, 'file_policy' | 'tools_declared' | 'depends_on' | 'private'> {
  /** Absent for a `skills_read` caller, which never sees a private skill. */
  private?: boolean;
  qualified_id: string;
  revision: string;
  /** Hash of the files this caller may read in this revision; see `skillContentDigest`. */
  content_digest: string;
  assets_manifest: SkillAssetEntry[];
  depends_on: SkillDependencyRef[];
  declared_tools: string[];
  /** Published text is data. Reading it grants no tool, memory or owner authority. */
  trust: 'untrusted_remote';
  grants_execution_authority: false;
  policy_epoch: string;
  allow_follow: boolean;
  delivery: 'prose_only' | 'complete';
  usable_tools: string[];
  unavailable_tools: string[];
  unavailable_requirements: string[];
  usable: boolean;
}
export interface SharedSkillSourceStatus {
  source_id: string;
  source_incarnation: string;
  owner_only: boolean;
  policy_enabled: boolean;
  allow_follow: boolean;
}
export interface SharedSkillList {
  schema_version: 2;
  brain_id: string;
  /** True when `if_view_token` still names this caller's catalog; `skills` is then empty. */
  not_modified: boolean;
  view_token: string;
  /** Hash of the policy epochs behind the visible skills. */
  policy_epoch: string;
  serving_epoch: string;
  skills: SharedSkillSummary[];
  next_cursor?: string;
  source_status?: SharedSkillSourceStatus | null;
}
export interface SharedSkillDetail extends SharedSkillSummary {
  schema_version: 2;
  body: string;
  body_sha256: string;
  files: Array<SharedSkillFile & { content_digest: string }>;
}
export interface SharedSkillSelector {
  name?: string;
  qualified_id?: string;
  brain_id?: string;
  source_id?: string;
  source_incarnation?: string;
  pack_id?: string;
  revision?: string;
  expected_content_digest?: string;
}
export interface StoredSkillRevision {
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  name: string;
  revision: string;
  metadata: SkillMetadata;
  files: StoredSkillFile[];
  deleted: boolean;
  policy_epoch: string;
}
/**
 * `files` bounds one skill's declared files. `packFiles` bounds one canonical
 * publication (adoption writes one SKILL.md per declared skill plus
 * skillpack.json); it equals the persistence bundle bound
 * (`BUNDLE_FILE_LIMITS.files`) that the journal enforces on every bundle (#5476).
 */
export const SHARED_SKILL_LIMITS = Object.freeze({ files: 64, packFiles: 128, fileBytes: 1024 * 1024,
  skillMdBytes: 256 * 1024, bundleBytes: 4 * 1024 * 1024, closureDepth: 12,
  pageSize: 100, catalogSkills: 10_000 });
