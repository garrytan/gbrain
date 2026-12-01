import { AsyncLocalStorage } from 'node:async_hooks';
import { protocol, types, type PGlite, type Results, type Transaction } from '@electric-sql/pglite';
import type { ReservedConnection } from './engine.ts';
import { writesWal } from './pglite-engine/checkpoint-guard.ts';

type Field = { name: string; dataTypeID: number };
type BackendMessage = { name: string; dataTypeIDs?: number[]; fields?: (Field | string | null)[]; text?: string };
type Parser = (value: string, typeId: number) => unknown;
type ExclusiveDatabase = PGlite & {
  _checkReady(): Promise<void>;
  _runExclusiveQuery<T>(fn: () => Promise<T>): Promise<T>;
  _runExclusiveTransaction<T>(fn: () => Promise<T>): Promise<T>;
  isInTransaction(): boolean;
};
interface Column { name: string; dataTypeID: number; parse: Parser | undefined }
interface Statement { name: string; paramTypes: number[]; columns: Column[] }

const { serialize } = protocol as unknown as {
  serialize: {
    parse(input: { name: string; text: string }): Uint8Array;
    describe(input: { type: 'S'; name: string }): Uint8Array;
    bind(input: { statement: string; values: (string | null)[] }): Uint8Array;
    execute(input: Record<string, never>): Uint8Array;
    close(input: { type: 'S'; name: string }): Uint8Array;
    sync(): Uint8Array;
  };
};
const defaultParsers = types.parsers as unknown as Record<number, Parser>;

/**
 * Statements that can change a cached statement's result shape or drop session statements, and
 * statistics refreshes: PostgreSQL keeps a prepared statement's plan across ANALYZE, so a plan made
 * before a table had statistics (PGLite has no autovacuum) would otherwise outlive the refresh.
 */
const SHAPE_CHANGING = /^\s*(?:ALTER|CREATE|DROP|DO|DISCARD|DEALLOCATE|ANALYZE|VACUUM)\b/i;
const TRANSACTION_CONTROL = /^\s*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
/** Plan-cache errors that a fresh Parse resolves: changed result type, missing statement. */
const STALE_STATEMENT = new Set(['0A000', '26000']);

/** Raised when a withReservedConnection callback calls its engine instead of `conn`: that call would wait for the callback itself and never return. `disconnect()` from the callback gets the same error at once instead of a `pglite_closing` after the close deadline. */
export class PgliteReservedReentryError extends Error {
  readonly code = 'pglite_reserved_reentry';
  constructor(disconnect = false) {
    super(disconnect
      ? 'PGLite withReservedConnection: the callback called disconnect() while it holds the only connection; '
        + 'closing waits for the callback itself and would never finish. Return from the callback first, then disconnect.'
      : 'PGLite withReservedConnection: the callback called the engine while it holds the only connection; '
        + 'that call would wait for the callback itself and never return. Run the statement on the `conn` the callback receives.');
    this.name = 'PgliteReservedReentryError';
  }
}

/** Raised when a withReservedConnection `conn` runs a statement after its callback settled: the connection is no longer held, so the statement could land in another caller's transaction. */
export class PgliteReservationClosedError extends Error {
  readonly code = 'pglite_reservation_closed';
  constructor() {
    super('PGLite withReservedConnection: `conn` was used after its callback finished; the connection is no longer reserved. '
      + 'Run every statement on `conn` before the callback returns.');
    this.name = 'PgliteReservationClosedError';
  }
}

/** Raised when a withReservedConnection callback settles with a transaction still open on `conn`: the next caller would run inside it, so it is rolled back. */
export class PgliteReservationOpenTransactionError extends Error {
  readonly code = 'pglite_reservation_open_transaction';
  constructor() {
    super('PGLite withReservedConnection: the callback finished with a transaction still open on `conn`; it was rolled back. '
      + 'End every BEGIN with COMMIT or ROLLBACK before the callback returns.');
    this.name = 'PgliteReservationOpenTransactionError';
  }
}

/** Raised when a reservation could not roll back the transaction its callback left open: the connection still holds those writes, so this engine refuses every later statement until it reconnects. */
export class PgliteReservationCleanupError extends Error {
  readonly code = 'pglite_reservation_cleanup_failed';
  constructor(readonly rollbackError: unknown, readonly callbackError?: unknown) {
    super('PGLite withReservedConnection: the ROLLBACK of the transaction the callback left open failed, so its writes are still open on the connection. '
      + `This engine refuses every statement until it reconnects (disconnect, then connect). ROLLBACK error: ${String(rollbackError)}`, { cause: rollbackError });
    this.name = 'PgliteReservationCleanupError';
  }
}

/** Raised when a callback that holds a reservation on a later-created PGLite engine reserves an earlier one: two callers reserving two engines in opposite orders would wait for each other forever. */
export class PgliteReservationOrderError extends Error {
  readonly code = 'pglite_reservation_order';
  constructor() {
    super('PGLite: this reservation or transaction was started inside a reservation on a PGLite engine created after this one. '
      + 'They nest only from an earlier-created engine to a later one, so two callers can never wait for each other; reserve this engine first.');
    this.name = 'PgliteReservationOrderError';
  }
}

/**
 * Raised when a withReservedConnection callback that runs inside its caller's own transaction (an engine-level BEGIN, or engine.transaction())
 * sends transaction control on `conn` (a COMMIT or ROLLBACK there would end the caller's transaction, saving writes the caller later rolls back
 * or undoing writes the caller later commits), or changes its mode: SET TRANSACTION, SET SESSION CHARACTERISTICS, or `transaction_read_only` /
 * `default_transaction_read_only` through SET, RESET or set_config. A read-only transaction is a dry-run guard, and switching a read-write one to
 * read-only fails the caller's next write and loses the earlier ones.
 */
export class PgliteReservationCallerTransactionError extends Error {
  readonly code = 'pglite_reservation_caller_transaction';
  constructor() {
    super('PGLite withReservedConnection: the callback sent transaction control (BEGIN, START TRANSACTION, COMMIT, END, ROLLBACK, ABORT, SAVEPOINT, RELEASE or PREPARE TRANSACTION) '
      + 'or changed the transaction\'s mode (SET TRANSACTION, SET SESSION CHARACTERISTICS, or transaction_read_only / default_transaction_read_only through SET, RESET or set_config) on `conn` while its caller\'s own transaction '
      + '(an engine-level BEGIN, or engine.transaction()) is open; it would end or split that transaction, or switch it between read-only and read-write. Reads and writes on `conn` run inside the caller\'s transaction: '
      + 'leave transaction control and mode to the caller, or start the reservation outside the caller\'s transaction.');
    this.name = 'PgliteReservationCallerTransactionError';
  }
}

/**
 * The PGlite 0.4 private members a reservation depends on. `_runExclusiveTransaction` is the mutex every
 * query, exec, sql and transaction call waits on; a PGlite upgrade that renames any of them must fail at
 * connect, not silently drop the reservation guarantees.
 */
export const PGLITE_PRIVATE_MEMBERS = ['_checkReady', '_runExclusiveQuery', '_runExclusiveTransaction'] as const;

/** Kept on the database itself, so the state dies with it: set when a reservation could not roll back its callback's writes. */
const BROKEN = Symbol('gbrain.pgliteReservationBroken');
/** Marks a database whose transaction mutex already rechecks the broken state. */
const GUARDED = Symbol('gbrain.pgliteBrokenRecheck');
type GuardedDatabase = ExclusiveDatabase & { [BROKEN]?: PgliteReservationCleanupError; [GUARDED]?: true };

/**
 * Makes every caller that waits for the database's transaction mutex recheck the broken state once it
 * holds the mutex: a statement queued behind a reservation before its cleanup ROLLBACK failed would
 * otherwise run inside the writes left open (a queued COMMIT saves them; a queued write is acknowledged,
 * then lost on close). PGlite's query, exec, sql and transaction all take this mutex on the instance.
 * The wrapper holds only the database, never a cache, so it cannot keep a finished cache reachable.
 */
function recheckBrokenUnderMutex(db: GuardedDatabase): void {
  for (const member of PGLITE_PRIVATE_MEMBERS) {
    if (typeof db[member] !== 'function') {
      throw new Error(`PGLite: this PGlite build has no ${member}(), which withReservedConnection depends on. `
        + 'The installed @electric-sql/pglite version is not the one gbrain supports; reinstall gbrain\'s pinned version.');
    }
  }
  if (db[GUARDED]) return;
  db[GUARDED] = true;
  const runExclusive = db._runExclusiveTransaction;
  db._runExclusiveTransaction = function <T>(this: ExclusiveDatabase, fn: () => Promise<T>): Promise<T> {
    return runExclusive.call(this, () => {
      const broken = db[BROKEN];
      return broken ? Promise.reject(broken) : fn();
    }) as Promise<T>;
  };
}

/** The index after whitespace, empty statements (`;`), `--` comments and nested `/* *\/` comments, as PostgreSQL's lexer skips them. */
function skipTrivia(sql: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < sql.length && /[ \t\n\r\f\v;]/.test(sql[i])) i++;
    if (sql.startsWith('--', i)) {
      // PostgreSQL ends a line comment at either newline character.
      const end = sql.slice(i).search(/[\n\r]/);
      i = end < 0 ? sql.length : i + end + 1;
    } else if (sql.startsWith('/*', i)) {
      let depth = 0;
      while (i < sql.length) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; } else if (sql.startsWith('*/', i)) { depth--; i += 2; if (depth === 0) break; } else i++;
      }
    } else return i;
  }
}

/**
 * The whole word (a PostgreSQL identifier or keyword) at `from` after any trivia, upper-cased, and the index after it.
 * PostgreSQL's lexer continues a name with any non-ASCII character, so `transaction` followed by an accent is a name,
 * and it matches keywords after folding ASCII letters only, so `tranſaction` (a long s) is not TRANSACTION.
 */
function keywordAt(sql: string, from: number): [string, number] {
  const start = skipTrivia(sql, from);
  const word = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/u.exec(sql.slice(start))?.[0] ?? '';
  return [word.replace(/[a-z]+/g, (letters) => letters.toUpperCase()), start + word.length];
}

const TRANSACTION_CONTROL_KEYWORDS = new Set(['BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE']);
const TRANSACTION_END_KEYWORDS = new Set(['COMMIT', 'END', 'ROLLBACK', 'ABORT']);

/**
 * PREPARE TRANSACTION, given the index after a leading PREPARE. TRANSACTION is an unreserved keyword, so
 * `PREPARE transaction AS ...` and `PREPARE transaction (int) AS ...` prepare a statement named transaction;
 * anything else after TRANSACTION (a string literal, nothing, something unrecognised) is read as PREPARE TRANSACTION.
 */
function isPrepareTransaction(sql: string, afterPrepare: number): boolean {
  const [second, afterSecond] = keywordAt(sql, afterPrepare);
  if (second !== 'TRANSACTION') return false;
  const [third, afterThird] = keywordAt(sql, afterSecond);
  return third !== 'AS' && !(third === '' && sql[afterThird] === '(');
}

/** Transaction control, after any leading trivia (START only ever starts START TRANSACTION). */
function isTransactionControl(sql: string): boolean {
  const [first, next] = keywordAt(sql, 0);
  return TRANSACTION_CONTROL_KEYWORDS.has(first) || (first === 'PREPARE' && isPrepareTransaction(sql, next));
}

/**
 * The ASCII-folded name of a SET / RESET parameter at `from` (a plain or double-quoted identifier; `""` is a quote inside one), and the index after it.
 * A Unicode-escaped identifier (`U&"..."`, any case) can spell any name, so it reads as '' (a name that cannot be read).
 */
function settingNameAt(sql: string, from: number): [string, number] {
  const start = skipTrivia(sql, from);
  if (/^[Uu]&"/.test(sql.slice(start, start + 3))) return ['', start];
  if (sql[start] !== '"') return keywordAt(sql, start);
  let name = '';
  let i = start + 1;
  for (; i < sql.length; i++) {
    if (sql[i] !== '"') name += sql[i];
    else if (sql[i + 1] === '"') { name += '"'; i++; } else break;
  }
  return [name.replace(/[a-z]+/g, letters => letters.toUpperCase()), i + 1];
}

const READ_ONLY_SETTINGS = new Set(['TRANSACTION_READ_ONLY', 'DEFAULT_TRANSACTION_READ_ONLY']);
/** The same names as set_config compares a constant one (case ignored). */
const READ_ONLY_SETTING_NAMES = new Set(['transaction_read_only', 'default_transaction_read_only']);
type SqlToken = { kind: 'word' | 'quoted' | 'string' | 'other'; text: string; end: number; plain?: boolean; unicode?: boolean; escape?: boolean };

/** The value of an E'' string's body as PostgreSQL decodes it: \b \f \n \r \t, octal and \x hex bytes, \u and \U code points, `''`. */
function escapedString(raw: string): string {
  const named: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  return raw.replace(/''|\\(?:([0-7]{1,3})|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([\s\S]))/g,
    (whole, octal?: string, hex?: string, u4?: string, u8?: string, other?: string) => {
      if (whole === "''") return "'";
      // Octal and \x give one byte (PostgreSQL keeps an octal escape's low byte, so \412 is a newline); a byte of 0x80
      // or more is part of a non-ASCII character, which is never part of an ASCII keyword or setting name.
      if (octal !== undefined || hex !== undefined) {
        const byte = (octal !== undefined ? parseInt(octal, 8) : parseInt(hex!, 16)) & 0xff;
        return byte < 0x80 ? String.fromCharCode(byte) : '\ufffd';
      }
      const code = u4 ?? u8 ? parseInt((u4 ?? u8)!, 16) : undefined;
      if (code !== undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : '';
      return named[other!] ?? other!;
    });
}
const WORD = /[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/uy;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*)?\$/uy;

/**
 * The tokens of `sql` with comments dropped: words, quoted names, string literals (`plain` when a standard '...'
 * literal with no prefix), and single other characters. Undefined when a comment, string or name is not closed.
 * Linear in the length of `sql`. `nonstandard` reads it as PostgreSQL does with standard_conforming_strings off: a plain
 * '...' string's backslashes are escapes, as in an E'' string.
 */
function sqlTokens(sql: string, nonstandard = false): SqlToken[] | undefined {
  const tokens: SqlToken[] = [];
  let i = 0;
  const quoted = (quote: string, from: number, backslash: boolean): number => {
    let at = from;
    for (;;) {
      if (at >= sql.length) return -1;
      if (backslash && sql[at] === '\\') { at += 2; continue; }
      if (sql[at] === quote) { if (sql[at + 1] === quote) { at += 2; continue; } return at + 1; }
      at++;
    }
  };
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (sql.startsWith('--', i)) { const end = sql.slice(i).search(/[\n\r]/); i = end < 0 ? sql.length : i + end + 1; continue; }
    if (sql.startsWith('/*', i)) {
      let depth = 0;
      do {
        if (sql.startsWith('/*', i)) { depth++; i += 2; } else if (sql.startsWith('*/', i)) { depth--; i += 2; } else if (i >= sql.length) return undefined; else i++;
      } while (depth > 0);
      continue;
    }
    if (c === "'") {
      const prefix = tokens.at(-1);
      const adjacent = prefix?.kind === 'word' && prefix.end === i;
      // An E'' string's continuation (a string right after it) is an escape string too, as PostgreSQL reads it.
      const escape = (adjacent ? /^[Ee]$/.test(prefix!.text) : prefix?.kind === 'string' && prefix.escape === true) || nonstandard;
      const end = quoted("'", i + 1, escape);
      if (end < 0) return undefined;
      // The string's value, so a DO body is read as the SQL PostgreSQL runs: a doubled quote is one quote, and an E''
      // string's backslash escapes are decoded (escapedString). A U&'' string keeps its escapes (`unicode`).
      const raw = sql.slice(i + 1, end - 1);
      const text = escape ? escapedString(raw) : raw.replaceAll("''", "'");
      const unicode = !adjacent && sql[i - 1] === '&';
      // PostgreSQL joins string constants separated only by whitespace that holds a newline; join any two in a row.
      if (prefix?.kind === 'string' && !adjacent) { prefix.text += text; prefix.end = end; prefix.unicode ||= unicode; }
      else {
        // The E of an E'' string is part of the string, so current_setting(E'...') reads a constant.
        if (adjacent && /^[Ee]$/.test(prefix!.text)) tokens.pop();
        tokens.push({ kind: 'string', text, end, plain: !adjacent && !unicode, unicode, escape });
      }
      i = end;
      continue;
    }
    if (c === '"') {
      const end = quoted('"', i + 1, false);
      if (end < 0) return undefined;
      tokens.push({ kind: 'quoted', text: sql.slice(i + 1, end - 1).replaceAll('""', '"'), end });
      i = end;
      continue;
    }
    if (c === '$') {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(sql)?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) return undefined;
        tokens.push({ kind: 'string', text: sql.slice(i + tag.length, end), end: end + tag.length, plain: true });
        i = end + tag.length;
        continue;
      }
    }
    WORD.lastIndex = i;
    const word = WORD.exec(sql)?.[0];
    if (word) { tokens.push({ kind: 'word', text: word, end: i + word.length }); i += word.length; continue; }
    tokens.push({ kind: 'other', text: c, end: i + 1 });
    i++;
  }
  return tokens;
}

/** A body word that changes the transaction's mode after the word before it (plain words only, not quoted names). */
const modeKeyword = (word: string, before: string) => (word === 'transaction' && ['set', 'local', 'session'].includes(before))
  || (word === 'characteristics' && before === 'session') || (word === 'all' && before === 'reset');

/** A word or quoted name as PostgreSQL compares it here (words folded to lower case); '' for any other token. */
const nameOf = (token: SqlToken | undefined) => token?.kind === 'word' ? token.text.toLowerCase() : token?.kind === 'quoted' ? token.text : '';

/**
 * Whether `sql` names `transaction_read_only` (or `default_transaction_read_only`) outside comments, other than as the
 * constant argument of a current_setting read or the constant value (second argument) of a set_config call whose
 * setting name is a constant (each call unqualified or `pg_catalog.`, the function name plain or quoted). In a DO block
 * the body is read the same way (its comments dropped), as is each string inside it, which the body can run as SQL;
 * there a mode change that names neither setting counts too: SET [LOCAL | SESSION] TRANSACTION, SESSION CHARACTERISTICS
 * and RESET ALL (`modeKeyword`). An unclosed comment, string or name is read as naming it.
 */
function namesReadOnlySetting(sql: string, nonstandard: boolean, inBody = false, depth = 0): boolean {
  const tokens = depth > 4 ? undefined : sqlTokens(sql, nonstandard);
  // A string left open when backslashes are escapes is a syntax error in such a session, so that reading runs nothing.
  if (!tokens) return depth > 4 || !nonstandard ? /transaction_read_only/i.test(sql) : false;
  const body = inBody || nameOf(tokens.find(token => token.text !== ';')) === 'do';
  // A plain, dollar-quoted or E'' string (whose escapes are decoded); a U&'' string keeps its escapes, so it is no constant.
  const constant = (at: number) => tokens[at]?.kind === 'string' && (tokens[at]!.plain === true || (tokens[at]!.escape === true && !tokens[at]!.unicode));
  // A dotted name after it (SET LOCAL transaction.note) is a custom setting, and `transaction =` or `transaction[` is a
  // column an UPDATE assigns (UPDATE t SET transaction = 'x'), never SET TRANSACTION.
  if (inBody && tokens.some((token, at) => token.kind === 'word' && !['.', '=', '['].includes(tokens[at + 1]?.text ?? '')
    && modeKeyword(token.text.toLowerCase(), nameOf(tokens[at - 1])))) return true;
  // A U&'' string or U&"..." name in a DO body can spell either setting in escapes, so any one there counts.
  if (body && tokens.some((token, at) => token.unicode === true || (token.kind === 'quoted' && tokens[at - 1]?.text === '&'))) return true;
  const skipped = new Set<number>();
  tokens.forEach((token, at) => {
    const name = nameOf(token);
    if ((name !== 'current_setting' && name !== 'set_config') || tokens[at + 1]?.text !== '(') return;
    // current_setting only reads, so a constant name inside extra parentheses, current_setting(('...')), is a read too.
    let arg = at + 2;
    while (name === 'current_setting' && tokens[arg]?.text === '(') arg++;
    if (!constant(arg)) return;
    if (tokens[at - 1]?.text === '.' && (nameOf(tokens[at - 2]) !== 'pg_catalog' || tokens[at - 3]?.text === '.')) return;
    if (name === 'current_setting') skipped.add(arg);
    else {
      // A constant setting name is either setting only when it matches exactly (GUC names ignore case), not `transaction_read_only.note`.
      if (!READ_ONLY_SETTING_NAMES.has(tokens[at + 2]!.text.toLowerCase())) skipped.add(at + 2);
      if (tokens[at + 3]?.text === ',' && constant(at + 4)) skipped.add(at + 4);
    }
  });
  // A name followed by a dot (transaction_read_only.note) is a qualifier or a custom setting, and a name after AS or right
  // after a closing parenthesis (current_setting('...') transaction_read_only) is an alias or type name, not either setting.
  const alias = (at: number) => tokens[at - 1]?.text === ')' || (tokens[at - 1]?.kind === 'word' && tokens[at - 1]!.text.toLowerCase() === 'as');
  return tokens.some((token, at) => token.kind !== 'other' && !skipped.has(at) && (token.kind === 'string' || (tokens[at + 1]?.text !== '.' && !alias(at)))
    && (body && token.kind === 'string' && !token.unicode ? namesReadOnlySetting(token.text, nonstandard, true, depth + 1)
      // A quoted name is one identifier, so it names either setting only when it is one ("transaction_read_only.note" is not).
      : token.kind === 'quoted' ? READ_ONLY_SETTING_NAMES.has(token.text.toLowerCase()) : /transaction_read_only/i.test(token.text)));
}

/**
 * Whether `sql` may call set_config outside its comments: a word, quoted name or string holding `set_config`, or a
 * Unicode-escaped name (`U&"..."`), which may spell it. An unclosed comment, string or name is read as a call.
 */
function callsSetConfig(sql: string, nonstandard: boolean): boolean {
  const tokens = sqlTokens(sql, nonstandard);
  if (!tokens) return !nonstandard && /set_config|u&/i.test(sql);
  return tokens.some((token, at) => /set_config/i.test(token.text)
    || (token.text === '&' && tokens[at - 1]?.kind === 'word' && /^u$/i.test(tokens[at - 1]!.text) && tokens[at - 1]!.end === token.end - 1));
}

/**
 * A statement that could switch the open transaction between read-only and read-write, after any leading trivia:
 * SET [LOCAL | SESSION] TRANSACTION, SET [LOCAL | SESSION] SESSION CHARACTERISTICS, SET or RESET of `transaction_read_only` or `default_transaction_read_only`
 * (plain or quoted, any case), a statement naming either setting that calls set_config, and a DO block naming either
 * (it can SET one inside its body), and RESET ALL. A SET whose name cannot be read, such as a Unicode-escaped `U&"..."` name, is refused too. Other settings
 * (statement_timeout, row_security, custom `gbrain.*` settings) are not mode changes, and a name in a comment, or in a
 * `current_setting('...')` read beside a set_config of one, does not count as naming the setting (namesReadOnlySetting).
 */
function changesTransactionMode(sql: string): boolean {
  const [first, afterFirst] = keywordAt(sql, 0);
  if (first === 'SET' || first === 'RESET') {
    // A dotted name (transaction.note, "all".note, transaction_read_only.note) is a custom setting, and a quoted name
    // ("session".note) is never the keyword it spells.
    const dotted = (at: number) => sql[skipTrivia(sql, at)] === '.';
    const keyword = (at: number) => sql[skipTrivia(sql, at)] === '"' ? '' : settingNameAt(sql, at)[0];
    let [name, afterName] = settingNameAt(sql, afterFirst);
    if (dotted(afterName)) return false;
    if (first === 'SET') {
      // TRANSACTION ... or SESSION CHARACTERISTICS ..., unquoted and undotted, right after SET or after SET LOCAL | SESSION.
      const word = (at: number): [string, number] => { const [, after] = settingNameAt(sql, at); return [dotted(after) ? '' : keyword(at), after]; };
      const clause = (at: number) => { const [text, after] = word(at); return text === 'TRANSACTION' || (text === 'SESSION' && word(after)[0] === 'CHARACTERISTICS'); };
      if (clause(afterFirst)) return true;
      if (word(afterFirst)[0] === 'LOCAL' || word(afterFirst)[0] === 'SESSION') {
        if (clause(afterName)) return true;
        [name, afterName] = settingNameAt(sql, afterName);
        if (dotted(afterName)) return false;
      }
    }
    // RESET ALL resets default_transaction_read_only too.
    return name === '' || READ_ONLY_SETTINGS.has(name) || (first === 'RESET' && keyword(afterFirst) === 'ALL');
  }
  // Any ASCII-folded spelling of either name contains this; PostgreSQL folds only ASCII letters. A comment, or a
  // current_setting read of a constant name, never changes the mode, so set_config of another setting beside it still runs.
  // Read both ways a session can read strings: standard_conforming_strings on, and off (a plain '...' string's
  // backslashes are escapes there, so '\012' can end a comment that hides a SET, and \' does not end the string).
  const names = (nonstandard: boolean) => namesReadOnlySetting(sql, nonstandard) && (first === 'DO' || callsSetConfig(sql, nonstandard));
  return names(false) || names(true);
}

/**
 * A statement whose stale-plan failure (0A000, 26000) must be reported, never retried, after any leading trivia: one that
 * ends a transaction (the failure has already ended it, so a second run on the idle connection would report a rolled-back
 * batch as saved), and CALL or DO, which can COMMIT part of their work before failing (a second run would commit it twice).
 */
function neverRetried(sql: string): boolean {
  const [first, next] = keywordAt(sql, 0);
  return TRANSACTION_END_KEYWORDS.has(first) || first === 'CALL' || first === 'DO'
    || (first === 'PREPARE' && isPrepareTransaction(sql, next));
}

type Execute = <R>(sql: string, params?: unknown[]) => Promise<R[]>;

/** A checkpoint-guard statement run now, under the connection; undefined when it was skipped (see `statementThen`). */
export type ProbeQuery = (sql: string) => Promise<Results | undefined>;

/** A reserved `conn` runner for a callback inside its caller's own transaction: reads and writes run in it, transaction control and changes to its read-only mode are refused. */
export function inCallerTransaction(execute: Execute): Execute {
  return (sql, params) => isTransactionControl(sql) || changesTransactionMode(sql) ? Promise.reject(new PgliteReservationCallerTransactionError()) : execute(sql, params);
}

/**
 * Runs `fn` with a `conn` that lives only while `fn` runs: a statement sent
 * after `fn` settles is refused with PgliteReservationClosedError, and one
 * sent before is awaited here, so none runs after the caller moves on.
 */
export async function untilSettled<T>(lifetime: { held: boolean }, execute: Execute, fn: (conn: ReservedConnection) => Promise<T>): Promise<T> {
  const inflight = new Set<Promise<unknown>>();
  const executeRaw = async <R,>(sql: string, params?: unknown[]) => {
    if (!lifetime.held) throw new PgliteReservationClosedError();
    const statement = execute<R>(sql, params);
    inflight.add(statement);
    try { return await statement; } finally { inflight.delete(statement); }
  };
  try { return await fn({ executeRaw }); }
  finally {
    lifetime.held = false;
    while (inflight.size > 0) await Promise.allSettled([...inflight]);
  }
}

/** `cache` is cleared when the reservation ends, so a timer the callback left behind cannot keep the database reachable. */
type Reservation = { cache: PgliteStatementCache | null; held: boolean };
/** Every reservation whose callback encloses this async context, outermost first; `held` ends with each callback. */
const reservations = new AsyncLocalStorage<readonly Reservation[]>();
/**
 * A reservation inside engine.transaction(): the transaction already holds the connection, so this only runs `fn`
 * (as untilSettled does) and marks it as a held reservation of `cache`, so a call into the root engine from `fn`
 * (disconnect() included) is refused at once with PgliteReservedReentryError instead of waiting for `fn` to end.
 */
export async function reserveInTransaction<T>(cache: PgliteStatementCache | null, execute: Execute, fn: (conn: ReservedConnection) => Promise<T>): Promise<T> {
  const reservation: Reservation = { cache, held: true };
  const enclosing = (reservations.getStore() ?? []).filter(ancestor => ancestor.held);
  try { return await reservations.run([...enclosing, reservation], () => untilSettled(reservation, execute, fn)); }
  finally { reservation.held = false; reservation.cache = null; }
}

/** The handle methods that wait for PGlite's transaction mutex, which a reservation holds. */
const MUTEX_ENTRY = new Set<string | symbol>(['query', 'exec', 'transaction', 'runExclusive']);

/** PGlite's parseResults for one statement, with parsers resolved once per prepared statement. */
function results(columns: Column[], messages: BackendMessage[]): Results {
  const rows: Record<string, unknown>[] = [];
  let affectedRows = 0;
  let completed = false;
  for (const message of messages) {
    if (message.name === 'dataRow') rows.push(Object.fromEntries(message.fields!.map((value, index) => {
      const column = columns[index];
      return [column.name, value === null || !column.parse ? value : column.parse(value as string, column.dataTypeID)];
    })));
    else if (message.name === 'commandComplete') {
      const [command, first, second] = message.text!.split(' ');
      affectedRows += command === 'INSERT' ? parseInt(second, 10)
        : ['UPDATE', 'DELETE', 'COPY', 'MERGE'].includes(command) ? parseInt(first, 10) : 0;
      completed = true;
    }
  }
  const fields = columns.map(({ name, dataTypeID }) => ({ name, dataTypeID }));
  return (completed ? { rows, fields, affectedRows } : { affectedRows: 0, rows: [], fields: [] }) as Results;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

/**
 * Named server-side statements for PGLite, the plan cache postgres.js already
 * gives the Postgres engine. PGlite's query() parses, plans, and describes
 * every call as an unnamed statement over five protocol round trips; a
 * statement seen twice is prepared once and later runs as one Bind/Execute/Sync
 * batch. PostgreSQL still replans on invalidation and rejects a changed result
 * shape, which drops the entry. Shape-changing SQL, ANALYZE and VACUUM clear the cache.
 */
export class PgliteStatementCache {
  private static created = 0;
  /** Creation order: the lock order reservations nest in. */
  private readonly order = ++PgliteStatementCache.created;
  /** Set when a reservation could not roll back its callback's transaction; every later statement is refused, including ones already queued for the mutex. */
  private get broken(): PgliteReservationCleanupError | undefined { return (this.db as GuardedDatabase)[BROKEN]; }
  private set broken(error: PgliteReservationCleanupError) { (this.db as GuardedDatabase)[BROKEN] = error; }
  private statements = new Map<string, Statement>();
  private seen = new Set<string>();
  private retired: string[] = [];
  private next = 0;
  /** Guarded statements a wrapper or override owns (statementThen), waiting for it to pass them on to the root handle. */
  private readonly passedOn: Array<{ sql: string; params: unknown[]; inTransaction: boolean; after: (run: ProbeQuery) => Promise<void>; taken: boolean }> = [];

  constructor(private readonly db: PGlite, private readonly capacity = 256) {
    recheckBrokenUnderMutex(db as GuardedDatabase);
  }

  /** Route a PGlite handle's query/exec through the cache; transaction handles skip the outer mutex. */
  attach<T extends PGlite | Transaction>(handle: T, inTransaction: boolean): T {
    const query = handle.query.bind(handle);
    const exec = handle.exec.bind(handle);
    return new Proxy(handle, {
      get: (target, key) => {
        const value = this.handleMember(target, key, inTransaction, query, exec);
        if (inTransaction || !MUTEX_ENTRY.has(key) || typeof value !== 'function') return value;
        // Checked when called, not when read: a method saved before a reservation must not queue behind it.
        return (...args: unknown[]) => {
          const refusal = this.refusal();
          return refusal ? Promise.reject(refusal) : (value as (...a: unknown[]) => unknown)(...args);
        };
      },
    }) as T;
  }

  /** The proxied handle's member: query/exec through the cache, everything else from the handle. */
  private handleMember(target: PGlite | Transaction, key: string | symbol, inTransaction: boolean,
    query: (sql: string, params?: never[], options?: never) => Promise<Results>, exec: (sql: string, options?: never) => Promise<Results[]>): unknown {
    // An instance override (test seams, wrappers) owns the call; the
    // cache still serves whatever it delegates to through this proxy.
    if (!inTransaction && (key === 'query' || key === 'exec') && Object.hasOwn(target, key)) {
      return (Reflect.get(target, key, target) as (...args: unknown[]) => unknown).bind(target);
    }
    if (key === 'query') return (sql: string, params?: unknown[], options?: unknown) => {
      if (options !== undefined || (inTransaction && (target as Transaction).closed)) return this.observe(sql, () => query(sql, params as never[], options as never));
      // The same call passed on: its text and the parameter copy statementThen sent, which no other caller holds.
      const passed = inTransaction ? undefined : this.passedOn.find(entry => !entry.taken && entry.sql === sql && entry.params === params);
      if (!passed) return this.query(sql, params ?? [], inTransaction, () => query(sql, params as never[]));
      passed.taken = true;
      return this.runThen(sql, params ?? [], passed.inTransaction, passed.after);
    };
    if (key === 'exec') return (sql: string, options?: unknown) => {
      if (!TRANSACTION_CONTROL.test(sql)) this.clear();
      return exec(sql, options as never);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }

  /**
   * One statement for the checkpoint guard (a WAL probe or CHECKPOINT) before a transaction or reservation, run only
   * once this caller holds the connection. With no transaction open it runs on its own; with the caller's own BEGIN
   * open it resolves undefined (the guard then skips), since a probe there would fail a later SET TRANSACTION
   * ISOLATION LEVEL with 25001. Deciding here, under the connection, matters: a caller's own BEGIN can be open or just
   * ended by the time the guard's turn comes. Refused like any call into the engine.
   */
  readonly idleQuery = (sql: string): Promise<{ rows: Array<Record<string, unknown>> } | undefined> => {
    const refusal = this.refusal();
    if (refusal) return Promise.reject(refusal);
    const db = this.db as ExclusiveDatabase;
    return db._checkReady().then(() => db._runExclusiveTransaction(() => this.probeNow(sql, false)));
  };

  /**
   * A root-handle statement, then the checkpoint guard's `after` in the same turn on the connection, so nothing queued
   * behind the statement (a COMMIT, the next BEGIN) runs between them. `after` gets a query that runs now: on its own
   * with no transaction open; inside an open transaction only when `inTransaction` (the statement wrote WAL there), under
   * a savepoint; else it resolves undefined, so the first statement of a transaction COMMIT AND CHAIN opened can still
   * set its isolation level. `after` runs only when the statement succeeded and must not throw. Same cached path, stale-plan
   * retry and refusals as the root handle's query. When the caller passes another handle than the root one (`handle`: a
   * wrapper or recorder in front of `engine.db`), or the root handle carries an instance override of `query` (a test
   * seam), that `query` owns the statement, as it would on the root handle; when it passes the same text and the
   * parameter copy it was given on to the root handle's `query`, that call runs the statement and the probe in one turn as above
   * (`passedOn`). A wrapper that answers
   * without the root handle gets the probe in the next turn, inside an open transaction only when the statement wrote
   * and one was open when it was sent; a failure to take that turn does not fail the statement, which already ran.
   */
  readonly statementThen = (sql: string, params: unknown[], inTransaction: boolean, after: (run: ProbeQuery) => Promise<void>, handle?: PGlite): Promise<Results> => {
    const refusal = this.refusal();
    if (refusal) return Promise.reject(refusal);
    const db = this.db as ExclusiveDatabase;
    const owner = handle ?? (Object.hasOwn(db, 'query') ? db : undefined);
    if (owner) {
      const openWhenSent = db.isInTransaction();
      // A copy of the parameters only this call holds, so a direct caller that reuses the caller's array never takes the probe.
      const sent = [...params];
      const entry = { sql, params: sent, inTransaction, after, taken: false };
      this.passedOn.push(entry);
      const done = () => { this.passedOn.splice(this.passedOn.indexOf(entry), 1); };
      let sending: Promise<Results>;
      try { sending = owner.query(sql, sent) as Promise<Results>; } catch (error) { done(); return Promise.reject(error); }
      return sending.then(result => {
        done();
        if (entry.taken) return result;
        return db._runExclusiveTransaction(() => after(text => this.probeNow(text, inTransaction && openWhenSent))).then(() => result, () => result);
      }, error => { done(); throw error; });
    }
    return this.runThen(sql, params, inTransaction, after);
  };

  /** The statement and `after` in one turn on the connection (statementThen). */
  private runThen(sql: string, params: unknown[], inTransaction: boolean, after: (run: ProbeQuery) => Promise<void>): Promise<Results> {
    const db = this.db as ExclusiveDatabase;
    return db._checkReady().then(() => db._runExclusiveTransaction(async () => {
      const result = await db._runExclusiveQuery(async () => {
        try { return await this.reservedStatement(sql, params); } finally { await db.syncToFs(); }
      });
      await after(text => this.probeNow(text, inTransaction));
      return result;
    }));
  }

  /** Under the transaction mutex: one guard statement, run as `idleQuery` and `statementThen` describe. */
  private probeNow(sql: string, inTransaction: boolean): Promise<Results | undefined> {
    const db = this.db as ExclusiveDatabase;
    const open = db.isInTransaction();
    if (open && !inTransaction) return Promise.resolve(undefined);
    return db._runExclusiveQuery(async () => {
      try { return open ? await this.underSavepoint(sql) : await this.executeUnnamed(sql, []); } finally { await db.syncToFs(); }
    });
  }

  /**
   * Runs `sql` inside the open transaction under a savepoint that is released on success and rolled back on failure.
   * In a transaction already aborted (25P02) it resolves undefined: the probe skips silently, and COMMIT still rolls back.
   */
  private async underSavepoint(sql: string): Promise<Results | undefined> {
    try { await this.executeUnnamed('SAVEPOINT gbrain_checkpoint_guard', []); }
    catch (error) { if ((error as { code?: unknown }).code === '25P02') return undefined; throw error; }
    try {
      const result = await this.executeUnnamed(sql, []);
      await this.executeUnnamed('RELEASE SAVEPOINT gbrain_checkpoint_guard', []);
      return result;
    } catch (error) {
      await this.executeUnnamed('ROLLBACK TO SAVEPOINT gbrain_checkpoint_guard', []);
      await this.executeUnnamed('RELEASE SAVEPOINT gbrain_checkpoint_guard', []);
      throw error;
    }
  }

  /** Why a call that waits for the transaction mutex must not run now: the engine is broken, or the caller's own reservation holds the mutex. */
  private refusal(): Error | undefined {
    return this.broken ?? (this.reentered() ? new PgliteReservedReentryError() : undefined);
  }

  clear(): void {
    for (const statement of this.statements.values()) this.retired.push(statement.name);
    this.statements.clear();
    this.seen.clear();
  }

  private observe<R>(sql: string, run: () => Promise<R>): Promise<R> {
    if (SHAPE_CHANGING.test(sql)) this.clear();
    return run();
  }

  private async query(sql: string, params: unknown[], inTransaction: boolean, unnamed: () => Promise<Results>): Promise<Results> {
    if (SHAPE_CHANGING.test(sql)) { this.clear(); return unnamed(); }
    if (!this.statements.has(sql) && !this.seen.has(sql)) {
      if (this.seen.size >= this.capacity * 4) this.seen.clear();
      this.seen.add(sql);
      return unnamed();
    }
    const db = this.db as ExclusiveDatabase;
    const run = () => db._runExclusiveQuery(async () => {
      let result: Results;
      try { result = await this.execute(sql, params); }
      catch (error) {
        if (!STALE_STATEMENT.has(String((error as { code?: unknown }).code))) throw error;
        this.forget(sql);
        // Only an autocommit statement that kept nothing is sent again; see reservedStatement.
        if (inTransaction || neverRetried(sql) || db.isInTransaction()) throw error;
        result = await this.execute(sql, params);
      }
      if (!inTransaction) await db.syncToFs();
      return result;
    });
    if (inTransaction) return run();
    await db._checkReady();
    return db._runExclusiveTransaction(run);
  }

  /**
   * PGLite's withReservedConnection. With one connection, reserving it means
   * holding it: callers send their own BEGIN ... COMMIT on `conn` (the backfill
   * batch writer), so no other caller's statement may run until `fn` settles,
   * or it would land inside that transaction (an error there aborts it, and
   * the caller's COMMIT then reports success after a rollback; a ROLLBACK
   * would undo the other caller's write). `fn` holds PGlite's transaction
   * mutex, the lane every other `query`, `exec` and `transaction` waits on;
   * its statements take only the query mutex. `fn` must use only `conn`: a
   * call into the engine from `fn` (or from another engine's reservation
   * nested in it) would wait for `fn` itself, so it is refused with
   * PgliteReservedReentryError (refuseReentry, attach); `conn` used after
   * `fn` settles is refused (untilSettled), and a transaction `fn` leaves open
   * is rolled back before release (PgliteReservationOpenTransactionError); a
   * transaction already open when `fn` starts (an engine-level BEGIN) belongs
   * to its caller and is left alone: `fn`'s reads and writes run inside it, and
   * transaction control and changes to the transaction's read-only mode on `conn` are refused (PgliteReservationCallerTransactionError).
   * If that ROLLBACK fails, the engine refuses every later statement, including
   * ones already waiting for the connection (PgliteReservationCleanupError). Reservations nest
   * only in engine creation order (PgliteReservationOrderError), so two
   * callers reserving two engines cannot wait for each other. Inside the caller's own transaction, `after` (the checkpoint
   * guard) runs once `fn` settles, even when it threw, before the connection is released: its query runs in that
   * transaction under a savepoint, since `fn`'s writes stay in it.
   */
  async reserve<T>(fn: (conn: ReservedConnection) => Promise<T>, after?: (run: ProbeQuery) => Promise<void>): Promise<T> {
    const db = this.db as ExclusiveDatabase;
    if (this.broken) throw this.broken;
    // Finished ancestors refuse nothing; dropping them keeps a recurring worker from accumulating every past reservation.
    const enclosing = (reservations.getStore() ?? []).filter(ancestor => ancestor.held);
    this.refuseOutOfOrder();
    await db._checkReady();
    const reservation: Reservation = { cache: this, held: true };
    const execute = <R,>(sql: string, params?: unknown[]) => db._runExclusiveQuery(async () => {
      const result = await this.reservedStatement(sql, params ?? []);
      await db.syncToFs();
      return result.rows as R[];
    });
    try {
      return await db._runExclusiveTransaction(() => reservations.run([...enclosing, reservation], async () => {
        // A transaction open before fn started is its caller's (an engine-level BEGIN); fn runs inside it, as it always did.
        const ownsTransactions = !db.isInTransaction();
        // Its statements run inside that transaction; ending or splitting it is the caller's call (PgliteReservationCallerTransactionError).
        let wrote = false;
        const tracked: Execute = (sql, params) => { wrote ||= writesWal(sql); return execute(sql, params); };
        const settled = untilSettled(reservation, ownsTransactions ? execute : inCallerTransaction(tracked), fn);
        // Only after a write: a probe would otherwise be the caller's first snapshot (25001 on a later SET TRANSACTION ISOLATION LEVEL).
        const probe = () => (wrote ? after?.(text => this.probeNow(text, true)) : undefined);
        if (!ownsTransactions) await settled.then(probe, probe);
        const result = await settled.catch(async (error: unknown) => {
          // Only a ROLLBACK that left the writes open outranks the callback's own error.
          if (ownsTransactions) await this.rollbackLeftOpen(error).catch((cleanup: unknown) => { if (cleanup instanceof PgliteReservationCleanupError) throw cleanup; });
          throw error;
        });
        if (ownsTransactions && await this.rollbackLeftOpen()) throw new PgliteReservationOpenTransactionError();
        return result;
      }));
    } finally { reservation.held = false; reservation.cache = null; }
  }

  /**
   * Under a held reservation: rolls back a transaction its callback left open; true when there was one.
   * A ROLLBACK that fails with the transaction still open breaks the engine (every later statement is
   * refused), since releasing the connection would let the next caller run inside, or commit, those writes.
   */
  private async rollbackLeftOpen(callbackError?: unknown): Promise<boolean> {
    const db = this.db as ExclusiveDatabase;
    if (!db.isInTransaction()) return false;
    try {
      await db._runExclusiveQuery(async () => { await this.executeUnnamed('ROLLBACK', []); await db.syncToFs(); });
    } catch (error) {
      if (!db.isInTransaction()) throw error;
      throw this.broken = new PgliteReservationCleanupError(error, callbackError);
    }
    return true;
  }

  /**
   * Throws PgliteReservationOrderError when the caller holds a reservation on a later-created engine:
   * reserving this engine (or opening a transaction on it) there could wait on a caller that holds this
   * engine and waits for that one. Engines check it before their own queues (the checkpoint guard).
   */
  refuseOutOfOrder(): void {
    if (reservations.getStore()?.some(ancestor => ancestor.held && (ancestor.cache?.order ?? 0) > this.order)) throw new PgliteReservationOrderError();
  }

  /** Throws when a call into the engine must not queue: the engine is broken (PgliteReservationCleanupError), or the caller's own reservation holds the connection (PgliteReservedReentryError). */
  refuseReentry(): void {
    const refusal = this.refusal();
    if (refusal) throw refusal;
  }

  /** Throws PgliteReservedReentryError when the caller is inside this engine's own reservation: closing the engine waits for that callback. A broken engine can still disconnect, so this ignores `broken`. */
  refuseReentrantDisconnect(): void {
    if (this.reentered()) throw new PgliteReservedReentryError(true);
  }

  private reentered(): boolean {
    return reservations.getStore()?.some(reservation => reservation.held && reservation.cache === this) ?? false;
  }

  /** One statement on the reserved lane: the cached path for SQL seen before, else an unnamed statement (what PGlite's query() sends). */
  private async reservedStatement(sql: string, params: unknown[]): Promise<Results> {
    if (SHAPE_CHANGING.test(sql)) { this.clear(); return this.executeUnnamed(sql, params); }
    if (!this.statements.has(sql) && !this.seen.has(sql)) {
      if (this.seen.size >= this.capacity * 4) this.seen.clear();
      this.seen.add(sql);
      return this.executeUnnamed(sql, params);
    }
    try { return await this.execute(sql, params); }
    catch (error) {
      if (!STALE_STATEMENT.has(String((error as { code?: unknown }).code))) throw error;
      this.forget(sql);
      // Inside the caller's own transaction the error has already aborted it: report it, as a transaction handle does.
      // In autocommit nothing ran, so a fresh Parse retries it, as the root handle does. A failed COMMIT has already
      // rolled its transaction back, and a CALL or DO may have committed part of its work, so those are reported (neverRetried).
      if (neverRetried(sql) || (this.db as ExclusiveDatabase).isInTransaction()) throw error;
      return this.execute(sql, params);
    }
  }

  private async executeUnnamed(sql: string, params: unknown[]): Promise<Results> {
    const statement = await this.describe('', sql, []);
    return this.run(statement, sql, params);
  }

  private forget(sql: string): void {
    const statement = this.statements.get(sql);
    if (!statement) return;
    this.statements.delete(sql);
    this.retired.push(statement.name);
  }

  private async prepare(sql: string): Promise<Statement> {
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    if (this.statements.size >= this.capacity) this.forget(this.statements.keys().next().value!);
    const statement = await this.describe(`gbrain_s${++this.next}`, sql, this.retired.splice(0));
    this.statements.set(sql, statement);
    return statement;
  }

  /** Parses `sql` as statement `name` ('' is the unnamed statement) and reads its parameter and result types; closes `retired` first. */
  private async describe(name: string, sql: string, retired: string[]): Promise<Statement> {
    const parts = retired.map(old => serialize.close({ type: 'S', name: old }));
    parts.push(serialize.parse({ name, text: sql }), serialize.describe({ type: 'S', name }), serialize.sync());
    const { messages } = await this.protocol(concat(parts), sql, []);
    const parsers = this.db.parsers as unknown as Record<number, Parser>;
    const fields = (messages.find(message => message.name === 'rowDescription')?.fields ?? []) as Field[];
    return { name,
      paramTypes: messages.find(message => message.name === 'parameterDescription')?.dataTypeIDs ?? [],
      columns: fields.map(({ name: column, dataTypeID }) => ({ name: column, dataTypeID,
        parse: parsers[dataTypeID] ?? defaultParsers[dataTypeID] })) };
  }

  private async execute(sql: string, params: unknown[]): Promise<Results> {
    return this.run(await this.prepare(sql), sql, params);
  }

  /** Binds and executes a parsed statement. */
  private async run(statement: Statement, sql: string, params: unknown[]): Promise<Results> {
    const serializers = this.db.serializers;
    const values = params.map((param, index) => {
      if (param === null || param === undefined) return null;
      const serializeParam = serializers[statement.paramTypes[index]];
      return serializeParam ? serializeParam(param) : String(param);
    });
    const { messages } = await this.protocol(concat([serialize.bind({ statement: statement.name, values }),
      serialize.execute({}), serialize.sync()]), sql, params);
    return results(statement.columns, messages);
  }

  private async protocol(message: Uint8Array, sql: string, params: unknown[]): Promise<{ messages: BackendMessage[] }> {
    try { return await this.db.execProtocol(message, { syncToFs: false }) as { messages: BackendMessage[] }; }
    catch (error) {
      // Same diagnostic fields PGlite's own query() attaches to a DatabaseError.
      if (error && typeof error === 'object' && 'code' in error) Object.assign(error, { query: sql, params, queryOptions: undefined });
      throw error;
    }
  }
}

/**
 * Codec setup after connect. PGlite copies `db.parsers` into a fresh object for every query result. Its
 * array-type init registers one parser per composite (table row) array type,
 * most of the map in a gbrain schema, and gbrain never selects those arrays;
 * the per-query copy then dominated short statements. Their values would only
 * have been split into unparsed strings, so drop them. Then install the
 * Buffer bytea codec below.
 */
export async function configurePgliteCodecs(db: PGlite): Promise<void> {
  const { rows } = await db.query<{ oid: number }>(`SELECT a.oid::int AS oid FROM pg_type a
    JOIN pg_type e ON e.oid=a.typelem WHERE a.typcategory='A' AND e.typtype='c'`);
  for (const { oid } of rows) delete db.parsers[oid];
  useBufferByteaCodec(db);
}

/**
 * PGlite's bytea codec walks every byte through a JS array of two-character
 * strings (serialize) or a substring per byte (parse): a 4 MiB segment-text
 * batch allocated ~250 MB of garbage per statement. Buffer's hex codec writes
 * the same hex text in one pass. A parsed value is a Uint8Array over its own
 * buffer, as before.
 */
function useBufferByteaCodec(db: PGlite): void {
  db.serializers[types.BYTEA] = (value: unknown) => {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid input for bytea type');
    return `\\x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`;
  };
  (db.parsers as unknown as Record<number, Parser>)[types.BYTEA] = (value: string) => {
    const bytes = Buffer.from(value.slice(2), 'hex');
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes);
  };
}
