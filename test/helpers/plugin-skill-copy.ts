/**
 * What scripts/generate-plugin-tree.ts adds to a bundled skill's body: one
 * sentence under the frontmatter of a skill that names a tool the Claude Code
 * plugin does not list. Parity tests compare the rest byte for byte.
 */
export const LOAD_SENTENCE = 'If a gbrain tool this skill names is not in your tool list, load it first: `request_tools {"tools":["<name>"]}` (one call takes several names).';

export function withoutLoadSentence(generated: string): string {
  return generated.replace(`\n${LOAD_SENTENCE}\n`, '');
}
