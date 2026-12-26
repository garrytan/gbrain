/** `gbrain config set spend.hook <json>`: check the value, run the program once with a test event, then save it in this machine's config.json. */
import type { GBrainConfig } from '../../core/config.ts';
import { parseSpendHook, SPEND_HOOK_KEY } from '../../core/spend-hook/setting.ts';

export async function setSpendHookConfig(cfg: GBrainConfig, value: string, save: (cfg: GBrainConfig) => void): Promise<void> {
  try {
    const argv = parseSpendHook(value);
    await (await import('../../core/spend-hook/hook.ts')).testSpendHook(argv)
      .catch(error => { throw new Error(`${argv[0]} didn't pass the test event: ${(error as Error).message}`); });
    // Read again: another command may have changed config.json while the program was tried.
    const now = (await import('../../core/spend-hook/move-caps.ts')).readConfigNow() ?? cfg;
    save({ ...now, spend: { ...now.spend, hook: argv } });
    console.log(`Set ${SPEND_HOOK_KEY} (file plane: ~/.gbrain/config.json). It passed a test event and now runs before and after every paid model call this machine makes.`);
    console.log(`Another machine that uses this brain needs its own. If the program fails, paid calls stop until it works again. Remove it: gbrain config unset ${SPEND_HOOK_KEY}`);
  } catch (error) {
    console.error(`[config] ${(error as Error).message}. Nothing was written.`);
    process.exit(1);
  }
}
