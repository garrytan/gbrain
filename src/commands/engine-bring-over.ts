/**
 * The copy that `gbrain engine move` makes: everybody goes on saving while all of the brain is copied and compared, and what was saved meanwhile is brought
 * over in rounds that get shorter. Only the last round has to see a closed brain. Each round sees one moment of it, and compares all that it sent.
 * `gbrain engine copy` makes its copy the same way. Nobody closes the brain for it, so its last round is as of the moment it began.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { columnOf } from '../cli/rust-next/query.ts';
import { countBeside, differencesOf, hashesOf, joinedAt, placeInOrder, toSend, withFiles, type Hashes } from '../core/brain-copy/changes.ts';
import { lookAtCheckouts, ownFolders, placeForNow, type OwnCheckouts, type Rule } from '../core/brain-copy/own-checkouts.ts';
import { atOneMoment, countAgain, nothingSent, pagesNamed, readAccess, readBrain, survey, type Only, type Sent, type Survey } from '../core/brain-copy/read-postgres.ts';
import type { BrainEngine } from '../core/engine.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { compareAll, converse, isSame, readCompared, type Compared, type Copied, type Differences } from './engine-copy.ts';

/** New pages get the numbers after the copied ones, and facts come after these. */
const ROOM_FOR_PAGES = 1_000_000;
const NUMBERS_AT_ONCE = 10_000;
const MOST_OPEN_ROUNDS = 5;
/** With this little to do, another round would hardly make the last one shorter. */
const SHORT_MS = 60_000;
const FEW = 5000;
const TRIES = 3;
const NAME = 'as-of';
/** The result of the long comparison, until `as-of` has it. */
const COMPARED = 'as-of.compared';

/** What the copy has. It's kept beside the copy until the brain has moved, so that a move that was stopped goes on. */
interface Kept {
  brain: unknown;
  facts_after: number;
  /** The brain's time before the files were first looked at. What gbrain saved since then needn't be committed by hand. */
  began?: string;
  whole: boolean;
  /** Pages and facts that may be there half: a round with them was begun. */
  sending: number[];
  /** Its repositories still have what they had before a later round, also what is private by now. */
  loose: boolean;
  /** What was found when all of it was compared, and since. */
  found: Compared | null;
  /** The rows in `found` are as many as the copy has: no round was stopped before it said how many it brought. */
  counted: boolean;
  sent: Sent | null;
  /** The comparison of the copy as it is now, whose result may be in the file. */
  comparing?: string;
  again: number;
  /** It stays a copy: nobody's own repository is in it. */
  stays?: boolean;
}

function writeKept(dir: string, kept: Kept, have: Hashes): void {
  const part = join(dir, `${NAME}.part`), bytes = (a: Float64Array | BigUint64Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  writeFileSync(part, Buffer.concat([Buffer.from(`${JSON.stringify(kept)}\n`), bytes(have.ids), bytes(have.hashes)]), { mode: 0o600, flush: true });
  renameSync(part, join(dir, NAME));
}
function readKept(dir: string): { kept: Kept; have: Hashes } | null {
  if (!existsSync(join(dir, NAME))) return null;
  const all = readFileSync(join(dir, NAME)), at = all.indexOf(10) + 1, half = at + (all.length - at) / 2;
  const numbers = (from: number, to: number) => new Uint8Array(all.subarray(from, to)).buffer;
  return { kept: JSON.parse(all.toString('utf8', 0, at)) as Kept, have: { ids: new Float64Array(numbers(at, half)), hashes: new BigUint64Array(numbers(half, all.length)) } };
}

const NEW_FOLDER = 'Run the command again with a new folder. This one was left as it was.';
const brainOf = (seen: Survey) => [seen.from.brain, seen.from.database];

export class BringOver {
  private kept: Kept | null = null;
  private have: Hashes | null = null;
  /** The owner was told what this copy leaves out. What comes in of such kinds from then on is no reason to stop. */
  private isTold = false;
  private began?: string;

  constructor(private engine: BrainEngine, private bin: string, private dir: string, private leaveOut: readonly string[], private different: Rule | undefined, private say: (line: string) => void, private limitedAsPrivate = false, private stays = false) {
    const before = readKept(dir);
    if (before) ({ kept: this.kept, have: this.have } = before);
    if (this.kept && Boolean(this.kept.stays) !== stays) {
      throw opError('config_error', stays ? `A move of this brain to ${dir} was begun before.` : `The folder ${dir} has a copy from gbrain engine copy, and a brain can't move into that.`, stays ? 'Go on with gbrain engine move, or name a new folder. This one was left as it was.' : NEW_FOLDER);
    }
  }

  /** Copies and compares while everybody goes on saving. Gives what differs, or nothing if only a short round is left. */
  async open(): Promise<Copied | null> {
    for (let n = 1; ; n++) {
      const began = Date.now(), { all, size } = await this.round(n === 1 ? 'open' : 'again');
      if (!isSame(all)) return all;
      if (n === MOST_OPEN_ROUNDS || size < FEW || Date.now() - began < SHORT_MS) return null;
      this.say('Bringing over what was saved meanwhile.');
    }
  }
  /** The last round, when nobody can save any more. */
  async end(): Promise<Copied> {
    return (await this.round('closed')).all;
  }
  /** A move to this folder began, and the next one goes on with what is there. */
  static isUnderway(dir: string): boolean { return existsSync(join(dir, NAME)); }
  static forget(dir: string): void {
    for (const name of [NAME, COMPARED]) rmSync(join(dir, name), { force: true });
  }

  private keep(): void { writeKept(this.dir, this.kept!, this.have!); }

  private takeCompared({ sent, found }: { sent: Sent; found: Compared }): Compared {
    Object.assign(this.kept!, { sent, found, counted: true, comparing: undefined });
    this.keep();
    // Whoever made a copy finds the result there, whatever happened to the command that shows it.
    if (this.stays) renameSync(join(this.dir, COMPARED), join(this.dir, 'compared')); else rmSync(join(this.dir, COMPARED), { force: true });
    return found;
  }

  /** All reads of one moment. */
  private look<T>(run: (tx: BrainEngine, seen: Survey, closed: string[]) => Promise<T>): Promise<T> {
    return this.engine.transaction(tx => withEngineScope(tx, async () => {
      await atOneMoment(tx);
      const seen = await survey(tx, columnOf, this.leaveOut, this.limitedAsPrivate, this.isTold || Boolean(this.kept));
      if (this.kept && JSON.stringify(this.kept.brain) !== JSON.stringify(brainOf(seen))) {
        throw opError('config_error', `The copy in ${this.dir} is of another brain.`, NEW_FOLDER);
      }
      if (!this.isTold) {
        if (seen.waiting) this.say(`${seen.waiting} proposals or held saves wait for your decision, and the Rust engine has no place for them. They stay in the ${this.stays ? 'Postgres brain.' : 'old brain. Once it has moved, a file has the text of each.'}`);
        this.isTold = true;
      }
      seen.factsAfter = this.kept?.facts_after ?? seen.highestPage + ROOM_FOR_PAGES;
      if (seen.highestPage > seen.factsAfter) throw opError('config_error', 'More pages were made since this copy was begun than there is room for in it.', 'Delete its folder and run the command again. Nothing was changed.');
      seen.from.facts_after = seen.factsAfter;
      return run(tx, seen, (await readAccess(tx, seen)).sources.filter(x => x.owner_only).map(x => String(x.id)));
    }), { readOnly: true });
  }

  private folders(): ReturnType<typeof ownFolders> { return this.stays ? Promise.resolve(new Map()) : ownFolders(this.engine); }

  private async files(since: 'closed' | 'open' | 'again'): Promise<OwnCheckouts | undefined> {
    const folders = await this.folders();
    for (let n = 1; folders.size; n++) {
      try { return await lookAtCheckouts(this.engine, folders, this.different, this.say, since, this.kept ? this.kept.began : this.began); } catch (e) {
        if (since === 'closed' || n === TRIES || !(e instanceof OperationError) || e.code !== 'source_changed') throw e;
      }
    }
  }

  private async round(since: 'closed' | 'open' | 'again'): Promise<{ all: Copied; size: number }> {
    if (this.kept?.comparing && existsSync(join(this.dir, COMPARED))) {
      const was = readCompared(join(this.dir, COMPARED));
      if (was.of === this.kept.comparing) this.takeCompared(was);
    }
    // Somebody may save while the files are looked at. The hashes from before that say whose place isn't sure.
    this.began ??= (await this.engine.executeRaw<{ now: string }>('SELECT now()::text AS now'))[0]!.now;
    const before = since !== 'closed' && (await this.folders()).size ? await this.look(hashesOf) : undefined;
    const own = await this.files(since);
    return this.look(async (tx, seen, closed) => {
      seen.own = own;
      const rows = await hashesOf(tx, seen, closed);
      if (own && before) await placeForNow(tx, own, differencesOf(before, rows).changed.filter(id => id <= seen.factsAfter));
      const now = own ? withFiles(rows, own) : rows;
      const begin = { goes_on: true, from: seen.from, columns: seen.columns, ...(own?.checkouts.length ? { checkouts: own.checkouts } : {}) };
      const isNew = !this.kept;
      if (!this.kept?.whole) await this.copy(tx, seen, begin, now);
      const kept = this.kept!;
      let size = now.ids.length;
      if (!isNew) {
        const { numbers, only } = await this.whatChanged(tx, seen, now);
        size = numbers.length;
        const lines = async function* (sent: Sent) {
          for (let at = 0; at < numbers.length; at += NUMBERS_AT_ONCE) yield `${JSON.stringify({ gone: { ids: numbers.slice(at, at + NUMBERS_AT_ONCE) } })}\n`;
          yield* readBrain(tx, seen, 0, sent, only);
        };
        kept.sending = numbers;
        kept.loose ||= numbers.length > 0;
        this.keep();
        const wasCounted = kept.counted;
        kept.counted = false;
        this.keep();
        const { rows: brought } = await converse(this.bin, 'change', this.dir, begin, () => lines(nothingSent())) as unknown as { rows: Record<'before' | 'after', Record<string, number>> };
        if (kept.found && wasCounted) {
          for (const [kind, n] of Object.entries(brought.after)) kept.found.here[kind] = kept.found.here[kind]! - (brought.before[kind] ?? 0) + n;
          kept.counted = true;
        }
        kept.again += only.pages.length + only.facts.length;
        this.have = now;
        this.keep();
        if (kept.loose && (since === 'closed' || !kept.found)) {
          await converse(this.bin, 'tidy-copy', this.dir, {}, () => null);
          kept.loose = false;
          this.keep();
        }
        if (kept.found) {
          const some = await converse(this.bin, 'compare-some', this.dir, begin, () => lines(nothingSent())) as unknown as Compared;
          kept.found = { ...kept.found, files: { ...kept.found.files, none: await this.withoutFile(tx, kept.found.files.none, some.files.none, only) },
            private_marks: joined(kept.found.private_marks, some.private_marks), differences: joined(kept.found.differences, some.differences), hidden_only_here: joined(kept.found.hidden_only_here, some.hidden_only_here) };
        }
        // Until these were compared too, a stop makes the next round send them again.
        kept.sending = [];
      }
      if (!kept.found) {
        this.say('Everything is in. Comparing both brains, row by row.');
        const sent = nothingSent();
        kept.comparing = randomUUID();
        this.keep();
        kept.found = this.takeCompared(await compareAll(this.bin, this.dir, begin, () => readBrain(tx, seen, 0, sent), sent, join(this.dir, COMPARED), kept.comparing));
      }
      if (since === 'closed' && !kept.counted) {
        kept.found.here = await converse(this.bin, 'count-copy', this.dir, {}, () => null) as unknown as Record<string, number>;
        kept.counted = true;
      }
      const all: Copied = { counted: since === 'closed' ? await countAgain(tx) : {}, seen, sent: kept.sent!, found: kept.found, again: kept.again };
      if (since === 'closed') {
        const beside = await countBeside(tx, closed);
        all.sent = { ...all.sent, hidden_entries: beside.entries, hidden_takes: beside.takes, hidden_links: beside.links };
      }
      // Whoever runs it again after a difference has all of it compared again.
      if (!isSame(all)) kept.found = null;
      this.keep();
      return { all, size };
    });
  }

  private async copy(tx: BrainEngine, seen: Survey, begin: unknown, now: Hashes): Promise<void> {
    await converse(this.bin, 'copy', this.dir, begin, first => {
      const after = first.whole ? Infinity : Number(first.after ?? 0);
      if (!this.kept && after > 0) throw opError('config_error', `There is a copy in ${this.dir} already, and nothing says as of when.`, NEW_FOLDER);
      if (after && !first.whole) this.say(`Going on after row ${after}.`);
      this.have = this.have ? joinedAt(this.have, now, after) : now;
      this.kept ??= { brain: brainOf(seen), facts_after: seen.factsAfter, began: this.began, whole: false, sending: [], loose: false, found: null, counted: false, sent: null, again: 0, ...(this.stays ? { stays: true } : {}) };
      this.keep();
      return first.whole ? null : readBrain(tx, seen, after, nothingSent());
    }, said => { if (said.saved_to) this.say(`Saved to row ${String(said.saved_to)}.`); });
    this.kept!.whole = true;
    this.keep();
  }

  /** The numbers of all that isn't there as it is now, and what of it there still is. */
  private async whatChanged(tx: BrainEngine, seen: Survey, now: Hashes): Promise<{ numbers: number[]; only: Only }> {
    const { changed, gone } = differencesOf(this.have!, now), before = this.kept!.sending;
    const only = await toSend(tx, seen, [...new Set([...changed, ...before.filter(id => placeInOrder(now.ids, id) !== null)])]);
    return { only, numbers: [...new Set([...gone, ...before, ...only.pages, ...only.facts.map(id => id + seen.factsAfter)])].sort((a, b) => a - b) };
  }

  /** Those of these pages that weren't sent again, and the new ones. */
  private async withoutFile(tx: BrainEngine, were: Array<{ name: string; why: string }>, are: Array<{ name: string; why: string }>, only: Only): Promise<Array<{ name: string; why: string }>> {
    const again = new Set(only.pages);
    const names = were.map(({ name }) => ({ source: name.slice(0, name.indexOf('/')), slug: name.slice(name.indexOf('/') + 1) }));
    const there = new Set((names.length ? await pagesNamed(tx, names) : []).filter(p => !again.has(p.id)).map(p => `${p.source}/${p.slug}`));
    return [...were.filter(p => there.has(p.name)), ...are];
  }
}

const joined = (a: Differences, b: Differences): Differences => ({ count: a.count + b.count, first: [...a.first, ...b.first] });
