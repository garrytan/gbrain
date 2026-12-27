/** Which stored secret a read's placeholder stands for (persistence/secret-placeholders.ts), on plain texts. */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { restoreSecrets, UnclearPlaceholder } from '../src/core/persistence/secret-placeholders.ts';

const key = (n: number) => `ghp_${createHash('sha256').update(`key-${n}`).digest('hex').slice(0, 36)}`;
const T = '<REDACTED:github_token>';
const [A, B, C] = [key(1), key(2), key(3)];
const [X, Y] = [4, 5].map(n => `sk-ant-api03-${createHash('sha512').update(`key-${n}`).digest('hex').slice(0, 93)}AA`);
const SAME = Array.from({ length: 12 }, (_, i) => `setting_${i}: on\n`).join('');
const LINES = (of: string) => Array.from({ length: 9 }, (_, i) => `${of}${i}`).join('\n');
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
  ['comments a line below the same label that changed places', `API_KEY=${A}\n\n# prod\nENV=prod\n\nAPI_KEY=${B}\n\n# test\nENV=test`, `API_KEY=${T}\n\n# test\nENV=test\n\nAPI_KEY=${T}\n\n# prod\nENV=prod`, `API_KEY=${B}\n\n# test\nENV=test\n\nAPI_KEY=${A}\n\n# prod\nENV=prod`],
  ['a secret sent as itself under the other heading', `## Prod\n${A}\n\n## Test\n${B}`, `## Prod\n${T}\n\n## Test\n${A}`, 'refused'],
  ['a secret sent as itself under a new heading', `## Prod\n${A}\n\n## Test\n${B}`, `## Prod\n${T}\n\n## Copy\n${A}`, 'refused'],
  ['headings that changed places above secrets with own words', `## Prod\na. ${A}\n\n## Test\nb. ${B}`, `## Test\na. ${T}\n\n## Prod\nb. ${T}`, 'refused'],
  ['headings that changed places above rows with two kinds of secret', `## Prod\n| 1a | ${A} | ${X} |\n\n## Test\n| 2b | ${B} | ${Y} |`, `## Test\n| 1a | ${T} | <REDACTED:anthropic> |\n\n## Prod\n| 2b | ${T} | <REDACTED:anthropic> |`, 'refused'],
  ['headings that changed places far above their secrets', `## Prod\n${LINES('a')}\n${A}\n\n## Test\n${LINES('b')}\n${B}`, `## Test\n${LINES('a')}\n${T}\n\n## Prod\n${LINES('b')}\n${T}`, 'refused'],
  ['sections with one very long line each that changed places', `## Prod\n${'x'.repeat(17000)}\n${A}\n\n## Test\n${'x'.repeat(17000)}\n${B}`, `## Test\n${'x'.repeat(17000)}\n${T}\n\n## Prod\n${'x'.repeat(17000)}\n${T}`, `## Test\n${'x'.repeat(17000)}\n${B}\n\n## Prod\n${'x'.repeat(17000)}\n${A}`],
  ['a section deleted and its heading put above the other', `## Prod\n### Auth\n${A}\n\n## Test\n### Billing\n${B}`, `## Test\n### Auth\n${T}`, 'refused'],
  ['words below the secrets that changed places to above them', `## Key 1\ntoken:\n${A}\nprod\n\n## Key 2\ntoken:\n${B}\ntest`, `## Key 1\ntest\ntoken:\n${T}\n\n## Key 2\nprod\ntoken:\n${T}`, 'refused'],
  ['headings that changed places above lines that stay', `## Prod\nowner: alice-example\n${A}\n\n## Test\nowner: charlie-example\n${B}`, `## Test\nowner: alice-example\n${T}\n\n## Prod\nowner: charlie-example\n${T}`, 'refused'],
  ['headings rewritten above lines that stay', `## Prod\nowner: alice-example\n${A}\n\n## Test\nowner: charlie-example\n${B}`, `## Tests\nowner: alice-example\n${T}\n\n## Production\nowner: charlie-example\n${T}`, 'refused'],
  ['words below the secrets that changed places under headings that stay', `# Keys\n${A}\nProd key\n\n## Next\n${B}\nTest key`, `# Keys\n${T}\nTest key\n\n## Next\n${T}\nProd key`, 'refused'],
  ['headings that changed places above numbered secrets', `## Prod\n1. ${A}\n\n## Test\n2. ${B}`, `## Test\n1. ${T}\n\n## Prod\n2. ${T}`, 'refused'],
  ['two secrets on one line and nothing changed', `Keys: ${A}, ${B}`, `Keys: ${T}, ${T}`, `Keys: ${A}, ${B}`],
  ['two kinds of secret on each row and nothing changed', `| Prod | ${A} | ${X} |\n| Test | ${B} | ${Y} |`, `| Prod | ${T} | <REDACTED:anthropic> |\n| Test | ${T} | <REDACTED:anthropic> |`, `| Prod | ${A} | ${X} |\n| Test | ${B} | ${Y} |`],
  ['the note above the secret of every headed section rewritten', `## Prod\nin the hall\n${A}\nnew in May\n\n## Test\nin the attic\n${B}\nnew in June`, `## Prod\non the wall\n${T}\nnew in May\n\n## Test\non the roof\n${T}\nnew in June`, `## Prod\non the wall\n${A}\nnew in May\n\n## Test\non the roof\n${B}\nnew in June`],
  ['headed sections with two kinds of secret that change places', `## Prod\n- github: ${A}\n- anthropic: ${X}\n\n## Test\n- github: ${B}\n- anthropic: ${Y}`, `## Test\n- github: ${T}\n- anthropic: <REDACTED:anthropic>\n\n## Prod\n- github: ${T}\n- anthropic: <REDACTED:anthropic>`, `## Test\n- github: ${B}\n- anthropic: ${Y}\n\n## Prod\n- github: ${A}\n- anthropic: ${X}`],
  ['list items rewritten above lines that stay', `- Prod\n  - alice-example\n  - ${A}\n- Test\n  - charlie-example\n  - ${B}`, `- Tests\n  - alice-example\n  - ${T}\n- Production\n  - charlie-example\n  - ${T}`, 'refused'],
  ['a label and a line further on rewritten', `# Keys\n\nProd host:\n${A}\n\nTest host:\n${B}\n\nRotate in March.`, `# Keys\n\nProd host:\n${T}\n\nStaging host:\n${T}\n\nRotate in April.`, `# Keys\n\nProd host:\n${A}\n\nStaging host:\n${B}\n\nRotate in April.`],
  ['the first of two secrets under one heading deleted', `# Keys\n\nProd host:\n${A}\n\nTest host:\n${B}\n\nEnd`, `# Keys\n\nTest host:\n${T}\n\nEnd`, `# Keys\n\nTest host:\n${B}\n\nEnd`],
  ['a section deleted and its heading put above what is left of the other', `## Prod\n### Auth\n${A}\n\n## Test\n### Billing\n${B}`, `## Prod\n### Billing\n${T}`, 'refused'],
  ['a section deleted and its heading put far above the other secret', `## Prod\n${LINES('a')}\n${A}\n\n## Test\n${LINES('b')}\n${B}`, `## Prod\n${LINES('b')}\n${T}`, 'refused'],
  ['headings that changed places beside a repeated secret', `## Prod\n${LINES('a')}\n${A}\n\n## Copy\n${LINES('b')}\n${A}\n\n## Test\n${LINES('c')}\n${B}`, `## Prod\n${LINES('a')}\n${T}\n\n## Test\n${LINES('b')}\n${T}\n\n## Copy\n${LINES('c')}\n${T}`, 'refused'],
  ['headings that changed places beside a third one rewritten', `## Prod\n${LINES('a')}\n${A}\n\n## Dev\n${LINES('b')}\n${B}\n\n## Test\n${LINES('c')}\n${C}`, `## Other\n${LINES('a')}\n${T}\n\n## Test\n${LINES('b')}\n${T}\n\n## Dev\n${LINES('c')}\n${T}`, 'refused'],
  ['lines with own words moved to the other section', `## Now\nProd: ${A}\n\n## Old\nTest: ${B}`, `## Now\nTest: ${T}\n\n## Old\nProd: ${T}`, `## Now\nTest: ${B}\n\n## Old\nProd: ${A}`],
  ['a part without a heading deleted and its name put above the other secret', `prod:\n  owner: alice-example\n  token: ${A}\ntest:\n  owner: charlie-example\n  token: ${B}`, `prod:\n  owner: charlie-example\n  token: ${T}`, 'refused'],
  ['a section deleted and its heading put above a very long line', `## Prod\n${'a'.repeat(17000)}\n${A}\n\n## Test\n${'b'.repeat(17000)}\n${B}`, `## Prod\n${'b'.repeat(17000)}\n${T}`, 'refused'],
  ['a section deleted and its heading put above own words of the other', `## Prod\nowner: alice-example\n${A}\n\n## Test\nowner: charlie-example\ntoken: ${B}`, `## Prod\nowner: alice-example\ntoken: ${T}`, 'refused'],
  ['a part with many lines deleted and its name put above the other secret', `prod:\n${LINES('a')}\ntoken: ${A}\ntest:\n${LINES('b')}\ntoken: ${B}`, `prod:\n${LINES('b')}\ntoken: ${T}`, 'refused'],
  ['one heading over the same label rewritten', `## Prod\ntoken: ${A}\n\n## Staging\ntoken: ${B}`, `## Prod\ntoken: ${T}\n\n## Stage\ntoken: ${T}`, `## Prod\ntoken: ${A}\n\n## Stage\ntoken: ${B}`],
  ['labels after their secrets rewritten while the notes change places', `Intro\n\n${A} is prod\nnote a\n\n${B} is staging\nnote b\n\n${C} is dev`, `Intro\n\n${T} is stage\nnote b\n\n${T} is production\nnote a\n\n${T} is development`, 'refused'],
  ['the text above two labelled secrets rewritten', `old\nProd: ${A}\nolder\nTest: ${B}`, `new\nProd: ${T}\nnewer\nTest: ${T}`, `new\nProd: ${A}\nnewer\nTest: ${B}`],
  ['one label on the line above rewritten', `Prod\n${A}\nStaging\n${B}\nEnd`, `Prod\n${T}\nStage\n${T}\nEnd`, `Prod\n${A}\nStage\n${B}\nEnd`],
  ['the text after two labelled secrets rewritten', `Prod: ${A}\nold note\nTest: ${B}\nolder note`, `Prod: ${T}\nnew note\nTest: ${T}\nnewer note`, `Prod: ${A}\nnew note\nTest: ${B}\nnewer note`],
  ['a secret deleted and an unrelated placeholder added elsewhere', `Prod: ${A}\nStaging: ${B}`, `Staging: ${T}\nNotes: never share ${T}`, 'refused'],
  ['a secret deleted', `Prod: ${A}\nend`, 'end', 'end'],
];

describe('restoreSecrets', () => {
  test('two private keys above headings, padded as a read shows them', () => {
    const pem = (n: number) => ['-----BEGIN ' + 'PRIVATE KEY-----', key(n).repeat(2), key(n + 1).repeat(2), '-----END ' + 'PRIVATE KEY-----'].join('\n');
    const page = (one: string, two: string) => `# Prod\nkey:\n${one}\n## Test\nkey:\n${two}\n## Notes\nend`;
    const shown = `<REDACTED:private_key_pem>${'\n'.repeat(3)}`;
    expect(outcome(page(pem(1), pem(3)), page(shown, shown)) === page(pem(1), pem(3))).toBe(true);
  });
  test('a thousand secrets on one line come back at once', () => {
    const line = Array.from({ length: 1000 }, (_, i) => key(100 + i)).join(' ');
    expect(outcome(line, line.replace(/ghp_\w{36}/g, T)) === line).toBe(true);
  });
  test.each(CASES)('%s', (_name, stored, sent, want) => { expect(outcome(stored, sent)).toBe(want); });
});
