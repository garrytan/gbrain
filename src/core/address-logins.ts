/**
 * Email addresses that are ordinary text, and text that only has the shape of one: `PASSWORD@HOST` in
 * `smtp://USER:PASSWORD@HOST:587`, or a password with an `@` in it. Imported chats, compiled context and core memory keep
 * the first as written and hide the second, with the mark they had for every address before.
 *
 * The two can't be told apart by themselves, so an address is ordinary only where its surroundings say so: what is glued
 * to its front is something an address follows (a bracket, `mailto:`, another address), and no word for a password leads
 * to it. Anything else stays hidden: a password in the open can't be taken back, an address hidden for nothing can be read
 * in the original. The words below are a list because these texts are saved and compiled without a model.
 */
/** The address pattern of the list for published skills (skillpack/harvest-lint.ts) and of eval-capture-scrub.ts. */
const ADDRESS_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
/** How far back and ahead of an address its line is read. */
const [BEFORE_CHARS, AFTER_CHARS] = [512, 128];

/** The word for a password in a few languages. */
export const PASSWORD_WORD = '(?:pass(?:word|wd|code|phrase|wort)|pwd|kennwort|wachtwoord|contrase(?:ñ|n)a|mot de passe|senha|parola|has(?:ł|l)o|пароль|密码|密碼|口令|パスワード|비밀번호)';
/** Where one of these stands in the line, or heads the column, an address needs a word of its own (`FOR_ADDRESS_RE`). */
const PASSWORD_WORD_RE = new RegExp(PASSWORD_WORD, 'i');
/** Words with other meanings too: they count right before the address, with a sign or `is` between. */
const WEAK_WORD = '(?:(?<![a-z])(?:pass|pw|pin|sshpass|creds?|credentials?|secret|token|(?:api|access|secret|private|license|encryption)[ _-]?key|identified)|(?<=[a-z])(?-i:Pass|Pw|Pin|Secret|Token|Key))(?![a-z])';
const WEAK_WORD_RE = new RegExp(WEAK_WORD, 'i');
/** What names a password right before it: `password for staging is P@SS.WORD`. Certain with a sign or `is`. */
const NAMED_BEFORE_RE = new RegExp(`(?:${PASSWORD_WORD}|${WEAK_WORD})(?:\\s(?:for|of|with)\\s[^\\n]{1,60}?)?["'\`*_\\\\)]{0,4}\\s{0,4}(?:[:=：|]|[-=]>|→|(?:is|was|are|ist)(?:\\snow)?\\s)[\\s"'\`*_(<\\\\]{0,12}$`, 'i');
const WEAK_BEFORE_RE = new RegExp(`${WEAK_WORD}(?:\\s(?:for|of|with)\\s[^\\n]{1,60}?)?["'\`*_\\\\)]{0,4}\\s{0,4}(?:[:=：|]|[-=]>|→|-|–|—|by|(?:is|was|are|ist)(?:\\snow)?)?[\\s"'\`*_(<\\\\]{0,12}$`, 'i');
/** `login: alice / P@SS.WORD`. */
const PAIR_BEFORE_RE = /(?<![a-z])(?:log[ -]?in|creds?|credentials?)(?![a-z])[^\n]{1,80}?\s?[/|]\s?["'`*_]{0,4}$/i;
/** `P@SS.WORD is the password`, `use P@SS.WORD as password`. */
const PASSWORD_AFTER_RE = new RegExp(`^["'\`*_)>\\]]{0,4}\\s{0,4}(?:[(<←=-]{1,2}\\s{0,4}|(?:is|was|ist|es|est|as|als)\\s(?:[a-z]{1,12}\\s){0,3})(?:${PASSWORD_WORD}|(?:pw|pin)(?![a-z]))`, 'i');
/** `-p P@SS.WORD`, `-pP@SS.WORD`: what follows a one-letter option of a command. */
const OPTION_RE = /\S[ \t]{1,4}-(?:[A-Za-z][ \t]{1,4}["'`]?)?$/;
/** What an address follows also in a line about a password: `the password for ADDRESS`, `Email: ADDRESS`, `sent to ADDRESS`. */
const FOR_ADDRESS_RE = new RegExp('(?<![\\p{L}\\p{N}])(?:(?:for|für|pour|para|via|cc|contact|ask|e-?mail(?:ed|ing|s)?(?: address)?(?:\\s(?:is|was))?|mail|mailto|account|user(?:[ _-]?(?:name|id))?|login|log ?in (?:as|with)|sign ?in (?:as|with)|from:|to:)'
  + '|(?:sen[dt]|sends|sending|(?:e-?)?mailed|forward(?:ed)?|writes?|wrote|goes|went|delivered|invited?|belongs|assigned|granted)\\s(?:[^\\s@]{1,30}\\s){0,5}to)["\'`*_\\\\]{0,4}\\s{0,4}[:=：]?[\\s"\'`*_(<\\[\\\\]{0,8}$', 'iu');
const NEW_VALUE_RE = /(?<![a-z])(?:chang\w*|set|updat\w*|switch\w*|rotat\w*|turn\w*)\s(?:[^\s@]{1,30}\s){0,8}to[\s"'`*_(<]{0,8}$/i;

const DOTTED_HOST = '[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8}(?::\\d{2,5})?';
const WHOLE_HOST_RE = new RegExp(`^${DOTTED_HOST}$`);
/** A link that ended before the address: `https://acme.example,ADDRESS`. */
const ENDED_LINK_RE = new RegExp(`^${DOTTED_HOST}(?=\\\\?["'\`]|[,;|)\\]>}])`);
/** What may be glued to the front of an ordinary address, one piece after the other; a `:` or `/` of any other kind is a login's. */
const GLUE_RES = [
  /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}(?![\w:/@-])/y,
  /(?:e-?mails?|e-?mail[_ -]?address|mailto|from|to|cc|bcc|reply-to|uid|serviceAccount|google|acct|contact)(?:[*_]{1,2})?:/iy,
  // A label in a script written without spaces, and the text before an address there.
  /[\p{L}\p{N}]{0,12}(?:邮箱|邮件|信箱|郵箱|郵件|メール|アドレス|이메일|메일|почта):/uy,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]{1,512}(?!:)/uy,
  // A quoted key, a key with `=`, a line that ends inside a string (`Contact:\nADDRESS`), an HTML tag, a time.
  /\\?["'`][^"'`:/@\\]{0,64}\\?["'`]:/y,
  /[\w.-]{1,64}=(?!(?!mailto)[\w-]{1,30}:)/iy,
  /[\w-]{1,64}:(?=\\$)/y,
  /<\/?[a-z][a-z0-9]{0,10}\/?>/iy,
  /&[a-z]{2,6};/iy,
  /[\dTZ:.+-]{4,40}(?=[,;|"'\\])/y,
  // A word that ends at a bracket, quote, comma or the like, and those signs.
  /[\p{L}\p{N}_.$#%+-]{1,64}(?=[<>(){}[\]"'`*,;|~!?&\\]|[^\x00-\x7f\p{L}\p{N}])/uy,
  /[<>(){}[\]"'`*_~|,;.!?&#+=\\-]|[^\x00-\x7f\p{L}\p{N}]/uy,
  /@$/y,
];
function gluedToAddress(run: string): boolean {
  let at = 0;
  while (at < run.length) {
    const next = GLUE_RES.map(re => { re.lastIndex = at; return re.exec(run)?.[0].length ?? 0; }).find(length => length > 0);
    if (!next) return false;
    at += next;
  }
  return true;
}

/** Whether what is glued to the front of an address, and a port behind it, make it a login. */
function isGluedLogin(before: string, local: string, after: string): boolean {
  if (/%[0-9a-f]{2}/i.test(local)) return true;
  let run = /\S*$/.exec(before)![0].replaceAll('\\/', '/');
  if (!run) return false;
  if (/[:/]/.test(run) && (/^:\d{2,5}(?!\d)/.test(after) || OPTION_RE.test(before.slice(0, before.length - run.length)))) return true;
  const scheme = run.lastIndexOf('://');
  if (scheme >= 0) {
    const rest = run.slice(scheme + 3);
    const authority = rest.split(/[/?#]/, 1)[0]!;
    const ended = ENDED_LINK_RE.exec(rest);
    if (ended) run = rest.slice(ended[0].length);
    else if (authority === rest) return !(rest === '' && (/^(?:git|hg)$/.test(local) || /mailto$/i.test(run.slice(0, scheme))));
    else {
      if (authority && !WHOLE_HOST_RE.test(authority)) return true;
      const path = rest.slice(authority.length);
      const quote = /\\?["'`<>|]/.exec(path);
      run = quote ? path.slice(quote.index) : path.replace(/^.*[/?&#=]/, '');
    }
  }
  // A path of folders: `/Users/alice/ADDRESS`, `~/Mail/ADDRESS`, `C:\Users\ADDRESS`.
  const folder = /^["'`(<[]{0,3}(?:~|\.{1,2}|[A-Za-z]:)?[\\/](?!\/)(?:[^\s:@/\\]{1,128}[\\/])*(?:[^\s:@/\\]{1,64}-)?$/.test(run);
  return !folder && !gluedToAddress(run);
}

/** JSON as many programs write it: `contrase\u00f1a`. */
const unescaped = (text: string) => text.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));

/** The line an address stands in, and what else can name what it is: a short line or label above it, the head of its column. */
interface Place { line: string; above: string; column: (before: string) => string }

/** Whether the words around an address call it a password: 2 when they name it as one, 1 when they only may. */
function isSaidPassword(place: Place, before: string, start: number, end: number): 0 | 1 | 2 {
  const after = place.line.slice(end, end + AFTER_CHARS);
  if (NAMED_BEFORE_RE.test(before) || PASSWORD_AFTER_RE.test(after)) return 2;
  if (OPTION_RE.test(before) || WEAK_BEFORE_RE.test(before) || PAIR_BEFORE_RE.test(before)) return 1;
  const column = place.column(place.line.slice(0, start));
  if (PASSWORD_WORD_RE.test(column) || WEAK_WORD_RE.test(column)) return 1;
  const said = PASSWORD_WORD_RE.test(before) || (/^[\s"'`*_(<>\\[-]*$/.test(before) && (PASSWORD_WORD_RE.test(place.above) || WEAK_WORD_RE.test(place.above)));
  return said && (NEW_VALUE_RE.test(before) || !FOR_ADDRESS_RE.test(before)) ? 1 : 0;
}

export interface LoginAddress { start: number; end: number; /** Certain enough to be hidden wherever else it is said. */ sure: boolean }

/** Where a text has an address shape that is no ordinary address. */
export function loginAddresses(text: string): LoginAddress[] {
  if (!text.includes('@')) return [];
  const out: LoginAddress[] = [];
  let [from, above, head] = [0, '', ''];
  for (const line of text.split('\n')) {
    const shown = line.trim();
    if (!shown) head = '';
    else head ||= line;
    const top = head;
    const column = (before: string) => {
      const sign = before.length < 8 * BEFORE_CHARS && [...'|\t;,'].find(s => top !== line && top.includes(s) && before.includes(s));
      return sign ? top.split(sign, 64)[before.split(sign, 64).length - 1] ?? '' : '';
    };
    if (line.includes('@')) for (const hit of line.matchAll(ADDRESS_RE)) {
      const [start, end] = [hit.index, hit.index + hit[0].length];
      const local = hit[0].slice(0, hit[0].indexOf('@'));
      const escape = line[start - 1] === '\\' ? /^u[0-9a-f]{4}/i.exec(local)?.[0].length ?? 0 : 0;
      const before = unescaped(line.slice(Math.max(0, start - BEFORE_CHARS), start + escape));
      const glued = isGluedLogin(before, local.slice(escape), line.slice(end, end + 8));
      const said = glued ? 2 : isSaidPassword({ line, above, column }, before, start, end);
      if (said) out.push({ start: from + start, end: from + end, sure: said === 2 });
    }
    if (shown && !/^[|:\s-]+$|^```/.test(shown)) above = shown.length <= 40 || /[:=：]["'`*_]{0,3}$/.test(shown) ? shown.slice(-BEFORE_CHARS) : '';
    from += line.length + 1;
  }
  return out;
}

/** The logins of several texts that are said together, for `hideLoginAddresses` on each of them. */
export function sureLogins(texts: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const text of texts) for (const { start, end, sure } of loginAddresses(text)) if (sure) out.add(text.slice(start, end));
  return out;
}

/** `text` with `mark` in the place of each of them, and of every address that `also` names. */
export function hideLoginAddresses(text: string, mark: () => string, also: ReadonlySet<string> = new Set()): string {
  if (!text.includes('@')) return text;
  const hidden = new Set(loginAddresses(text).map(login => login.start));
  return hidden.size || also.size ? text.replace(ADDRESS_RE, (address, at: number) => (hidden.has(at) || also.has(address) ? mark() : address)) : text;
}
