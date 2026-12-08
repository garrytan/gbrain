/**
 * Dispatch for `gbrain skills check|draft|activate|evolve|diff|undo|versions|retire|candidates|personal-source|follow-dir|share`
 * (routed here by src/cli/command-route.ts). Engine-free by default: no brain
 * connection runs unless a verb explicitly needs the brain (personal-source,
 * follow-dir, share, check --target shared, or activate/undo/retire when
 * skills.follow.enabled is on). Behavior: src/commands/skills-loop.ts.
 */
export async function run(args: string[]): Promise<void> {
  const { runSkillsLoop } = await import('../../commands/skills-loop.ts');
  await runSkillsLoop(args);
}
