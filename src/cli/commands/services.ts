/** `gbrain services`: engine-free dispatch; GBrain Connect needs no brain. */
export async function run(args: string[]): Promise<void> {
  const { runServices } = await import('../../commands/services.ts');
  await runServices(args);
}
