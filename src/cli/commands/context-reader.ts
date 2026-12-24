/** `gbrain context-reader`: answers page pointers on a PGLite brain while no server runs, until its parent ends or another gbrain process wants the brain. */
export async function run(_args: string[]): Promise<void> {
  const { runContextReader } = await import('../../commands/context-reader.ts');
  process.exit(await runContextReader());
}
