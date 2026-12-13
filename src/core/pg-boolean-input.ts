/**
 * Postgres `boolin`: the text a `::boolean` cast accepts, for the engines (the Rust store) that read a jsonb value in JS
 * instead of in SQL. Surrounding ASCII whitespace is trimmed; the words are case-insensitive and any non-empty prefix of
 * true / false / yes / no is enough; `on`, `off`, `of`, `1` and `0` are exact; everything else is refused.
 */
const TRIM = /^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g;

/** true / false for text Postgres reads as a boolean, null for text it refuses with `invalid input syntax for type boolean`. */
export function postgresBooleanInput(text: string): boolean | null {
  const word = text.replace(TRIM, '').toLowerCase();
  if (word === '') return null;
  if ('true'.startsWith(word) || 'yes'.startsWith(word) || word === 'on' || word === '1') return true;
  if ('false'.startsWith(word) || 'no'.startsWith(word) || word === 'off' || word === 'of' || word === '0') return false;
  return null;
}

/**
 * `COALESCE((config->>key)::boolean, false)` over a jsonb config already parsed in JS. A missing key or JSON null is false;
 * a JSON boolean, string or number is read through {@link postgresBooleanInput}; an object or array is the text of its JSON,
 * which Postgres refuses. A refusal throws what Postgres throws (SQLSTATE 22P02).
 */
export function configBooleanFlag(config: unknown, key: string): boolean {
  const value = typeof config === 'string' ? (() => { try { return JSON.parse(config) as unknown; } catch { return null; } })() : config;
  const flag = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
  if (flag === undefined || flag === null) return false;
  const text = typeof flag === 'string' ? flag : typeof flag === 'boolean' || typeof flag === 'number' ? String(flag) : JSON.stringify(flag);
  const parsed = postgresBooleanInput(text);
  if (parsed === null) throw Object.assign(new Error(`invalid input syntax for type boolean: "${text}"`), { code: '22P02' });
  return parsed;
}
