import type { BrainEngine } from '../engine.ts';

export const CLASSIC_PROFILE_SQL =
  `AND NOT EXISTS (SELECT 1 FROM sources profile_source WHERE profile_source.id=p.source_id AND profile_source.config->>'gnosis_profile' IS NOT NULL)`;

export async function atomProfile(engine: Pick<BrainEngine, 'getSource'>, source: string): Promise<unknown> {
  const config = (await engine.getSource(source))?.config;
  const value = typeof config === 'string' ? JSON.parse(config) : config;
  return value?.gnosis_profile;
}
