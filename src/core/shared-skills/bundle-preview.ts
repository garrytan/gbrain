import { opError } from '../ops/contract.ts';

type BundleWriter = 'put_skill' | 'delete_skill' | 'import_skill_proposal';

export function isSkillBundleWriter(operation: string): operation is BundleWriter {
  return operation === 'put_skill' || operation === 'delete_skill' || operation === 'import_skill_proposal';
}

export function skillBundlePreviewError(operation: BundleWriter) {
  return opError('invalid_params', `${operation} does not support dry_run or --dry-run. No skill was changed.`,
    operation === 'delete_skill'
      ? 'Inspect the current skill and revision with get_skill before deciding whether to delete it.'
      : 'Check the staged folder with gbrain skills check <folder> --target local --json. This checks the files, not publication permissions.');
}
