/**
 * Email addresses that are ordinary text, and text that only has the shape of one: `PASSWORD@HOST` in
 * `smtp://USER:PASSWORD@HOST:587`, or a password with an `@` in it. Imported chats, compiled context and core memory keep
 * the first as written and hide the second, with the mark they had for every address before.
 *
 * An address is ordinary when it stands on its own, or after a label such as `mailto:`. One glued to what stands before
 * it, as a login is, stays hidden: a password in the open can't be taken back, an address hidden for nothing can be read
 * in the original.
 */
/** The address pattern of the list for published skills (skillpack/harvest-lint.ts) and of eval-capture-scrub.ts. */
const ADDRESS_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
/** How far back the text before an address is read. */
const BEFORE_CHARS = 512;

/** The word for a password in a few languages. The harm it prevents can't be undone, and a page is compiled without a model. */
export const PASSWORD_WORD = '(?:pass(?:word|wd|code|phrase|wort)|pwd|kennwort|wachtwoord|contrase(?:ñ|n)a|mot de passe|senha|parola|has(?:ł|l)o|пароль|密码|密碼|パスワード|비밀번호)';
const SHORT_PASSWORD_WORD = '(?<![a-z])(?:pass|pw|pin)';
const GAP = '[\\s"\'`*_~(<\\[]{0,8}';
/** `password P@SS.WORD`, `pw is P@SS.WORD`, `change the password to P@SS.WORD`, `-p P@SS.WORD`; not `the password for ADDRESS`. */
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers
const PASSWORD_BEFORE_RE = new RegExp(
  `(?:${PASSWORD_WORD}(?:${GAP}(?:[:=：]|[-=]>|→|-|–|—|is|was|ist|war|es|est|é|jest|是)${GAP}|["'\`*_]{0,4}[ \\t]{1,4}["'\`*_(]{0,4})`
  + `|${SHORT_PASSWORD_WORD}${GAP}(?:[:=：]|[-=]>|→|\\s-|–|—|\\s(?:is|was|ist))${GAP}`
  + `|(?:set|change|changed|reset|update|updated|make|made)\\s[^\\n@]{0,40}${PASSWORD_WORD}\\sto${GAP}`
  + `|identified\\s{1,4}(?:with\\s{1,4}\\S{1,40}\\s{1,4})?by${GAP}|\\S[ \\t]{1,4}-p[ \\t]{0,4}["'\`]?)$`, 'i');
/** `P@SS.WORD is the password`. */
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers
const PASSWORD_AFTER_RE = new RegExp(`^["'\`*_)>\\]]{0,4}\\s{1,4}(?:is|was|ist|es|est)\\s(?:[a-z]{1,12}\\s){0,3}${PASSWORD_WORD}(?![a-z])`, 'i');

/** What stands before the colon of an address that is only labeled, `google:ADDRESS` for a connected account included. */
const ADDRESS_LABEL_RE = /(?:^|[^A-Za-z0-9-])(?:e-?mails?|mailto|from|to|cc|bcc|reply-to|uid|serviceAccount|google)[*_]{0,2}:$/i;
const DOTTED_HOST = '[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8}';
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers
const WHOLE_HOST_RE = new RegExp(`^${DOTTED_HOST}$`);
/** A link that ended before the address: `https://acme.example,ADDRESS`. */
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers
const ENDED_LINK_RE = new RegExp(`^${DOTTED_HOST}["'\`]?[,;|)\\]>}]`);
/** An opening quote: at the start, or after something no word ends in. */
const OPENING_QUOTE_RE = /(?:^|[\s:=,;([{<>\\|])["'`]/g;
const BETWEEN_RE = /[,;|()<>[\]{}*\\]/;

/** Whether the address-shaped text at `start` to `end` belongs to a login or is a password itself. */
function isLogin(text: string, start: number, end: number): boolean {
  const local = text.slice(start, text.indexOf('@', start));
  if (/%[0-9a-f]{2}/i.test(local)) return true;
  const before = text.slice(Math.max(0, start - BEFORE_CHARS), start);
  const after = text.slice(end, end + 128);
  if (PASSWORD_BEFORE_RE.test(before) || PASSWORD_AFTER_RE.test(after)) return true;
  if (/\S[ \t]{1,4}-$/.test(before) && local.startsWith('p')) return true;

  let run = /\S*$/.exec(before)![0].replaceAll('\\/', '/');
  const quote = [...run.matchAll(OPENING_QUOTE_RE)].pop();
  if (quote) run = run.slice(quote.index + quote[0].length);
  if (!run) return false;

  const scheme = run.lastIndexOf('://');
  if (scheme >= 0) {
    const rest = run.slice(scheme + 3);
    const authority = rest.split(/[/?#]/, 1)[0]!;
    if (authority !== rest) {
      if (authority && !WHOLE_HOST_RE.test(authority)) return true;
    } else if (!ENDED_LINK_RE.test(rest)) {
      return !(rest === '' && (/^(?:git|hg)$/.test(local) || /mailto$/i.test(run.slice(0, scheme))));
    }
    run = rest;
  }
  if (/^:\d{2,5}(?!\d)/.test(after) && /[:/]/.test(run)) return true;
  const part = run.split(BETWEEN_RE).pop()!;
  const colon = part.lastIndexOf(':');
  if (colon >= 0) return !(ADDRESS_LABEL_RE.test(part.slice(0, colon + 1)) || /[^\x00-\x7f]$/.test(part.slice(0, colon)));
  return scheme < 0 && /^[^/@]+\/[^/@]*$/.test(part);
}

/** Where a text has an address shape that is no ordinary address. */
export function loginAddresses(text: string): Array<{ start: number; end: number }> {
  if (!text.includes('@')) return [];
  return [...text.matchAll(ADDRESS_RE)].map(hit => ({ start: hit.index, end: hit.index + hit[0].length })).filter(({ start, end }) => isLogin(text, start, end));
}

/** `text` with `mark` in the place of each of them. */
export function hideLoginAddresses(text: string, mark: () => string): string {
  let [out, at] = ['', 0];
  for (const { start, end } of loginAddresses(text)) { out += text.slice(at, start) + mark(); at = end; }
  return at ? out + text.slice(at) : text;
}
