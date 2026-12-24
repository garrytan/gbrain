/**
 * What GBrain shows of the text people saved. By default that's the text as it was saved, like any database. With
 * `secrets.on_write` set to `redact` or `block` (or to a value or in a config file GBrain can't read), credentials are
 * hidden in what's shown too, by the same rules as before. One setting covers saving and showing. Errors, warnings and
 * logs can hold keys GBrain uses itself and don't go through here.
 */
import { redactsWhileSaving } from './persistence/on-write-mode.ts';
import { redactFindings, type ScanOpts } from './secret-scan.ts';

/** Whether credentials in people's own text are hidden when it's shown. */
export function hidesSavedCredentials(): boolean {
  return redactsWhileSaving();
}

export function shownText(text: string, opts: ScanOpts = { highEntropy: true }): string {
  return hidesSavedCredentials() ? redactFindings(text, opts).text : text;
}
