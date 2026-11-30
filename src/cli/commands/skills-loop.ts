/**
 * Dispatch for `gbrain skills check|draft|activate` and any other positional
 * after `skills` (routed here by src/cli/command-route.ts). Engine-free:
 * no brain connection, works on thin clients, brainless installs and while
 * `gbrain serve` holds the PGLite lock. Behavior: src/commands/skills-loop.ts.
 */
export async function run(args: string[]): Promise<void> {
  const { runSkillsLoop } = await import('../../commands/skills-loop.ts');
  await runSkillsLoop(args);
}
