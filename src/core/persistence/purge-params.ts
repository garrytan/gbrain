import { opError } from '../ops/contract.ts';
import { hostFix } from '../ops/op-fix.ts';

const SAFE_SLUG = /^[a-z0-9][a-z0-9._/-]*$/i;

/** Shape/trust checks do not read the current page or resolve a replay target. */
export function assertPurgeParams(params: Record<string, unknown>, remote: boolean | undefined): void {
  const slug = typeof params.slug === 'string' && SAFE_SLUG.test(params.slug) ? params.slug : undefined;
  if (params.purge !== undefined && typeof params.purge !== 'boolean') {
    throw opError('invalid_params', 'purge must be a boolean.', `Pass purge: true (CLI: gbrain delete ${slug ?? '<slug>'} --purge).`);
  }
  if (params.retention !== undefined && (params.retention !== true || params.purge !== true || remote !== false)) {
    throw opError('invalid_params', 'retention is internal to the trusted local retention purge.', 'Omit retention; gbrain pages purge-deleted sets it.');
  }
  if (params.concept_hold !== undefined && (params.retention !== true || remote !== false)) {
    throw opError('invalid_params', 'concept_hold is internal to the concept rebuild\'s retention purge.', 'Omit concept_hold; concept synthesis sets it.');
  }
  if (params.source_deleted !== undefined && (typeof params.source_deleted !== 'string' || params.purge === true || remote !== false)) {
    throw opError('invalid_params', 'source_deleted is internal to an importer whose item is gone at the source.', 'Omit source_deleted; the importer sets it.');
  }
  if (params.automatic_retention !== undefined && (params.automatic_retention !== true || params.retention !== true || remote !== false)) {
    throw opError('invalid_params', 'automatic_retention is internal to the trusted local automatic retention purge.', 'Omit automatic_retention; automatic maintenance sets it.');
  }
  if (params.purge === true && remote !== false) {
    throw opError('permission_denied', 'purge is only available to the local CLI.',
      `Remote callers soft-delete only (omit purge; restore_page can undo it for 72h). To remove the page immediately the user runs \`gbrain delete ${slug ?? '<slug>'} --purge\` on the brain host.`,
      slug ? { fix: hostFix({ remote: true }, ['gbrain', 'delete', '--purge', '--', slug],
        'Purging skips the 72-hour restore window, so only the trusted CLI on the brain host may do it.', { consent: ['destructive'] }) } : {});
  }
}
