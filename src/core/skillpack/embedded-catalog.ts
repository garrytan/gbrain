import openclawManifest from '../../../openclaw.plugin.json';
import { dataFrontmatter } from '../data-frontmatter.ts';
import { BUNDLED_SKILL_FILES } from '../skills/bundled-skills.generated.ts';
import { BUNDLED_EXTRA_SKILLS } from './bundled-extra-skills.generated.ts';
import { bundledSkillSlugs } from './bundle.ts';

export const embeddedManifest = openclawManifest;
export const embeddedSlugs = bundledSkillSlugs(embeddedManifest);

export function embeddedSkillEntry(name: string) {
  const path = `${name}/SKILL.md`;
  const text = BUNDLED_SKILL_FILES[path] ?? BUNDLED_EXTRA_SKILLS[path];
  if (!text) throw new Error(`Missing embedded skill: ${name}`);
  const { description } = dataFrontmatter(text).data;
  return { name, description: typeof description === 'string' ? description.trim() : null };
}
