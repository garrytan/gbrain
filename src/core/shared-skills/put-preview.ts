import { opError } from '../ops/contract.ts';

export function putSkillPreviewError() {
  return opError('invalid_params', 'put_skill does not support dry_run or --dry-run. Nothing was published.',
    'Check the staged folder with gbrain skills check <folder> --target local --json. This checks the files, not publication permissions.');
}
