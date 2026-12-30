/**
 * What a new install reads about usage counts (docs/guides/telemetry.md): the
 * notice when they are on, the question when they are off until a yes. Printed
 * last by `gbrain init` and `gbrain setup`, word for word, and carried as
 * `usage_counts` in their --json documents. The choice is saved only after the
 * text went out, and nothing is sent for a day.
 */
import { isInteractive, promptLineStderr } from '../core/interaction.ts';
import { setTier, turnOnForNewInstall } from '../core/telemetry/client.ts';
import { newInstall, type NewInstall } from '../core/telemetry/new-install.ts';

const OPENING = 'gbrain is open source. Garry Tan is constantly gardening it, and this helps him make it better:\n';
const COUNTED = '  Sent, at most every 6 hours: whether setup, upgrades and checkups worked and how long\n'
  + '    setup took, which gbrain commands and tools ran and how often, error codes, which agent\n'
  + '    you connected, roughly how many pages you have, your gbrain version and how it is\n'
  + '    installed, and your kind of system.\n'
  + '  Never sent: your pages, searches, file or folder names, or the text of errors.\n';

export const USAGE_NOTICE = OPENING
  + "gbrain counts how it's used, without your name or any ID.\n"
  + COUNTED
  + 'Nothing has been sent yet. The first counts go out tomorrow at the earliest.\n'
  + 'Turn it off: gbrain telemetry off      See what is sent: gbrain telemetry show';

export const USAGE_QUESTION = OPENING
  + "May gbrain count how it's used, without your name or any ID?\n"
  + COUNTED
  + 'Nothing is sent unless you say yes. You can change it later with gbrain telemetry off.\n'
  + 'Send these counts? [y/N]';

const AGENT_LINE = {
  on: 'Agent: show the person the notice above, word for word, before you go on.',
  ask: 'Agent: usage counts are off. Ask the person the question above. Only if they say yes,\nrun: gbrain telemetry anonymous',
};

export interface UsageCounts { state: 'on' | 'off_until_yes'; text: string; agent: string }

let emptyDatabase: boolean | undefined;
let decided: NewInstall | undefined;

/** Init's two engines report here, before they create a table. One database that was not empty settles it for the run. */
export function noteDatabaseWasEmpty(empty: boolean): void {
  emptyDatabase = empty && emptyDatabase !== false;
  decided = undefined;
}

export const usageCountsState = (): NewInstall => (decided ??= newInstall({ emptyDatabase: emptyDatabase === true }));

export function usageCounts(state = usageCountsState()): UsageCounts | null {
  if (!state || state === 'no_counts') return null;
  return { state: state === 'on' ? 'on' : 'off_until_yes', text: state === 'on' ? USAGE_NOTICE : USAGE_QUESTION, agent: AGENT_LINE[state] };
}

/** Prints the text; asks a person at the terminal. No answer leaves counts off. */
export async function showUsageCounts(u: UsageCounts, write: (text: string) => void = t => { process.stdout.write(t); }): Promise<void> {
  const person = isInteractive();
  if (u.state === 'off_until_yes' && person) {
    const answer = await promptLineStderr(`\n${u.text} `);
    if (answer === null) return;
    const yes = /^y(es)?$/i.test(answer.trim());
    setTier(yes ? 'anonymous' : 'off');
    write(yes ? 'Usage counts are on. Turn them off: gbrain telemetry off\n' : 'Usage counts are off.\n');
    return;
  }
  write(`\n${u.text}\n${person ? '' : `\n${u.agent}\n`}`);
}

/** Set for the init that setup runs: setup shows the text, so setup saves the default. */
export const SHOWN_BY_SETUP = 'GBRAIN_USAGE_COUNTS_SHOWN_BY_SETUP';

/** After the notice went out: saves the default of a new install outside Europe. */
export function saveUsageCounts(u: UsageCounts | null): void {
  if (u?.state === 'on') turnOnForNewInstall();
}
