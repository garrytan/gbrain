/**
 * Settings that steered code gbrain no longer has. A brain that still holds one keeps working: the value is ignored
 * and said once per process on stderr, and `config set` on it writes nothing and exits 0.
 */
export const RETIRED_CONFIG_KEYS: Readonly<Record<string, string>> = {
  'search.cross_modal.llm_intent': 'search looks for pictures only when the call says cross_modal: "image" or "both"',
};

const noticed = new Set<string>();

/** True when `key` is retired: `config set` says so, writes nothing and succeeds. */
export function skipRetiredConfigSet(key: string): boolean {
  if (!Object.hasOwn(RETIRED_CONFIG_KEYS, key)) return false;
  console.error(`${retiredConfigLine(key)}. Nothing was written.`);
  return true;
}

function retiredConfigLine(key: string): string {
  return `[config] ${key} was removed and is ignored: ${RETIRED_CONFIG_KEYS[key]}. To clear it: gbrain config unset ${key}`;
}

export function noticeRetiredConfig(key: string, write: (line: string) => void = (line) => console.error(line)): void {
  if (noticed.has(key)) return;
  noticed.add(key);
  write(retiredConfigLine(key));
}

export function resetRetiredConfigNoticesForTests(): void {
  noticed.clear();
}
