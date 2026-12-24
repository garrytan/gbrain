import type { CliHelpSpec } from '../command-table.ts';

export const help: CliHelpSpec = {
  summary: 'Answer page pointers on a local brain while no gbrain server runs. The OpenClaw plugin starts it.',
  usage: 'gbrain context-reader',
  flags: [],
  examples: ['gbrain context-reader'],
};
