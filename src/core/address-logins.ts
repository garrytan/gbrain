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

/**
 * A pattern that reads capitals like small letters except in `(?-i:…)`. Node 22, in which the OpenClaw plugin can run,
 * doesn't know that group, so every letter outside of it is written in both ways and the pattern has no `i`.
 */
function anyCase(source: string): string {
  const both = (letters: string) => letters.toLowerCase() + letters.toUpperCase();
  let [exact, out] = [0, ''];
  for (const [part] of source.matchAll(/\\(?:p\{\w+\}|u[0-9a-f]{4}|.)|\[(?:\\p\{\w+\}|\\.|[^\]\\])*\]|\(\?-i:|\(|\)|[^]/giu)) {
    if (exact) {
      out += part === '(?-i:' ? '(?:' : part;
      exact += part.startsWith('(') ? 1 : part === ')' ? -1 : 0;
    } else if (part === '(?-i:') [exact, out] = [1, `${out}(?:`];
    else if (part.length > 1 && part.startsWith('[')) out += part.replace(/^\[\^?/, open => open + both((part.replace(/\\(?:p\{\w+\}|.)/giu, '').match(/\p{L}(?:-\p{L})?/gu) ?? []).join('')));
    else out += /^\p{L}$/u.test(part) && both(part) !== part + part ? `[${both(part)}]` : part;
  }
  return out;
}

/** The word for a password in a few languages. */
export const PASSWORD_WORD = '(?:pass(?:word|wd|code|phrase|wort)|pwd|kennwort|wachtwoord|contrase(?:ñ|n)a|mot de passe|senha|parola|has(?:ł|l)o|пароль|密码|密碼|口令|パスワード|비밀번호)';
/** Where one of these stands in the line, or heads the column, an address needs a word of its own (`FOR_ADDRESS_RE`). */
const PASSWORD_WORD_RE = new RegExp(PASSWORD_WORD, 'i');
/** Words with other meanings too: they count right before the address, with a sign or `is` between. Also in a name (`SMTP_PASS_PROD`, `dbPassStaging`). */
const SOFT_WORD = '(?:pw|sshpass|passkey|basic[_-]?auth|creds?|credentials?|secret|token|(?:api|access|secret|private|license|encryption|master|signing|session|client|auth|service[ _-]?role|app|webhook|stripe|anon|deploy|pre-?shared)[ _-]?key|psk|masterauth)';
/** `tokenOwner`, `secret_contact`: who has it, not what it is. `DB_PASS_USER` can be the user's password. */
const HOLDER = '(?:owner|e-?mail|holder|contact|name|recipient|(?<!pass\\w{0,5}[_-]?)user(?!\\d))';
const inName = (word: string) => `(?:(?<![a-z])(?:db|pg|smtp|imap|mail|ftp|ssh|redis|mysql|postgres|auth|client|admin|root|user|app|bot|my|store|srcstore|deststore|keystore|truststore|key|bind|require|access|refresh|proxy|ldap|api|jwt|shared|webhook)?${word}|(?<=[a-z])(?-i:Pass|Pw|Pin|Secret|Token|(?:Api|Access|Secret|Private|License|Master)Key)|(?<=[A-Z])(?-i:PASS|PW|SECRET|TOKEN))`
  + `\\d{0,3}(?:[_-](?!${HOLDER})[\\w-]{1,30}|(?!${HOLDER})(?-i:(?<=[a-z])[A-Z]\\w{0,20}))?(?![a-z]|[_-]${HOLDER})`;
const WEAK_WORD = inName(`(?:${SOFT_WORD}|pass|pin)`);
const ANY_WORD = `(?:${PASSWORD_WORD}\\w{0,30}|${WEAK_WORD})`;
/** `PASSWORD_RESET_EMAIL`, `passwordOwner`, `1Password`: no password follows them. */
const NO_PASSWORD_RE = new RegExp(`(?<![a-z0-9])(?:1password|lastpass)(?![a-z])|${PASSWORD_WORD}[\\w-]{0,30}?${HOLDER}(?![a-z0-9-])`, 'giu');
const WEAK_WORD_RE = new RegExp(anyCase(WEAK_WORD));
/** One of them alone in the line above, or a line that ends with it and a colon. */
const WEAK_ABOVE_RE = new RegExp(anyCase(`^[^\\p{L}]{0,8}${WEAK_WORD}[^\\p{L}]{0,4}$|${WEAK_WORD}[^\\n]{0,40}[:=：]["'\`*_]{0,3}$|(?<![a-z])pw\\s?\\?$`), 'u');
/** The same right before the colon: `pw:` and the password in the next line. */
const NAMED_ABOVE_RE = new RegExp(anyCase(`${ANY_WORD}["'\`*_]{0,3}\\s?[:=：]["'\`*_]{0,3}$`), 'u');
/** What may stand between the sign and an address that is the end of a password: `pw=!P@SS.WORD`. Not the next field. */
const VALUE_START = '[\\s"\'`*_(<\\\\]{0,12}(?:[^\\s,;&@"\'`]|(?<=\\w)\'){0,64}$';
/** What names a password right before it: `password for staging is P@SS.WORD`, `DB_PASS=P@SS.WORD`. */
const NAMED_BEFORE_RE = new RegExp(anyCase(`(?:${PASSWORD_WORD}[\\w-]{0,30}|${WEAK_WORD})(?:\\s(?:for|of|with|on|in)\\s[^\\n]{1,60}?|\\s?\\([^()\\n]{1,40}\\))?["'\`*_\\\\)]{0,4}\\s{0,4}(?:[:=：|]|[-=]>|→|(?:is|was|are|ist)(?:\\snow)?\\s)${VALUE_START}`
  + `|${PASSWORD_WORD}\\s{1,4}["'\`][^\\s"'\`]{0,64}$|(?<![a-z])(?:identified by|bearer|authorization["']?\\s?[:=]\\s?["']?[\\w-]{1,20})\\s${VALUE_START}`
  // Named without a sign: `<token>P@SS.WORD`, `-storepass P@SS.WORD`, `requirepass P@SS.WORD`, `ENV DB_PASS P@SS.WORD`, `login sam password P@SS.WORD`, `user sam on >P@SS.WORD`.
  + `|(?:<[\\w:.-]{0,30}?${ANY_WORD}(?:\\s[^<>\\n]{1,200})?>|\\s--?[\\w-]{0,20}${WEAK_WORD}\\s|(?:^|\\s)(?:requirepass|masterauth|bindpw)\\s|(?-i:(?:^|\\s)(?:ENV|ARG)|config(?:ure)? set)\\s\\S{0,60}?${ANY_WORD}\\s|(?:login|user)\\s\\S{1,64}\\s{1,4}password\\s|(?-i:[A-Z]_(?:AUTH|PAT)|(?:^|[\\s:])_auth|"(?:auth|pat)")["']?\\s?[:=]|[?&](?:key|auth)=)${VALUE_START}|(?:^|\\s)user\\s\\S{1,64}\\son\\s(?:\\S{1,40}\\s){0,6}>[^\\s@]{0,64}$`
  // A name and its value apart: `"name": "DB_PASS", "value": "P@SS.WORD"`, `secret set DB_PASS --body P@SS.WORD`.
  + `|(?:(?:name|key)["']?\\s?[:=]\\s?["']?[\\w.-]{0,60}?${ANY_WORD}["']?,?\\s{0,4}["']?value["']?\\s?[:=]|${ANY_WORD}["']?\\s(?:[^\\n]{0,60}\\s)?--(?:body|value)[\\s=])${VALUE_START}`));
const WEAK_BEFORE_RE = new RegExp(anyCase(`(?:${WEAK_WORD}\\s{0,4}(?:-(?!-[a-z])|–|—)|(?:${inName(SOFT_WORD)}|(?-i:_PASS))\\s(?!\\s{0,11}-))${VALUE_START}`));
/** `login: alice / P@SS.WORD`. */
const PAIR_BEFORE_RE = /(?<![a-z/.])(?:log[ -]?in|creds?|credentials?)(?![a-z])[^\n]{1,80}?\s?[/|]\s?["'`*_]{0,4}$/i;
/** `P@SS.WORD is the password`, `use P@SS.WORD as password`. */
const PASSWORD_AFTER_RE = new RegExp(`^["'\`*_)>\\]]{0,4}\\s{0,4}(?:[(<←=-]{1,2}\\s{0,4}|(?:is|was|ist|es|est|as|als)\\s(?:[a-z]{1,12}\\s){0,3})(?:${PASSWORD_WORD}|(?:pw|pin)(?![a-z]))|^["'\`*_]{0,3}\\s{1,4}\\((?:(?:the|my|your|our)\\s)?(?:(?:new|old|current)\\s)?${PASSWORD_WORD}\\)|^["']?\\s?\\|\\s?[^\\n]{1,80}?--(?:password-stdin|with-token)`, 'i');
/** `echo P@SS.WORD | sudo -S`. A small `-s` starts a shell. */
const SUDO_AFTER_RE = /^["']?\s?\|\s?sudo\s(?:-\S{1,30}\s(?:[\w-]{1,30}\s)?){0,4}(?:-[A-RT-Za-z]{0,5}S[A-Za-z]{0,5}|--stdin)(?=\s|$)/;
/** `-a P@SS.WORD`, `-aP@SS.WORD`, `-a'P@SS.WORD'`: what follows a one-letter option of a command. `-p` is a password's. */
const OPTION_RE = /\S[ \t]{1,4}-(?:[A-Za-z](?:[ \t]{1,4}["'`]?[^\s@{}"'`:/=]{0,16}|[^\sA-Za-z:/][^\s@{}"'`:/]{0,16}))?$/;
const PASSWORD_OPTION_RE = /\S[ \t]{1,4}-[pP](?:[ \t]{1,4}["'`]?|["'`][^\s/:]{0,32}|[^\sA-Za-z/:]{1,4})$/;
/** An option or variable that is given a login: `--proxy NAME:P@SS.WORD`, `http_proxy="NAME:P@SS.WORD`. */
const GIVEN_LOGIN_RE = /(?:(?:^|\s)-{1,2}[A-Za-z][\w-]{0,30}[ \t]{1,4}|=(?!["'`]{0,2}(?:from|to|b?cc):)|proxy["']?\s{0,2}:\s{0,2})["'`]{0,2}(?!(?:mailto|serviceAccount):)[\w.-]{1,64}:["'`]?[^\s@:/,;&|"'`]{0,64}$/i;
/** What an address follows also in a line about a password: `the password for ADDRESS`, `Email: ADDRESS`, `sent to ADDRESS`. */
const FOR_ADDRESS_RE = new RegExp('(?<![\\p{L}\\p{N}])(?:(?:for|für|pour|para|via|cc|contact|owner|holder|recipient|ask|e-?mail(?:ed|ing|s)?(?: address)?(?:\\s(?:is|was))?|mail|mailto|user(?:[ _-]?(?:name|id))?|log ?in as|sign ?in as|from:|to:)'
  + '|(?:sen[dt]|sends|sending|(?:e-?)?mailed|forward(?:ed)?|writes?|wrote|goes|went|delivered|invited?|belongs|assigned|granted)\\s(?:[^\\s@]{1,30}\\s){0,5}to)["\'`*_\\\\]{0,4}\\s{0,4}[:=：]?[\\s"\'`*_(<\\[\\\\]{0,8}$', 'iu');
const NEW_VALUE_RE = /(?<![a-z])(?:chang\w*|(?:re)?set|updat\w*|switch\w*|rotat\w*|turn\w*)\s(?:[^\s@]{1,30}\s){0,8}to:?[\s"'`*_(<]{0,8}$/i;

const HOST = '(?:localhost|[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8})(?::\\d{2,5})?';
const WHOLE_HOST_RE = new RegExp(`^(?:${HOST}|[A-Za-z0-9-]{1,63})$`);
/** A link as a parameter of another one: `?next=https://app.example.com:8443&email=ADDRESS`. */
const PARAMETER_AFTER_HOST_RE = new RegExp(`^(${HOST})&[\\w.-]{1,64}=`);
/** A link that ended before the address: `https://acme.example,ADDRESS`. */
const ENDED_LINK_RE = new RegExp(`^${HOST}(?=\\\\?["'\`]|[,;|)\\]>}])`);
/** The start of a value in JSON, whatever the fields before it say: `{"slug":"people/alice","email":"`, `["a/b","`. */
const VALUE_OPENS_RE = /(?:(?:^|[{,[])\\?["'][^"'\\]{1,64}\\?["']:\[?|\\?["'][\]}]?,\[?)\\?["'](?:mailto:)?$/;
/** What may be glued to the front of an ordinary address, one piece after the other; a `:` or `/` of any other kind is a login's. */
const GLUE_RES = [
  /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}(?![\w:/@-])/y,
  /(?:e-?mails?|e-?mail[_ -]?address|mailto|from|to|cc|bcc|reply-to|uid|serviceAccount|google|acct|contact)(?:[*_]{1,2})?:/iy,
  // A label in a script written without spaces, and the text before an address there.
  /[\p{L}\p{N}]{0,12}(?:邮箱|邮件|信箱|郵箱|郵件|メール|アドレス|이메일|메일|почта):/uy,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]{1,512}(?!:)/uy,
  // A quoted key, a key with `=`, a line that ends inside a string (`Contact:\nADDRESS`), an HTML tag, a time.
  /\\?["'`][^"'`:/@\\]{0,64}\\?["'`]:/y,
  /[\w.-]{1,64}=(?!(?!mailto|serviceAccount)[\w-]{1,30}:)/iy,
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
function isGluedLogin(before: string, address: string, after: string): boolean {
  const local = address.slice(0, address.indexOf('@'));
  if (/%[0-9a-f]{2}/i.test(local)) return true;
  let run = /\S*$/.exec(before)![0].replaceAll('\\/', '/');
  if (!run || VALUE_OPENS_RE.test(run)) return false;
  if (GIVEN_LOGIN_RE.test(before) || (!run.includes('://') && run.includes(':') && OPTION_RE.test(before.slice(0, before.length - run.length)))) return true;
  const scheme = run.lastIndexOf('://');
  if (scheme >= 0) {
    const name = run.slice(0, scheme);
    const rest = run.slice(scheme + 3);
    if (!rest && (/^(?:git|hg)$/.test(local) || /(?:mailto|ssh|sftp)$/i.test(name))) return false;
    const authority = PARAMETER_AFTER_HOST_RE.exec(rest)?.[1] ?? rest.split(/[/?#]/, 1)[0]!;
    const ended = ENDED_LINK_RE.exec(rest);
    if (ended) run = rest.slice(ended[0].length);
    else if (authority === rest || (authority && !WHOLE_HOST_RE.test(authority)) || (authority.includes(':') && !/(?:https?|wss?)$/i.test(name)) || /^:\d{2,5}(?!\d)/.test(after)) return true;
    else {
      const path = rest.slice(authority.length);
      const quote = /\\?["'`<>|]/.exec(path);
      run = quote ? path.slice(quote.index) : path.replace(/^.*[/?&#=]/, '');
    }
  } else if (/^:\d{2,5}(?!\d)/.test(after) && /[:/]/.test(run)) return true;
  // The text of a link: `<a href="/team">ADDRESS`.
  run = run.replace(/^[^\s"']{0,64}(?:href|src|class|id|title)=(\\?["'])[^"'\s:@]*\1>/i, '');
  // The columns before it: `12/27/2026,11:00:00,ADDRESS`.
  if (!run.replace(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g, '').includes(':')) run = run.replace(/^.*[,;|]/, '');
  // A path of folders: `/Users/alice/ADDRESS`, `~/Mail/ADDRESS`, `C:\Users\ADDRESS`.
  const folder = /^["'`(<[]{0,3}(?:~|\.{1,2}|[A-Za-z]:)?[\\/](?!\/)(?:[^\s:@/\\]{1,128}[\\/])*(?:[^\s:@/\\]{1,64}-)?$/.test(run)
    // One without a sign at its start is a path in a link, or when a file's ending follows: `[[people/ADDRESS]]`, `people/ADDRESS.md`.
    || (scheme < 0 && /^(?:[^\s:@]{0,256}(?:\[\[|\]\(|(?:href|src)=\\?["']))[^\s:@"'<>()[\]]{0,256}$/i.test(run))
    || (scheme < 0 && /\.(?:mdx?|json|ya?ml|txt|html?|csv)$/i.test(address) && /^[^\s:@]{0,256}\/$/.test(run));
  return !folder && !gluedToAddress(run);
}

/** JSON as many programs write it: `contrase\u00f1a`. */
const unescaped = (text: string) => text.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));

/** The line an address stands in, and what else can name what it is: a short line or label above it, the line before, the first lines of its table. */
interface Place { line: string; above: string; /** The line above is empty, and the one before it is a heading `Password`. */ headed: boolean; previous: string; table: readonly string[] }

/** Whether the head of the column an address stands in is a word for a password. The head is the first line above it with as many columns, a short name in each. */
function isPasswordColumn({ line, table }: Place, start: number): boolean {
  if (!table.length || start > 8 * BEFORE_CHARS) return false;
  const before = line.slice(0, start);
  return [...'|\t;,'].some(sign => {
    if (!before.includes(sign)) return false;
    const width = line.split(sign, 64).length;
    const head = table.map(row => (row.includes(sign) ? row.split(sign, 64).map(name => name.trim()) : [])).find(names => names.length === width && names.every(name => name.split(/\s+/).length <= 3 && !/[.!?:]$/.test(name)));
    const name = head?.[before.split(sign, 64).length - 1] ?? '';
    return PASSWORD_WORD_RE.test(name) || WEAK_WORD_RE.test(name);
  });
}

/** Whether the words around an address call it a password: 2 when they name it as one, 1 when they only may. */
function isSaidPassword(place: Place, before: string, start: number, end: number): 0 | 1 | 2 {
  const after = place.line.slice(end, end + AFTER_CHARS);
  // `- name: DB_PASS` and `value: P@SS.WORD` in the next line.
  if (/^[\s"'-]{0,24}value["']?\s?[:=]/i.test(before)) before = `${place.previous} ${before.trimStart()}`;
  before = before.replace(NO_PASSWORD_RE, '');
  if (NAMED_BEFORE_RE.test(before) || PASSWORD_AFTER_RE.test(after) || SUDO_AFTER_RE.test(after) || PASSWORD_OPTION_RE.test(before) || (/\S[ \t]{1,4}-$/.test(before) && /^p/i.test(place.line.slice(start, end)))) return 2;
  if (OPTION_RE.test(before) || WEAK_BEFORE_RE.test(before) || PAIR_BEFORE_RE.test(before) || isPasswordColumn(place, start)) return 1;
  const opens = /^[\s"'`*_(<>\\[-]*$/.test(before);
  if (opens && NAMED_ABOVE_RE.test(place.above)) return /^["'`*_)>\].,]*\s*$/.test(after) ? 2 : 1;
  if (opens && place.headed && /^["'`*_)>\].,]*\s*$/.test(after)) return 1;
  const said = PASSWORD_WORD_RE.test(before) || (opens && (PASSWORD_WORD_RE.test(place.above) || WEAK_ABOVE_RE.test(place.above)));
  return said && (NEW_VALUE_RE.test(before) || !FOR_ADDRESS_RE.test(before)) ? 1 : 0;
}

export interface LoginAddress { start: number; end: number; /** Certain enough to be hidden wherever else it is said. */ sure: boolean }

/** A heading that is only the word: `## Password`, `**Password**`. An empty line follows it in Markdown. */
const HEADING_RE = new RegExp(`^(?:#{1,6}\\s{1,4}[*_]{0,2}|[*_]{2})${PASSWORD_WORD}[*_#\\s]{0,6}$`, 'i');

/** What a line says about the one below it: a short line, or one that ends with a colon. */
const asAbove = (line: string) => (line.length <= 40 || /[:=：]["'`*_]{0,3}$/.test(line) ? line.slice(-BEFORE_CHARS) : '');
/** What a message says about the one after it: `pw:` and then the password alone. */
export const aboveNext = (text: string) => asAbove(text.trimEnd().slice(-BEFORE_CHARS).split('\n').at(-1)!.trim());

/** Where a text has an address shape that is no ordinary address. `before`: what the message before it says about it (`aboveNext`). */
export function loginAddresses(text: string, before = ''): LoginAddress[] {
  if (!text.includes('@')) return [];
  const out: LoginAddress[] = [];
  let [from, above, previous] = [0, before, ''];
  let table: string[] = [];
  let [continued, headed] = [false, false];
  for (const line of text.split('\n')) {
    const shown = line.trim();
    if (line.includes('@')) for (const hit of line.matchAll(ADDRESS_RE)) {
      const [start, end] = [hit.index, hit.index + hit[0].length];
      const local = hit[0].slice(0, hit[0].indexOf('@'));
      const escape = line[start - 1] === '\\' ? /^u[0-9a-f]{4}/i.exec(local)?.[0].length ?? 0 : 0;
      // A command over several lines: its options stand at the start of one.
      const lead = (continued ? '\\ ' : '') + unescaped(line.slice(Math.max(0, start - BEFORE_CHARS), start + escape))[continued ? 'trimStart' : 'toString']();
      const glued = isGluedLogin(lead, hit[0].slice(escape), line.slice(end, end + 8));
      const said = glued ? 2 : isSaidPassword({ line, above, headed, previous, table }, lead, start, end);
      if (said) out.push({ start: from + start, end: from + end, sure: said === 2 });
    }
    continued = shown.endsWith('\\');
    headed = !shown && HEADING_RE.test(above);
    if (!shown) {
      table = [];
      if (!/[:=：]["'`*_]{0,3}$/.test(above)) above = '';
    }
    else if (table.length < 6) table.push(line);
    if (shown && !/^[|:\s-]+$|^```/.test(shown)) above = asAbove(shown);
    if (shown) previous = shown.slice(-AFTER_CHARS);
    from += line.length + 1;
  }
  return out;
}

/** Whether a text of a page that shows `mark` for its addresses gives a login away: one that is hidden wherever it is said. The stand-in begins with `p`: the page shows `-pP@SS.WORD` as `-` and the mark. */
export const namesLogin = (text: string, mark: string, before = '') => loginAddresses(text.replaceAll(mark, 'p@example.invalid'), before).some(login => login.sure);

/** The logins of several texts that are said together: an address among them is one wherever it stands. `befores`: what is said right before each (`aboveNext`). */
export function sureLogins(texts: readonly string[], befores: readonly string[] = []): Set<string> {
  const out = new Set<string>();
  texts.forEach((text, i) => {
    for (const { start, end, sure } of loginAddresses(text, befores[i])) {
      if (!sure) continue;
      out.add(text.slice(start, end));
      // `-pP@SS.WORD` is the option and the password.
      if (/\s-$/.test(text.slice(Math.max(0, start - 2), start)) && /^p\w/i.test(text.slice(start, end))) out.add(text.slice(start + 1, end));
    }
  });
  return out;
}

/** `loginAddresses`, and where the text says one of `sure` again. */
export function loginSpans(text: string, sure: ReadonlySet<string> = sureLogins([text]), before = ''): Array<{ start: number; end: number }> {
  if (!text.includes('@')) return [];
  const out = new Map(loginAddresses(text, before).map(({ start, end }) => [start, { start, end }]));
  if (sure.size) for (const hit of text.matchAll(ADDRESS_RE)) if (sure.has(hit[0])) out.set(hit.index, { start: hit.index, end: hit.index + hit[0].length });
  return [...out.values()].sort((a, b) => a.start - b.start);
}

/** Every text in it with the shape of an address. */
export const addressShapes = (text: string): string[] => text.split('\n').flatMap(line => (line.includes('@') ? line.match(ADDRESS_RE) ?? [] : []));
/** Whether a text is an address shape and nothing else. */
export const isAddressShape = (text: string) => text.includes('@') && text.replace(ADDRESS_RE, '') === '';
