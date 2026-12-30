/**
 * A command → flags table over the `command --flag` rows of
 * cli-flag-registry.generated.ts (`mark` '@' selects its routing rows). The
 * rows stay one per line in hash order so that two changes merge in Git, and a
 * lookup searches for one command's rows only, so startup parses none of them.
 */
export function flagTable(rows: string, mark: '' | '@'): Record<string, readonly string[]> {
  const read = new Map<string, readonly string[] | undefined>();
  const flagsOf = (command: string | symbol): readonly string[] | undefined => {
    if (typeof command !== 'string' || !/^[a-z0-9-]+$/.test(command)) return undefined;
    if (!read.has(command)) {
      const start = `\n${mark}${command} `;
      const flags: string[] = [];
      for (let at = rows.indexOf(start); at >= 0; at = rows.indexOf(start, at + 1)) flags.push(rows.slice(at + start.length, rows.indexOf('\n', at + 1)));
      read.set(command, flags.length ? flags.sort() : undefined);
    }
    return read.get(command);
  };
  let commands: string[] | undefined;
  return new Proxy<Record<string, readonly string[]>>({}, {
    get: (target, key) => flagsOf(key) ?? Reflect.get(target, key),
    has: (target, key) => flagsOf(key) !== undefined || Reflect.has(target, key),
    ownKeys: () => commands ??= [...new Set([...rows.matchAll(mark ? /\n@([a-z0-9-]+) /g : /\n([a-z0-9-]+) /g)].map(m => m[1]!))].sort(),
    getOwnPropertyDescriptor: (_target, key) => flagsOf(key) && { value: flagsOf(key), enumerable: true, configurable: true, writable: false },
  });
}
