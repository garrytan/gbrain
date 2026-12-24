/**
 * `config set <key> a b` kept `a` and said "Set"; `config unset <key> a` deleted the whole value (#13620). Both are
 * refused before anything is written: a list cut to its first word lets in what the person left out.
 */
import { inertText } from '../../core/agent-output.ts';
import { exitCliError, usageError } from '../../cli/cli-error.ts';

const COMMA_LISTS = ['sync.exclude', 'sync.include_hidden', 'facts.extract_cron_jobs'];
const JSON_LISTS = ['dream.synthesize.exclude_patterns'];

export function refuseExtraConfigWords(args: string[]): void {
  const [action, ...tail] = args;
  if ((action !== 'set' && action !== 'unset') || tail.some(a => a === '--help' || a === '-h')) return;
  const pattern = action === 'unset' ? tail.indexOf('--pattern') : -1;
  const words = tail.filter((a, i) => !a.startsWith('-') && (pattern < 0 || i !== pattern + 1));
  const [key = '', ...values] = pattern < 0 ? words : ['', ...words];
  if (values.length <= (action === 'set' ? 1 : 0)) return;
  const name = inertText(key, 80);
  if (action === 'unset') {
    exitCliError(usageError(`gbrain config unset takes ${pattern < 0 ? 'one key' : 'one --pattern prefix'} and got more words. Nothing was deleted.`,
      pattern < 0 ? `It deletes the whole value of ${name}. To take one entry off a list, read it with gbrain config get ${name} and set the list again without that entry.` : 'Run it once for each prefix.'), 'config');
  }
  const list = COMMA_LISTS.includes(key) ? values.map(v => v.replace(/,+$/, '')).join(',') : JSON_LISTS.includes(key) ? JSON.stringify(values) : null;
  exitCliError(usageError(`gbrain config set takes one value and got ${values.length} for ${name}. Nothing was written.`,
    list === null ? 'Put the whole value in quotes.' : 'Write the list as one value.',
    list === null ? {} : { fix: { argv: ['gbrain', 'config', 'set', key, list], consent: [], actor: 'agent', requires_exclusive: false, why: 'Sets the same words as one list.' } }), 'config');
}
