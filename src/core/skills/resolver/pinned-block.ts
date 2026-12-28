/** Thin wrapper over @gskills/core/resolver/pinned-block passing gbrain's Claude skills dir. */
import {
  sessionStartPinnedBlock as coreSessionStartPinnedBlock,
  type Pin,
  type PinnedBlock,
} from '@gskills/core/resolver/pinned-block';
import { claudeUserSkillsDir } from '../../bootstrap/host-specs.ts';

export {
  PIN_LINE_MAX,
  PIN_BLOCK_TOKEN_CAP,
  PIN_CLASSES,
  pinProblem,
  parsePins,
  catalogSkillIds,
  catalogSkillPaths,
  catalogSkills,
  renderPinnedBlock,
  type PinClass,
  type Pin,
  type PinnedBlock,
} from '@gskills/core/resolver/pinned-block';

export function sessionStartPinnedBlock(home: string, harness: 'claude-code' | 'codex', pins: readonly Pin[]): PinnedBlock {
  return coreSessionStartPinnedBlock(home, harness, pins, claudeUserSkillsDir());
}
