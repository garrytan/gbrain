import type { Action } from '../agent-output.ts';
import { opError } from '../ops/contract.ts';
import { isNeverFiledDerivedPage, type RecordedFile } from '../storage-config.ts';
import { sourceDbOnlyVerdict } from './source-storage.ts';
import type { GitHoldRecord } from './sync-holds.ts';

export function readHoldRecordSql(alias: 'h' | 'x', pageJoined = false): string {
  const record = `${alias}.completed_keys->0`;
  const missing = `p.source_id=s.id AND p.slug=${record}->>'slug' AND p.deleted_at IS NULL
    AND p.source_path IS NULL AND p.source_uri IS NULL AND p.withheld_source_path IS NULL AND p.database_only_reason IS NULL`;
  const unrecorded = pageJoined ? missing : `EXISTS (SELECT 1 FROM pages p WHERE p.id=(${record}->>'page_id')::int AND ${missing})`;
  return `CASE WHEN COALESCE(s.config->>'mirror_read_only','false')='true' THEN ${pageJoined ? record : `jsonb_set(${record},'{read_only_checkout}','true'::jsonb)`}
    WHEN ${record}->>'code'='file_drift' AND ${unrecorded} THEN jsonb_set(${record},'{unrecorded_origin}','true'::jsonb)
    ELSE ${record} END`;
}

type DriftRecord = Pick<GitHoldRecord, 'code' | 'meta'> & Partial<Pick<GitHoldRecord, 'slug' | 'unrecorded_origin'>>;

export function unfiledDrift(record: DriftRecord): boolean {
  return record.code === 'file_drift' && record.meta.side !== 'deleted' && !record.meta.shared_origin
    && record.unrecorded_origin === true && !!record.slug && isNeverFiledDerivedPage(record.slug, {});
}

export function originReview(sourceId: string, slug: string, path?: string, declared = false): Action & { user_message: string } {
  const reason = declared
    ? `The source declares ${slug} under storage.db_only and the page has no recorded file origin.`
    : `The derived page ${slug} has no recorded file origin. Git tracking alone does not establish one.`;
  const review = `Keep both copies. Compare the database page in '${sourceId}' with ${path ?? 'the file in the checkout'} and check gbrain.yml. Ask the source owner which copy should be authoritative.`;
  return { ask_user: true, actor: 'user', consent: [], requires_exclusive: false,
    argv: ['gbrain', 'get', '--source', sourceId, '--', slug], why: `${reason} Reconciliation cannot use the file at this path. ${review}`,
    user_message: `${reason} ${review}` };
}

export function blockedOriginRefusal(root: string, sourceId: string, slug: string, page: RecordedFile, detail?: string) {
  const declared = sourceDbOnlyVerdict(root, slug) === true;
  if (!declared && !isNeverFiledDerivedPage(slug, page)) return null;
  const fix = originReview(sourceId, slug, undefined, declared);
  return opError('source_changed', fix.why, fix.user_message, { detail, fix });
}
