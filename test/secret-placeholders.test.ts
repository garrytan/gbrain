/** Which stored secret a read's placeholder stands for (persistence/secret-placeholders.ts), on plain texts. */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { restoreSecrets, UnclearPlaceholder } from '../src/core/persistence/secret-placeholders.ts';

const key = (n: number) => `ghp_${createHash('sha256').update(`key-${n}`).digest('hex').slice(0, 36)}`;
const T = '<REDACTED:github_token>';
const [A, B, C] = [key(1), key(2), key(3)];
const [X, Y] = [4, 5].map(n => `sk-ant-api03-${createHash('sha512').update(`key-${n}`).digest('hex').slice(0, 93)}AA`);
const SAME = Array.from({ length: 12 }, (_, i) => `setting_${i}: on\n`).join('');
const outcome = (stored: string, sent: string) => {
  try { const { text, leftover, missing } = restoreSecrets(stored, sent); return leftover.size && missing ? 'refused' : text; } catch (error) {
    if (error instanceof UnclearPlaceholder) return 'refused';
    throw error;
  }
};

const CASES: Array<[name: string, stored: string, sent: string, want: string]> = [
  ['one secret, everything around it rewritten', `Prod: ${A}`, `New words ${T} here`, `New words ${A} here`],
  ['labelled secrets that change places', `Prod: ${A}\nTest: ${B}`, `Test: ${T}\nProd: ${T}`, `Test: ${B}\nProd: ${A}`],
  ['a labelled secret deleted', `Prod: ${A}\nTest: ${B}\nDev: ${C}`, `Prod: ${T}\nDev: ${T}`, `Prod: ${A}\nDev: ${C}`],
  ['one label rewritten', `Prod: ${A}\nTest: ${B}`, `Prod: ${T}\nStaging: ${T}`, `Prod: ${A}\nStaging: ${B}`],
  ['a raw secret beside a placeholder', `x ${A}\ny ${B}`, `y ${T}\nx ${A}`, `y ${B}\nx ${A}`],
  ['unlabelled secrets sent back', `- ${A}\n- ${B}\n- ${C}`, `- ${T}\n- ${T}\n- ${T}`, `- ${A}\n- ${B}\n- ${C}`],
  ['one of three unlabelled secrets deleted', `- ${A}\n- ${B}\n- ${C}`, `- ${T}\n- ${T}`, 'refused'],
  ['one of two secrets with the text between them deleted', `Start\n${A}\nnote\n${B}\nEnd`, `Start\n${T}\nEnd`, 'refused'],
  ['same label on each secret, one deleted', `Key: ${A}\nKey: ${B}\nKey: ${C}`, `Key: ${T}\nKey: ${T}`, 'refused'],
  ['a line with one side of each secret', `One\n${A}\n${B}\nTwo\nThree`, `One\n${T}\nTwo\nThree`, 'refused'],
  ['the same secret twice, once deleted', `One ${A}\nTwo ${A}`, `Two ${T}`, `Two ${A}`],
  ['a placeholder the page already has', `Prod: ${A}\nOld: ${T}`, `Old: ${T}\nProd: ${T}`, `Old: ${T}\nProd: ${A}`],
  ['a placeholder of another kind in place of a secret', `Prod: ${A}`, 'Prod: <REDACTED:openai>', 'refused'],
  ['a secret-store marker', `Prod: ${A}`, 'Prod: <REDACTED:github_token:ss_0123456789ab>', 'Prod: <REDACTED:github_token:ss_0123456789ab>'],
  ['another placeholder on a page that has only its own', `Old: ${T}`, `Old: ${T}\nNew: ${T}`, `Old: ${T}\nNew: ${T}`],
  ['two labels rewritten and swapped', `Prod: ${A}\nStaging: ${B}`, `Stage: ${T}\nProduction: ${T}`, 'refused'],
  ['two labels rewritten and swapped above other text', `# Keys\n\nProd: ${A}\nStaging: ${B}\n\nRotate quarterly.`, `# Keys\n\nStage: ${T}\nProduction: ${T}\n\nRotate quarterly.`, 'refused'],
  ['two labels after their secrets rewritten and swapped', `Intro\n${A} is prod\n${B} is staging`, `Intro\n${T} is stage\n${T} is production`, 'refused'],
  ['two labels on the lines above rewritten and swapped', `Prod\n${A}\nStaging\n${B}\nEnd`, `Stage\n${T}\nProduction\n${T}\nEnd`, 'refused'],
  ['two headings over the same label rewritten and swapped', `## Prod\ntoken: ${A}\n\n## Staging\ntoken: ${B}`, `## Stage\ntoken: ${T}\n\n## Production\ntoken: ${T}`, 'refused'],
  ['two headings swapped above a note that stays', `# Keys\n\n## Prod\ntoken: ${A}\n\n## Staging\nRotate monthly.\ntoken: ${B}\n\nEnd`, `# Keys\n\n## Stage\ntoken: ${T}\n\n## Production\nRotate monthly.\ntoken: ${T}\n\nEnd`, 'refused'],
  ['two headings far above the same lines rewritten and swapped', ['Prod', 'Staging'].map((name, i) => `## ${name}\n${SAME}token: ${[A, B][i]}`).join('\n'), ['Stage', 'Production'].map(name => `## ${name}\n${SAME}token: ${T}`).join('\n'), 'refused'],
  ['two labels that changed places above the same note', `Prod: ${A}\nRotate monthly.\n## Next\nStaging: ${B}\nRotate monthly.\nEnd`, `Staging: ${T}\nRotate monthly.\n## Next\nProd: ${T}\nRotate monthly.\nEnd`, 'refused'],
  ['two labels rewritten above the same note', `Prod: ${A}\nRotate monthly.\n## Next\nStaging: ${B}\nRotate monthly.\nEnd`, `Stage: ${T}\nRotate monthly.\n## Next\nProduction: ${T}\nRotate monthly.\nEnd`, 'refused'],
  ['headed sections in another order above a last line', `## Prod\ntoken: ${A}\n\n## Test\ntoken: ${B}\n\n## Dev\ntoken: ${C}\n\nEnd`, `## Dev\ntoken: ${T}\n\n## Test\ntoken: ${T}\n\n## Prod\ntoken: ${T}\n\nEnd`, 'refused'],
  ['a headed section deleted', `## Prod\ntoken: ${A}\n\n## Test\ntoken: ${B}\n\n## Dev\ntoken: ${C}`, `## Prod\ntoken: ${T}\n\n## Dev\ntoken: ${T}`, `## Prod\ntoken: ${A}\n\n## Dev\ntoken: ${C}`],
  ['comments below the same label that changed places', `API_KEY=${A}\n# prod\nENV=prod\n\nAPI_KEY=${B}\n# test\nENV=test`, `API_KEY=${T}\n# test\nENV=test\n\nAPI_KEY=${T}\n# prod\nENV=prod`, `API_KEY=${B}\n# test\nENV=test\n\nAPI_KEY=${A}\n# prod\nENV=prod`],
  ['headings that changed places above lines that stay', `## Prod\nowner: alice-example\n${A}\n\n## Test\nowner: charlie-example\n${B}`, `## Test\nowner: alice-example\n${T}\n\n## Prod\nowner: charlie-example\n${T}`, 'refused'],
  ['headings rewritten above lines that stay', `## Prod\nowner: alice-example\n${A}\n\n## Test\nowner: charlie-example\n${B}`, `## Tests\nowner: alice-example\n${T}\n\n## Production\nowner: charlie-example\n${T}`, 'refused'],
  ['words below the secrets that changed places under headings that stay', `# Keys\n${A}\nProd key\n\n## Next\n${B}\nTest key`, `# Keys\n${T}\nTest key\n\n## Next\n${T}\nProd key`, 'refused'],
  ['headings that changed places above numbered secrets', `## Prod\n1. ${A}\n\n## Test\n2. ${B}`, `## Test\n1. ${T}\n\n## Prod\n2. ${T}`, 'refused'],
  ['two secrets on one line and nothing changed', `Keys: ${A}, ${B}`, `Keys: ${T}, ${T}`, `Keys: ${A}, ${B}`],
  ['two kinds of secret on each row and nothing changed', `| Prod | ${A} | ${X} |\n| Test | ${B} | ${Y} |`, `| Prod | ${T} | <REDACTED:anthropic> |\n| Test | ${T} | <REDACTED:anthropic> |`, `| Prod | ${A} | ${X} |\n| Test | ${B} | ${Y} |`],
  ['the note above the secret of every headed section rewritten', `## Prod\nin the hall\n${A}\nnew in May\n\n## Test\nin the attic\n${B}\nnew in June`, `## Prod\non the wall\n${T}\nnew in May\n\n## Test\non the roof\n${T}\nnew in June`, `## Prod\non the wall\n${A}\nnew in May\n\n## Test\non the roof\n${B}\nnew in June`],
  ['headed sections with two kinds of secret that change places', `## Prod\n- github: ${A}\n- anthropic: ${X}\n\n## Test\n- github: ${B}\n- anthropic: ${Y}`, `## Test\n- github: ${T}\n- anthropic: <REDACTED:anthropic>\n\n## Prod\n- github: ${T}\n- anthropic: <REDACTED:anthropic>`, `## Test\n- github: ${B}\n- anthropic: ${Y}\n\n## Prod\n- github: ${A}\n- anthropic: ${X}`],
  ['list items rewritten above lines that stay', `- Prod\n  - alice-example\n  - ${A}\n- Test\n  - charlie-example\n  - ${B}`, `- Tests\n  - alice-example\n  - ${T}\n- Production\n  - charlie-example\n  - ${T}`, 'refused'],
  ['one heading over the same label rewritten', `## Prod\ntoken: ${A}\n\n## Staging\ntoken: ${B}`, `## Prod\ntoken: ${T}\n\n## Stage\ntoken: ${T}`, `## Prod\ntoken: ${A}\n\n## Stage\ntoken: ${B}`],
  ['labels after their secrets rewritten while the notes change places', `Intro\n\n${A} is prod\nnote a\n\n${B} is staging\nnote b\n\n${C} is dev`, `Intro\n\n${T} is stage\nnote b\n\n${T} is production\nnote a\n\n${T} is development`, 'refused'],
  ['the text above two labelled secrets rewritten', `old\nProd: ${A}\nolder\nTest: ${B}`, `new\nProd: ${T}\nnewer\nTest: ${T}`, `new\nProd: ${A}\nnewer\nTest: ${B}`],
  ['one label on the line above rewritten', `Prod\n${A}\nStaging\n${B}\nEnd`, `Prod\n${T}\nStage\n${T}\nEnd`, `Prod\n${A}\nStage\n${B}\nEnd`],
  ['the text after two labelled secrets rewritten', `Prod: ${A}\nold note\nTest: ${B}\nolder note`, `Prod: ${T}\nnew note\nTest: ${T}\nnewer note`, `Prod: ${A}\nnew note\nTest: ${B}\nnewer note`],
  ['a secret deleted and an unrelated placeholder added elsewhere', `Prod: ${A}\nStaging: ${B}`, `Staging: ${T}\nNotes: never share ${T}`, 'refused'],
  ['a secret deleted', `Prod: ${A}\nend`, 'end', 'end'],
];

describe('restoreSecrets', () => {
  test('a thousand secrets on one line come back at once', () => {
    const line = Array.from({ length: 1000 }, (_, i) => key(100 + i)).join(' ');
    expect(outcome(line, line.replace(/ghp_\w{36}/g, T)) === line).toBe(true);
  });
  test.each(CASES)('%s', (_name, stored, sent, want) => { expect(outcome(stored, sent)).toBe(want); });
});
