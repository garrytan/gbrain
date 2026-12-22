/**
 * Agent contract v1 (D4): typed CLI values for shared operations, from the
 * op's `ParamDef`. A number flag that is not a finite number, or a string
 * flag outside its declared `enum`, is a usage error (`invalid_params`,
 * exit 2) naming the flag and a valid example, instead of reaching the
 * handler as NaN or an unknown choice. Mirrors the MCP side's
 * `validateParams` (types + enums) for the CLI parser.
 */
import { inertText } from '../core/agent-output.ts';
import { opError, opOwnsSource, type OperationError, type OperationMeta, type ParamDef } from '../core/ops/contract.ts';
import { usageError } from './cli-error.ts';
import { isBooleanLiteral } from '../core/op-flag-tokens.ts';

/** Coerce one raw CLI token for `op.params[key]`; `positional` labels a positional slot instead of a flag. */
export function opParamValue(op: OperationMeta, key: string, def: ParamDef | undefined, raw: string, positional = false): unknown {
  if (!def) return raw;
  const name = positional ? `<${key}>` : `--${key.replace(/_/g, '-')}`;
  const usage = `gbrain ${op.cliHints?.name ?? op.name}`;
  if (def.type === 'number' || def.type === 'integer') {
    const n = Number(raw);
    if (raw.trim() !== '' && (def.type === 'integer' ? Number.isInteger(n) : Number.isFinite(n))) return n;
    const example = typeof def.default === 'number' ? def.default : 10;
    throw usageError(`${name} must be a number; got '${inertText(raw, 40)}'.`,
      `Pass a number, e.g. ${usage} ${positional ? example : `${name} ${example}`}.`);
  }
  if (def.type === 'string' && def.enum && !def.enum.includes(raw)) {
    throw usageError(`${name} must be one of: ${def.enum.join(', ')}; got '${inertText(raw, 40)}'.`,
      `Pass one of the declared values, e.g. ${usage} ${positional ? def.enum[0] : `${name} ${def.enum[0]}`}.`);
  }
  return raw;
}

/**
 * #9918: the value of an inline `--flag=<value>` boolean. Only true and false
 * are read, as in the space-separated form (`isBooleanLiteral`); any other
 * value is refused, never read as on, because `delete --purge=0` read as on
 * is an irreversible hard delete. The refusal names the flag, not the value.
 */
export function opBooleanValue(op: OperationMeta, key: string, raw: string): boolean {
  if (isBooleanLiteral(raw)) return raw === 'true';
  const flag = `--${key.replace(/_/g, '-')}`;
  throw usageError(`${flag}=… takes only true or false; nothing ran.`,
    `Write ${flag}=true or ${flag}=false (e.g. gbrain ${op.cliHints?.name ?? op.name} ${flag}=false).`);
}

/**
 * The value for one `--flag value` token. A `cliKeyValue` object param
 * (`--where key=value`) collects every repetition into a list that
 * `opStructuredValue` turns into the object; every other flag is one value.
 */
/** GST-5715: cap CLI argv `--pages` JSON at 64 KiB (below Linux MAX_ARG_STRLEN 128 KiB E2BIG ceiling); MCP/HTTP keep full 8 MiB. */
export const CLI_PUT_PAGES_ARG_MAX_BYTES = 64 * 1024;

export function missingOpFlagValue(op: OperationMeta, key: string, flag: string): OperationError {
  if (key === 'source_id' || (key === 'source' && !opOwnsSource(op))) {
    return usageError(`${flag} requires a value.`, `Pass a source ID after ${flag}, or omit ${flag} to use the current source.`);
  }
  return usageError(`${flag} requires a value.`, `Pass a value after ${flag} (see \`gbrain ${op.cliHints?.name ?? op.name} --help\`).`);
}

export function unexpectedPositionalError(
  op: OperationMeta,
  extraArg: string,
  positional: readonly string[] = op.cliHints?.positional ?? [],
): OperationError {
  const cliName = op.cliHints?.name ?? op.name;
  const token = inertText(extraArg.replace(/[\x00-\x1f\x7f]+/g, ' '), 60);
  if (positional.length === 0) {
    return usageError(
      `Unexpected positional argument '${token}' for 'gbrain ${cliName}' (takes no positional arguments).`,
      `Pass options as flags instead (see \`gbrain ${cliName} --help\`).`,
    );
  }
  const expected = positional.map(p => `<${p}>`).join(' ');
  const noun = positional.length === 1 ? '1 positional argument' : `${positional.length} positional arguments`;
  return usageError(
    `Unexpected extra argument '${token}' for 'gbrain ${cliName}' (expected at most ${noun}: ${expected}).`,
    `If a value contains spaces, wrap it in quotes (e.g. gbrain ${cliName} ${positional.map(p => `"<${p}>"`).join(' ')}). Run \`gbrain ${cliName} --help\` for usage.`,
  );
}

/**
 * Handles an extra token once all declared positional slots are filled.
 * Accepts trailing `--json` (`--json`, `--json=true|false`, `--json true|false`)
 * strictly after at least one post-`--` positional filled a declared slot;
 * every other token fails closed with `unexpectedPositionalError`.
 */
export function parseTrailingPostDashJsonOrThrow(
  op: OperationMeta,
  args: readonly string[],
  index: number,
  params: Map<string, unknown>,
  positional: readonly string[],
  postDashPositionals: number,
): number {
  const arg = args[index]!;
  if (postDashPositionals > 0 && (arg === '--json' || arg.startsWith('--json='))) {
    if (arg === '--json') {
      const hasLiteral = isBooleanLiteral(args[index + 1]);
      params.set('json', hasLiteral ? args[index + 1] === 'true' : true);
      return hasLiteral ? index + 1 : index;
    }
    params.set('json', opBooleanValue(op, 'json', arg.slice(7)));
    return index;
  }
  throw unexpectedPositionalError(op, arg, positional);
}

export function opFlagValue(op: OperationMeta, key: string, def: ParamDef | undefined, raw: string, prev: unknown): unknown {
  if (raw === '' && (key === 'source_id' || (key === 'source' && !opOwnsSource(op)))) {
    throw missingOpFlagValue(op, key, `--${key.replace(/_/g, '-')}`);
  }
  if (op.name === 'get_backlinks' && key === 'type' && raw.trim() === '') {
    throw usageError(
      'get_backlinks: --type must not be blank (use --type untyped for untyped pages, or omit --type for all types).',
      'Pass a page type after --type (e.g. `gbrain backlinks notes/example --type person` or `--type untyped`), or omit `--type`.',
    );
  }
  if (op.name === 'find_pages' && key === 'types' && def) {
    const parsed = opStructuredValue(key, def, raw);
    if (Array.isArray(parsed) && parsed.length === 0) {
      throw usageError(
        'find_pages: an explicit --types selector must include a non-empty page type.',
        'Pass --types with a page type (e.g. `gbrain find acme --types person` or `--types \'["person"]\'`), or omit `--types` for all types.',
      );
    }
  }
  if (op.name === 'put_pages' && key === 'pages' && Buffer.byteLength(raw, 'utf8') > CLI_PUT_PAGES_ARG_MAX_BYTES) {
    throw opError('request_too_large', `CLI --pages argument exceeds ${CLI_PUT_PAGES_ARG_MAX_BYTES} bytes (Linux MAX_ARG_STRLEN safety cap).`,
      'Split the batch into smaller CLI --pages calls (<= 64 KiB each), use gbrain put --file per page, or call put_pages over MCP/HTTP (up to 8 MiB).');
  }
  if (def?.cliKeyValue) return [...(Array.isArray(prev) ? prev : []), raw];
  return opParamValue(op, key, def, raw);
}

/**
 * An object/array param from its CLI text: JSON, or for a string-item array
 * a comma list (`--types person,company`), for a `cliKeyValue` object
 * repeated `key=value` pairs, where `key=a,b` is a list and a repeated key
 * merges, or for a `cliRange` window `N-M` (inclusive) or `N`. Other values pass through.
 */
export function opStructuredValue(key: string, def: ParamDef, value: unknown): unknown {
  const flag = `--${key.replace(/_/g, '-')}`;
  if (def.cliKeyValue && Array.isArray(value) && !(value.length === 1 && String(value[0]).trimStart().startsWith('{'))) {
    const out: Record<string, string | string[]> = {};
    for (const pair of value as string[]) {
      const eq = pair.indexOf('=');
      const name = eq > 0 ? pair.slice(0, eq).trim() : '';
      if (!name) {
        throw usageError(`${flag} takes key=value; got '${inertText(pair, 40)}'.`,
          `Pass ${flag} key=value, repeated for more keys (all must match), e.g. ${flag} status=active ${flag} stage=seed,series-a.`);
      }
      const values = [...[out[name] ?? []].flat(), ...pair.slice(eq + 1).split(',').map(v => v.trim())];
      out[name] = values.length === 1 ? values[0]! : values;
    }
    return out;
  }
  const text = def.cliKeyValue && Array.isArray(value) ? value[0] : value;
  if (def.anyOf?.some(b => b.type === 'array' && b.items?.type === 'string') && typeof text === 'string' && text.trimStart().startsWith('[')) {
    let parsed: unknown;
    let isJson = false;
    try { parsed = JSON.parse(text); isJson = true; } catch {
      if (/^\s*\[\s*["']/.test(text) || text.trim() === '[') {
        throw usageError(`${flag} requires a comma-separated string or a JSON array of strings.`, `Pass ${flag} a,b or ${flag} '["a","b"]'.`);
      }
    }
    if (isJson) {
      if (!Array.isArray(parsed) || !parsed.every(v => typeof v === 'string')) {
        throw usageError(`${flag} requires a comma-separated string or a JSON array of strings.`, `Pass ${flag} a,b or ${flag} '["a","b"]'.`);
      }
      return parsed;
    }
  }
  if ((def.type !== 'object' && def.type !== 'array') || typeof text !== 'string') return value;
  const range = def.cliRange && /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(text);
  if (def.cliRange && range) {
    const start = Number(range[1]), end = range[2] === undefined ? start : Number(range[2]);
    if (end < start) throw usageError(`${flag} ${inertText(text, 40)} ends before it starts.`, `Pass ${flag} N-M with N <= M, e.g. ${flag} 100-140.`);
    return { [def.cliRange[0]]: start, [def.cliRange[1]]: end - start + 1 };
  }
  if (def.type === 'array' && def.items?.type === 'string' && !text.trimStart().startsWith('[')) {
    const spaced = def.cliExactItems ? text.split(',').find(v => v !== v.trim()) : undefined;
    if (spaced !== undefined) {
      throw usageError(`${flag} got '${inertText(spaced, 60)}', which starts or ends with a space.`,
        `Remove the space, or pass a JSON array if it belongs to the name, e.g. ${flag} '${JSON.stringify([spaced])}'.`);
    }
    return text.split(',').map(v => v.trim()).filter(Boolean);
  }
  const jsonError = () => def.cliRange
    ? usageError(`${flag} takes a range N-M (inclusive) or N, or a JSON object.`, `Pass ${flag} 100-140, or ${flag} '{"${def.cliRange[0]}":100,"${def.cliRange[1]}":41}'.`)
    : usageError(`${flag} requires a JSON ${def.type}.`, `Pass JSON, e.g. ${flag} '${def.type === 'array' ? '["a","b"]' : '{"key":"value"}'}'.`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw jsonError(); }
  if (def.type === 'array' ? !Array.isArray(parsed) : parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw jsonError();
  return parsed;
}
