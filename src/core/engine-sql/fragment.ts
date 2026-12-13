/**
 * `sqlFragment`: the one composition primitive for engine-sql statements
 * (refactor wave 1, EO8 / EO17; docs/architecture/infra-layer.md).
 *
 * A fragment is SQL text plus its bound values. Interpolating into the
 * template does exactly what a postgres.js tagged template did on master:
 *
 *   - a nested `SqlFragment` is spliced in place (its values follow in order);
 *   - `trustedSql(text)` splices constant SQL text with no values (identifier
 *     and ORDER BY allowlists, vetted fragment builders; the engine-sql
 *     dynamic-SQL scanner restricts what may be passed);
 *   - anything else becomes the next positional parameter.
 *
 * Placeholders are numbered once, when the text is rendered, so composed
 * fragments never carry hand-written `$N` (literal `$<digit>` in composed
 * strings is banned by the scanner). The rendered text is byte-identical to
 * what postgres.js built from the equivalent tagged template, which is what
 * the SQL-text goldens (`test/fixtures/goldens/sql-text/`) pin.
 *
 * A statement whose placeholders must keep a fixed numbering (one value bound
 * once and named several times, as a hand-numbered main-branch statement does)
 * binds through `numberedParams()` instead: each handle splices the same `$k`
 * wherever it appears, and `renderNumbered` returns the list in bind order.
 *
 * No identifier escaping: identifiers come only from constant allowlists.
 */

const FRAGMENT = Symbol('gbrain.engine-sql.fragment');
const TRUSTED = Symbol('gbrain.engine-sql.trusted');
const NUMBERED = Symbol('gbrain.engine-sql.numbered');

export interface SqlFragment {
  readonly [FRAGMENT]: true;
  /** Literal text pieces; `strings.length === values.length + 1`. */
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
  /** The `numberedParams` list whose handles the text already names (`$k`), if any. */
  readonly numbered?: NumberedParams;
}

/** One value of a `numberedParams` list: it renders as the same `$k` wherever a fragment names it. */
export interface NumberedParam {
  readonly [NUMBERED]: { readonly list: NumberedParams; readonly index: number };
}

/** Parameters numbered in the order they are bound (`$1`, `$2`, ...), for a statement rendered by `renderNumbered`. */
export interface NumberedParams {
  readonly params: readonly unknown[];
  bind(value: unknown): NumberedParam;
}

/** A new, empty numbered parameter list. See the module header. */
export function numberedParams(): NumberedParams {
  const params: unknown[] = [];
  const list: NumberedParams = {
    params,
    bind(value) {
      params.push(value);
      return { [NUMBERED]: { list, index: params.length } };
    },
  };
  return list;
}

function isNumbered(value: unknown): value is NumberedParam {
  return typeof value === 'object' && value !== null && NUMBERED in value;
}

/** The one numbered list `a` and `b` name (a fragment never mixes two lists). */
function sameList(a: NumberedParams | undefined, b: NumberedParams | undefined): NumberedParams | undefined {
  if (a && b && a !== b) throw new Error('sqlFragment: one fragment names parameters of two numberedParams lists');
  return a ?? b;
}

interface TrustedText {
  readonly [TRUSTED]: string;
}

function isFragment(value: unknown): value is SqlFragment {
  return typeof value === 'object' && value !== null && FRAGMENT in value;
}

function isTrusted(value: unknown): value is TrustedText {
  return typeof value === 'object' && value !== null && TRUSTED in value;
}

/** Tagged template that builds a composable fragment. See the module header. */
export function sqlFragment(template: TemplateStringsArray, ...args: unknown[]): SqlFragment {
  const strings: string[] = [template[0]];
  const values: unknown[] = [];
  let numbered: NumberedParams | undefined;
  args.forEach((arg, i) => {
    const next = template[i + 1];
    if (isTrusted(arg)) {
      strings[strings.length - 1] += arg[TRUSTED] + next;
      return;
    }
    if (isNumbered(arg)) {
      numbered = sameList(numbered, arg[NUMBERED].list);
      strings[strings.length - 1] += `$${arg[NUMBERED].index}` + next;
      return;
    }
    if (isFragment(arg)) {
      numbered = sameList(numbered, arg.numbered);
      strings[strings.length - 1] += arg.strings[0];
      for (let k = 0; k < arg.values.length; k++) {
        values.push(arg.values[k]);
        strings.push(arg.strings[k + 1]);
      }
      strings[strings.length - 1] += next;
      return;
    }
    values.push(arg);
    strings.push(next);
  });
  return numbered ? { [FRAGMENT]: true, strings, values, numbered } : { [FRAGMENT]: true, strings, values };
}

/**
 * Constant SQL text spliced verbatim (no values). Only for constant
 * identifier / ORDER BY allowlists and the vetted builders registered in
 * `scripts/check-engine-sql-dynamic.ts`.
 */
export function trustedSql(text: string): TrustedText {
  return { [TRUSTED]: text };
}

/** Join fragments with constant separator text (e.g. `, ` or ` AND `). */
export function joinFragments(parts: readonly SqlFragment[], separator: string): SqlFragment {
  const strings: string[] = [''];
  const values: unknown[] = [];
  let numbered: NumberedParams | undefined;
  parts.forEach((part, i) => {
    numbered = sameList(numbered, part.numbered);
    strings[strings.length - 1] += (i > 0 ? separator : '') + part.strings[0];
    for (let k = 0; k < part.values.length; k++) {
      values.push(part.values[k]);
      strings.push(part.strings[k + 1]);
    }
  });
  return numbered ? { [FRAGMENT]: true, strings, values, numbered } : { [FRAGMENT]: true, strings, values };
}

/** Render to positional text (`$1..$n`) and its parameter list. */
export function renderFragment(fragment: SqlFragment): { text: string; params: unknown[] } {
  if (fragment.numbered) throw new Error('renderFragment: a fragment that names numberedParams handles renders with renderNumbered');
  let text = fragment.strings[0];
  for (let i = 0; i < fragment.values.length; i++) text += `$${i + 1}` + fragment.strings[i + 1];
  return { text, params: [...fragment.values] };
}

/**
 * Render a fragment whose every value is a handle of `list`: its text already carries each handle's `$k`, and the
 * parameter list is `list` in bind order. A positional value or another list's handle is a programming error.
 */
export function renderNumbered(fragment: SqlFragment, list: NumberedParams): { text: string; params: unknown[] } {
  if (fragment.values.length > 0) throw new Error('renderNumbered: the fragment binds positional values; bind every value through the numberedParams list');
  sameList(fragment.numbered, list);
  return { text: fragment.strings[0], params: [...list.params] };
}

/**
 * The source filter of a read scoped to `sourceIds` (federated) or `sourceId`: ` AND <column> = ANY(...)` or
 * ` AND <column> = ...`, or nothing. A set `sourceIds` wins, and an explicit empty list matches no rows (it never
 * widens to every source); an unset or empty `sourceId` adds no filter. `column` is code-constant text.
 */
export function sourceScopeFragment(column: string, scope: { sourceIds?: readonly string[]; sourceId?: string }): SqlFragment {
  if (scope.sourceIds) return sqlFragment` AND ${trustedSql(column)} = ANY(${[...scope.sourceIds]}::text[])`;
  if (scope.sourceId) return sqlFragment` AND ${trustedSql(column)} = ${scope.sourceId}`;
  return sqlFragment``;
}
