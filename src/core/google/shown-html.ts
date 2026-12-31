/**
 * What the reader of an HTML mail sees (#15085): text hidden by plain means goes, with display:none, font-size:0,
 * opacity:0, a box of height 0 that cuts its content off, or a color and a background that are the same, inline or by a
 * rule in a style block. The words are never looked at.
 *
 * In doubt text stays. A rule only some readers get (@media: phones, dark mode) or one whose selector is more than a tag,
 * classes and an id can show text, never hide it. Text in the color of what lies behind an outer element stays too: a
 * picture or another box can be in between. One pass, linear in the mail: it is outside input.
 */

/** Set in a way this reader can't tell, so nothing is hidden by it. */
const UNSURE = '?';
const INHERIT = 'inherit';

interface Declaration { prop: string; value: string; important: boolean }
interface Rule { tag: string; id: string; classes: string[]; sure: boolean; weight: number; order: number; declarations: Declaration[] }
interface Applied extends Declaration { sure: boolean; inline: boolean; weight: number; order: number }
/** What an element sets itself. `endsBlend`: its text may differ from, or stand on something else than, the background around it. */
interface Own { hides: boolean; cutsOff: boolean; moved: boolean; font: string; blends: boolean; endsBlend: boolean }
/** `cutOff`: in a box of height 0, which what is moved can leave. `blended`: in the color of its own background. */
interface Look { hides: boolean; cutOff: boolean; zeroFont: boolean; blended: boolean }
/** A table and each of its cells keep the end tags inside them from closing what is outside. */
interface Scope { opener?: Open; open: Map<string, number[]>; reopened: Set<string> }
interface Open { name: string; look: Look; outer: Look; scope: Scope }

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
/** A browser opens these again when what they stand in ends before they do. */
const FORMATTING = words('a b big code em font i nobr s small strike strong tt u');
const VOID = words('area base br col embed hr img input link meta param source track wbr');
const BLOCK = words('address article aside blockquote center dd details dialog dir div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr main menu nav li ol p pre section table ul');
const ITEMS = words('li dd dt');
/** An end tag for anything else is ignored while one of these is open inside it. */
const holds = (name: string): boolean => name === 'heading' || BLOCK.has(name) || TABLE_PARTS.has(name);
/** A new list item closes the one before it, unless one of these is open in that. */
const holdsItem = (name: string): boolean => holds(name) && !ITEMS.has(name) && !/^(?:address|div|p)$/.test(name);
const HOLDS = '/';
const HOLDS_ITEM = '//';
const HOLDS_BOTH = [HOLDS, HOLDS_ITEM];
/** What an open element is found by, besides its name. */
const keysOf = (name: string): readonly string[] => (holdsItem(name) ? HOLDS_BOTH : holds(name) ? [HOLDS] : []);
const BOX = words('address article aside blockquote center dd div dl dt figure footer form h1 h2 h3 h4 h5 h6 header li main nav ol p pre section ul');
const CELL = ['td', 'th'];
const CLOSED_BY: Readonly<Record<string, readonly string[]>> = {
  a: ['a'], li: ['li'], dd: ['dd', 'dt'], dt: ['dd', 'dt'], td: CELL, th: CELL, tr: [...CELL, 'tr'], option: ['option'], optgroup: ['option', 'optgroup'],
  ...Object.fromEntries(['tbody', 'thead', 'tfoot'].map((tag) => [tag, [...CELL, 'tr', 'tbody', 'thead', 'tfoot']])),
};
const TABLE_PARTS = words('table tbody thead tfoot tr td th');
/** What a browser gives a size, and what it gives a color or a background, whatever is around it. Some mail apps start each table afresh. */
const OWN_SIZE = words('table button select option textarea');
const OWN_COLOR = words('a table button select option textarea dialog mark');
/** More declarations in style blocks, and more of them that bear on the elements of one mail, than any newsletter has. Past either the mail is left as it is. */
const MAX_DECLARED = 5_000;
const MAX_APPLIED = 500_000;

const isZero = (value: string): boolean => /^[+-]?(?:\d|\.\d)/.test(value) && Number.parseFloat(value) === 0 && !/[^\da-z%.+-]/.test(value);

function fontSize(value: string): string {
  if (isZero(value)) return 'zero';
  return value === INHERIT || value === 'smaller' || value === 'larger' || (/(?:em|ex|ch|%)$/.test(value) && !value.endsWith('rem')) ? INHERIT : 'some';
}

function color(value: string): string {
  if (value === 'white') return '#ffffff';
  if (value === 'black') return '#000000';
  if (/^#[\da-f]{3}$/.test(value)) return value.replace(/[\da-f]/g, '$&$&');
  if (/^#[\da-f]{6}$/.test(value)) return value;
  const parts = /^rgba?\(([^()]*)\)$/.exec(value)?.[1]!.split(/[\s,/]+/).filter(Boolean);
  if (parts && (parts.length === 3 || Number(parts[3]) === 1) && parts.slice(0, 3).every((n) => /^\d{1,3}$/.test(n) && Number(n) < 256)) {
    return `#${parts.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`;
  }
  return value === INHERIT ? INHERIT : UNSURE;
}

function backgroundColor(value: string): string {
  return /^(?:|none|0|transparent|initial|unset)$/.test(value) ? 'none' : value === INHERIT ? UNSURE : color(value);
}

/** The declarations of a style that bear on whether text shows. */
function declarations(style: string): Declaration[] {
  const out: Declaration[] = [];
  for (const part of style.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    let value = part.slice(colon + 1).trim().toLowerCase();
    const bang = value.lastIndexOf('!');
    const important = bang >= 0 && value.slice(bang + 1).trim() === 'important';
    if (important) value = value.slice(0, bang).trim();
    const add = (prop: string, v: string): void => { out.push({ prop, value: v, important }); };
    const prop = part.slice(0, colon).trim().toLowerCase();
    switch (prop) {
      case 'display': case 'overflow': add(prop, value); break;
      case 'opacity': case 'height': case 'max-height': add(prop, isZero(value) ? 'zero' : 'some'); break;
      case 'font-size': add('font', fontSize(value)); break;
      // The size is the first token that is a number and no weight: "bold 0/0 a".
      case 'font': add('font', value === INHERIT ? INHERIT : fontSize(value.split(/\s+/).map((t) => t.split('/')[0]!).find((t) => /^[.\d]/.test(t) && !/^[1-9]\d*$/.test(t)) ?? '')); break;
      case 'color': add('color', color(value)); break;
      case 'background-color': add('background', backgroundColor(value)); break;
      case 'background-image': add('image', value === 'none' ? 'none' : 'some'); break;
      case 'background': {
        const image = /\(/.test(value.replace(/rgba?\(/g, ''));
        add('image', image ? 'some' : 'none');
        add('background', image ? UNSURE : backgroundColor(/#[\da-f]+|rgba?\([^()]*\)|\b(?:white|black)\b/.exec(value)?.[0] ?? value));
        break;
      }
      case 'text-shadow': case '-webkit-text-fill-color': case '-webkit-text-stroke': add('outline', value === 'none' ? 'none' : 'some'); break;
      // Moved text can stand on something else than the box it is written in.
      case 'position': case 'transform': case 'translate': case 'float': add('moved', /^(?:static|none)$/.test(value) ? 'none' : 'some'); break;
      case 'margin': case 'margin-top': case 'margin-bottom': case 'margin-left': case 'margin-right': if (value.includes('-')) add('moved', 'some'); break;
      case 'animation': case 'animation-name': case '-webkit-animation': case '-webkit-animation-name': add('animated', value === 'none' ? 'none' : 'some'); break;
      // Content that runs over a box of height 0 still shows in its padding.
      case 'min-height': case 'padding': case 'padding-top': case 'padding-bottom':
        if (!value.split(/\s+/).every(isZero)) add('room', 'some');
        break;
    }
  }
  return out;
}

/** CSS without its comments, and its strings empty: a brace or a comma in one means nothing. */
const plainCss = (css: string): string => css.replace(/\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\[\s\S])*(?:"|\\?$|(?=\n))|'(?:[^'\\\n]|\\[\s\S])*(?:'|\\?$|(?=\n))/g, (m) => (m[0] === '/' ? ' ' : '""'));

/** A selector list without what stands in parentheses, so that it can be split at its commas. */
function withoutArguments(selectors: string): string {
  let depth = 0;
  return selectors.replace(/[()]|[^()]+/g, (m) => {
    if (m === '(') return depth++ === 0 ? m : '';
    if (m === ')') { depth = Math.max(0, depth - 1); return depth === 0 ? m : ''; }
    return depth === 0 ? m : '';
  });
}

const COMPOUND = /^([a-z][a-z\d-]*|\*)?((?:[.#][\w-]+)*)$/i;

function rulesFor(selector: string, sure: boolean, order: number, list: Declaration[]): Rule {
  const parse = (compound: string, isSure: boolean): Rule | null => {
    const m = compound.length > 500 ? null : COMPOUND.exec(compound);
    if (!m || compound === '') return null;
    const names = m[2]!.match(/[.#][^.#]+/g) ?? [];
    const ids = names.filter((n) => n.startsWith('#')).map((n) => n.slice(1));
    const classes = names.filter((n) => n.startsWith('.')).map((n) => n.slice(1));
    const tag = m[1] && m[1] !== '*' ? m[1].toLowerCase() : '';
    return { tag, id: ids[0] ?? '', classes, sure: isSure && ids.length < 2, weight: isSure ? ids.length * 1e6 + classes.length * 1e3 + (tag ? 1 : 0) : Infinity, order, declarations: list };
  };
  const plain = parse(selector, sure);
  if (plain) return plain;
  // What it selects is described by its last compound; what stands before it, and every condition, may or may not hold.
  const last = selector.length > 500 ? '' : selector.replace(/\[[^\]]*\]|\(\)/g, '').split(/[\s>+~]+/).at(-1)!.replace(/::?[\w-]+/g, '');
  return parse(last, false) ?? { tag: '', id: '', classes: [], sure: false, weight: Infinity, order, declarations: list };
}

/** Reads the rules of one style block. Those inside @media or @supports are for some readers only. */
function readSheet(css: string, forAll: boolean, rules: Rule[], room: { left: number }): void {
  const text = `${plainCss(css).replaceAll('<!--', '').replaceAll('-->', '')}}`;
  const open: Array<{ head: string; frames: boolean }> = [];
  let from = 0;
  let stray = false;
  for (const brace of text.matchAll(/[{}]/g)) {
    const before = text.slice(from, brace.index);
    from = brace.index + 1;
    if (brace[0] === '{') {
      const head = before.slice(before.lastIndexOf(';') + 1).trim();
      open.push({ head, frames: open.at(-1)?.frames === true || /^@[\w-]*keyframes/i.test(head) });
      continue;
    }
    const { head, frames } = open.pop() ?? {};
    // A "}" too many makes a browser drop the rule after it.
    if (head === undefined) { stray = true; continue; }
    if (head === '' || head.startsWith('@') || frames) continue;
    const list = declarations(before);
    const sure = forAll && open.length === 0 && !stray;
    if (open.length === 0) stray = false;
    if (list.length === 0) continue;
    for (const selector of withoutArguments(head).split(',')) {
      room.left -= list.length;
      if (room.left < 0) return;
      rules.push(rulesFor(selector.trim(), sure, rules.length, list));
    }
  }
}

/** The rules of the style blocks a browser reads, null when there are too many. Those in a comment are for Outlook. */
export function styleRules(html: string): Rule[] | null {
  const rules: Rule[] = [];
  const room = { left: MAX_DECLARED };
  const opening = /<!--|<style\b/gi;
  const closing = /<\/style/gi;
  for (let m = opening.exec(html); m; m = opening.exec(html)) {
    if (m[0] === '<!--') {
      const end = html.indexOf('-->', opening.lastIndex);
      if (end < 0) break;
      opening.lastIndex = end + 3;
      continue;
    }
    const from = html.indexOf('>', opening.lastIndex);
    closing.lastIndex = from;
    const end = from < 0 ? null : closing.exec(html);
    if (!end) break;
    const media = attributes(html.slice(opening.lastIndex, from)).get('media')?.trim().toLowerCase() ?? '';
    readSheet(html.slice(from + 1, end.index), media === '' || media === 'all' || media === 'screen', rules, room);
    if (room.left < 0) return null;
    opening.lastIndex = closing.lastIndex;
  }
  return rules;
}

const ATTRIBUTE = /[\s/]*([^\s/=][^\s/=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S*)))?/y;

function attributes(text: string): Map<string, string> {
  const out = new Map<string, string>();
  ATTRIBUTE.lastIndex = 0;
  for (let m = ATTRIBUTE.exec(text); m; m = ATTRIBUTE.exec(text)) {
    const name = m[1]!.toLowerCase();
    if (!out.has(name)) out.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Everything that applies to an element, the strongest first; null when `room` runs out. */
function applied(tag: string, attrs: Map<string, string>, rulesByKey: Map<string, Rule[]>, room: { left: number }): Applied[] | null {
  const out: Applied[] = [];
  const add = (list: Declaration[], from: { sure: boolean; inline: boolean; weight: number; order: number }): void => { for (const d of list) out.push({ ...d, ...from }); };
  add(declarations(attrs.get('style') ?? ''), { sure: true, inline: true, weight: 0, order: 0 });
  const old = (name: string): string => (attrs.get(name) ?? '').trim().toLowerCase().replace(/^(?=(?:[\da-f]{3}){1,2}$)/, '#');
  const presentation: Declaration[] = [];
  if (attrs.has('bgcolor') && (tag === 'body' || TABLE_PARTS.has(tag))) presentation.push({ prop: 'background', value: backgroundColor(old('bgcolor')), important: false });
  if (attrs.has('background')) presentation.push({ prop: 'image', value: 'some', important: false });
  if (tag === 'font' && attrs.has('color')) presentation.push({ prop: 'color', value: color(old('color')), important: false });
  if (tag === 'font' && attrs.has('size')) presentation.push({ prop: 'font', value: 'some', important: false });
  add(presentation, { sure: true, inline: false, weight: -1, order: -1 });
  const classes = new Set((attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
  const id = attrs.get('id') ?? '';
  for (const key of [...[...classes].map((c) => `.${c}`), `#${id}`, tag, '*']) {
    for (const rule of rulesByKey.get(key) ?? []) {
      room.left -= rule.classes.length + rule.declarations.length;
      if (room.left < 0) return null;
      if ((rule.tag && rule.tag !== tag) || (rule.id && rule.id !== id) || !rule.classes.every((c) => classes.has(c))) continue;
      add(rule.declarations, { sure: rule.sure, inline: false, weight: rule.weight, order: rule.order });
    }
  }
  // A later declaration of the same strength wins, so the list is reversed before a stable sort.
  return out.reverse().sort((a, b) => Number(b.important) - Number(a.important) || Number(b.inline) - Number(a.inline)
    || (a.weight === b.weight ? b.order - a.order : b.weight - a.weight));
}

/** The value that holds for every reader: UNSURE when a stronger rule for some of them says something else. */
function resolve(list: Applied[], prop: string): string | undefined {
  const some = new Set<string>();
  for (const d of list) {
    // A rule for some readers that only hides makes no difference to those who are shown the text.
    if (d.prop !== prop || (!d.sure && (d.value === 'zero' || (prop === 'display' && d.value === 'none')))) continue;
    some.add(d.value);
    if (d.sure) return some.size === 1 ? d.value : UNSURE;
  }
  return some.size === 0 ? undefined : UNSURE;
}

function ownOf(tag: string, list: Applied[]): Own {
  const value = (prop: string): string | undefined => resolve(list, prop);
  const isSet = (prop: string): boolean => (value(prop) ?? 'none') !== 'none';
  const display = value('display');
  const isBox = display === undefined ? BOX.has(tag) : !CELL.includes(tag) && /^(?:(?:inline-)?(?:block|flex|grid)|flow-root|list-item)$/.test(display);
  const animated = isSet('animated');
  const flat = value('height') === 'zero' || value('max-height') === 'zero';
  const cutsOff = !animated && isBox && flat && /^(?:hidden|clip)$/.test(value('overflow') ?? '') && value('room') === undefined;
  const font = value('font') ?? INHERIT;
  const text = value('color');
  const overlaid = isSet('image') || isSet('outline') || flat || animated;
  return {
    hides: display === 'none' || (!animated && value('opacity') === 'zero'),
    cutsOff,
    moved: isSet('moved'),
    font: animated && font === 'zero' ? UNSURE : font,
    blends: text !== undefined && text.startsWith('#') && text === value('background') && !overlaid,
    endsBlend: text !== undefined || isSet('background') || isSet('moved') || overlaid || OWN_COLOR.has(tag),
  };
}

/** Without a rule and without one of these no text is hidden, as in most mails people write. */
const HIDING = /display|opacity|font|height|background|bgcolor/i;
const showsText = (look: Look): boolean => !look.zeroFont && !look.blended;
const isGone = (look: Look): boolean => look.hides || look.cutOff;

/** `html` without the text its reader never sees. Everything else comes back as it was. */
export function shownHtml(html: string, rules: Rule[] | null): string {
  if (rules === null || (rules.length === 0 && !HIDING.test(html))) return html;
  const rulesByKey = new Map<string, Rule[]>();
  for (const rule of rules) {
    const key = rule.id ? `#${rule.id}` : rule.classes.length > 0 ? `.${rule.classes[0]}` : rule.tag || '*';
    const same = rulesByKey.get(key);
    if (same) same.push(rule);
    else rulesByKey.set(key, [rule]);
  }
  const seen = new Map<string, Own>();
  const room = { left: MAX_APPLIED };
  const plain: Look = { hides: false, cutOff: false, zeroFont: false, blended: false };
  const stack: Open[] = [];
  const scopes: Scope[] = [{ open: new Map(), reopened: new Set() }];

  /** Where in the stack the nearest `name` stands. */
  const nearest = (scope: Scope, name: string): number => scope.open.get(name)?.at(-1) ?? -1;
  const note = (scope: Scope, key: string): void => {
    const at = scope.open.get(key);
    if (at) at.push(stack.length);
    else scope.open.set(key, [stack.length]);
  };
  const pop = (): Open => {
    const el = stack.pop()!;
    if (scopes.at(-1)!.opener === el) scopes.pop();
    el.scope.open.get(el.name)!.pop();
    for (const key of keysOf(el.name)) el.scope.open.get(key)!.pop();
    return el;
  };
  /** Closes the nearest open `name` and what is open in it; null when there is none to close. */
  const close = (name: string, byNext = false): Open | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i]!;
      const { opener, reopened } = scope;
      reopened.delete(name);
      const at = nearest(scope, name);
      const barrier = byNext && ITEMS.has(name) ? nearest(scope, HOLDS_ITEM) : name === 'li' ? Math.max(nearest(scope, 'ul'), nearest(scope, 'ol')) : holds(name) || FORMATTING.has(name) ? -1 : nearest(scope, HOLDS);
      if (at > barrier) for (;;) {
        const el = pop();
        if (el.name === name) return el;
        if (FORMATTING.has(el.name)) reopened.add(el.name);
      }
      if (opener?.name === name) for (;;) { if (pop() === opener) return opener; }
      if (!opener || opener.name === 'table' || !TABLE_PARTS.has(name)) return null;
    }
    return null;
  };

  /** In a table but in none of its cells. */
  const inTableOnly = (el: Open | undefined): boolean => el !== undefined && TABLE_PARTS.has(el.name) && !CELL.includes(el.name);
  /** How what comes next looks. A browser moves what stands in a table but in no cell in front of the table. */
  const around = (): Look => {
    const top = stack.at(-1);
    const { opener, reopened } = scopes.at(-1)!;
    const look = !top ? plain : inTableOnly(top) ? opener!.outer : top.look;
    return reopened.size === 0 ? look : { ...look, zeroFont: false, blended: false };
  };

  let out = '';
  let from = 0;
  const emitText = (to: number | undefined): void => {
    const look = around();
    if (!isGone(look)) out += showsText(look) ? html.slice(from, to) : html.slice(from, to).replace(/\S+/g, '');
  };
  const start = /<(\/?)([a-z][^\s/>]*)/gi;
  // A ">" in a quoted value ends no tag.
  const end = /=\s*(?:"[^"]*"|'[^']*')|>/g;
  for (let m = start.exec(html); m; m = start.exec(html)) {
    end.lastIndex = start.lastIndex;
    let stop = end.exec(html);
    while (stop && stop[0] !== '>') stop = end.exec(html);
    if (!stop) break;
    emitText(m.index);
    const attrs = html.slice(start.lastIndex, stop.index);
    from = start.lastIndex = end.lastIndex;
    const whole = html.slice(m.index, from);
    const tag = m[2]!.toLowerCase();
    // Any heading's end tag closes any heading.
    const name = /^h[1-6]$/.test(tag) ? 'heading' : tag;
    if (m[1]) {
      if (!isGone(close(name)?.look ?? around())) out += whole;
      continue;
    }
    if (BLOCK.has(tag)) close('p');
    if (name === 'heading' && stack.at(-1)?.name === name) pop();
    for (const other of CLOSED_BY[tag] ?? []) close(other, true);
    if (tag === 'table' && inTableOnly(stack.at(-1))) close(tag);
    const isPart = tag !== 'table' && TABLE_PARTS.has(tag);
    if (VOID.has(tag) || (isPart && scopes.length === 1)) {
      if (!isGone(around())) out += whole;
      continue;
    }
    if (isPart) while (!TABLE_PARTS.has(stack.at(-1)!.name)) pop();
    const outer = isPart ? stack.at(-1)!.look : around();
    let look = outer;
    if (!outer.hides) {
      const key = tag + attrs;
      let own = seen.get(key);
      if (!own) {
        const list = applied(tag, attributes(attrs), rulesByKey, room);
        if (!list) return html;
        seen.set(key, own = ownOf(tag, list));
      }
      look = {
        hides: own.hides,
        cutOff: own.cutsOff || (outer.cutOff && !own.moved),
        zeroFont: own.font === INHERIT ? outer.zeroFont && !OWN_SIZE.has(tag) : own.font === 'zero',
        blended: own.blends || (outer.blended && !own.endsBlend),
      };
      if (!isGone(look)) out += whole;
    }
    // In XHTML, as in a feed, "<span/>" is empty. A browser reads it as an open tag, and in doubt text stays.
    if (/\/\s*$/.test(attrs) && (isGone(look) || !showsText(look))) continue;
    const scope = scopes.at(-1)!;
    const el: Open = { name, look, outer, scope };
    note(scope, name);
    for (const key of keysOf(name)) note(scope, key);
    stack.push(el);
    if (tag === 'table' || CELL.includes(tag)) scopes.push({ opener: el, open: new Map(), reopened: new Set() });
  }
  emitText(undefined);
  return out;
}
