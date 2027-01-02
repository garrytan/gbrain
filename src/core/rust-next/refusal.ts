import { opError } from '../ops/contract.ts';

/** One to a line, so that two changes that each add a command don't meet here. */
const COMMANDS = [
  '`query`',
  '`search`',
  '`recall`',
  '`synthesize`',
  '`entity`',
  '`entity-timeline`',
  '`salience`',
  '`list`',
  '`backlinks`',
  '`graph`',
  '`context-pack`',
  '`delta`',
  '`whoami`',
  '`get`',
  '`put`',
  '`capture`',
  '`timeline-add`',
  '`edit`',
  '`delete`',
  '`restore`',
  '`remember`',
  '`correct`',
  '`forget`',
  '`x-search`',
  '`embed`',
  '`pages move`',
  '`sync`',
  '`sources` (list, status, add, archive, restore, federate, unfederate)',
  '`auth` (create, list, revoke)',
  '`transcripts archive`',
  '`google` (connect, status, calendars, disconnect)',
  '`autopilot`',
  '`doctor`',
  '`config` for the settings of search, briefs, backups and the request log',
  '`engine` (backup, restore)',
  '`serve`',
];

/** What a command that this engine doesn't have gets. */
export function rustNextRefusal(what: string) {
  return opError('engine_capability_missing', `The rust-next engine doesn't have ${what} yet. It has these commands of gbrain: ${COMMANDS.join(', ')}.`,
    'Use a pglite or postgres brain for this, or set another engine in config.json.', { why: 'This brain uses the opt-in rust-next engine, which is being built one capability at a time. Nothing was read or written.' });
}
