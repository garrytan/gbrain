/**
 * JSON text without a number that JavaScript would round: such a one, like the id of a message, becomes text with the digits it has. That's also what a
 * page's file says of it, because gbrain and the Rust engine read a whole number that long as text. Any other number stays one, as JavaScript writes it.
 */
export function exactNumbers(json: string): string {
  return json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (token.startsWith('"')) return token;
    const read = Number(token), said = String(read);
    const isLong = Number.isInteger(read) && !Number.isSafeInteger(read) && /^-?\d+$/.test(said);
    return isLong || valueOf(token) !== valueOf(said) ? `"${token}"` : said;
  });
}

/** The same for every way to write the same number. */
function valueOf(number: string): string {
  const [, minus, whole = '', part = '', power = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(number) ?? [];
  const digits = `${whole}${part}`.replace(/^0+/, '');
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return end === 0 ? '0' : `${minus}${digits.slice(0, end)}e${Number(power) - part.length + digits.length - end}`;
}
