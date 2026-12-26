/** The flags of `gbrain repair` that take no value; `parseRepairArgs` reads every other one with the token after it. */
export const REPAIR_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['--apply', '--dry-run', '--all', '--json', '--no-embed', '--include-ambiguous', '--include-cross-entity', '--diff', '--yes', '--no-llm', '--all-drifted', '--include-failures', '--force', '--close', '--held', '--allow-without-owner', '--propose', '--whole-class']);

/** The kind `gbrain repair` is asked for: its first token that is neither a flag nor a flag's value. */
export function repairKind(args: readonly string[]): string | undefined {
  return args.find((token, at) => {
    const before = args[at - 1];
    return !token.startsWith('-') && !(before?.startsWith('-') && !before.includes('=') && !REPAIR_BOOLEAN_FLAGS.has(before));
  });
}
