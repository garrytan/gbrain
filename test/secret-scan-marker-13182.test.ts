/**
 * #13182: what the scanner does with text beside a redaction marker or beside a credential another rule claimed.
 *
 * Pinned here: a store-backed marker is never changed (`gbrain secrets restore` finds an original by it), ordinary
 * text beside one or beside a bot token stays, a password or token written directly against one is still claimed,
 * and text left over beside one is replaced only where it stands, never searched for elsewhere. Every credential is synthetic and assembled at runtime.
 */
import { describe, expect, test } from 'bun:test';
import { TRANSCRIPT_LANE_SCAN_OPTS, planRedaction, redactFindings, type ScanOpts } from '../src/core/secret-scan.ts';
import { copySpans } from '../src/core/secret-spans.ts';
import { FAKE_TELEGRAM_TOKEN } from './helpers/telegram-tokens.ts';

const BROAD: ScanOpts = { highEntropy: true, labeledCredentials: true };
const OPTION_SETS: Array<[string, ScanOpts]> = [['default', {}], ['broad', BROAD], ['transcript lane', TRANSCRIPT_LANE_SCAN_OPTS]];
const stored = (rule: string, id = '0123456789ab') => `<REDACTED:${rule}:ss_${id}>`;
const GITHUB = ['ghp', 'q7Rk2mZx9Lp4Vt8Nw3Bc6Hd1Jf5Gs0AyUe2T'].join('_').slice(0, 40);
const RANDOM = ['xy95q7ab', 'CXLMNi12t7QR'].join('');
const TYPED = ['Super', 'Secret', '326'].join('');
const SHORT = ['hunt', 'er2'].join('');
const RULES = ['github_token', 'openai', 'jwt', 'telegram_bot_token', 'url_credentials', 'db_url_credentials', 'high_entropy_assignment', 'labeled_credential'];
const HEADS = ['', 'Bearer ', 'TOKEN=', 'TOKEN="', 'api_key: ', 'password: ', 'login: ', 'credentials: ', 'Cookie: sid=', '{"botToken":"', 'https://', 'https://user:', 'postgres://admin:'];
const FILE = 'file_1234567890abcdef.jpg';
const ORDINARY = ['', '/', '.', ',', '/api/v1/users/profile', '/sendMessage', `/photos/${FILE}`, '/GetUserProfile2026', '/items/3f2b8c1e-9a4d-4e21-8b7c-5d6e7f8a9b0c', '/getFile?chat_id=1234567890', ':error_invalid_token_401', '.example.com/v1/health', '@db1.example.com/prod2', '"}', ' and more'];

/** `login: <user>/<word>`, `password: <token>:<word>` and `TOKEN="<token>:<word>"` name a secret, so the word is one. */
const isPair = (head: string, after: string) => (/^(?:login|credentials|password): $/.test(head) && /^(?:[/:]|@.*\/)[^/\s]+$/.test(after)) || (/^TOKEN="$|^Cookie|^\{"/.test(head) && after.startsWith(':'));

describe('#13182 a store-backed marker and the ordinary text beside it stay', () => {
  for (const rule of RULES) {
    test(rule, () => {
      for (const [lane, opts] of OPTION_SETS) for (const head of HEADS) for (const after of ORDINARY.filter((text) => !isPair(head, text))) {
        const line = `${head}${stored(rule)}${after}`;
        expect({ lane, text: redactFindings(line, opts).text }).toEqual({ lane, text: line });
      }
    });
  }

  test('side by side, with and without a separator', () => {
    for (const [lane, opts] of OPTION_SETS) for (const head of HEADS) for (const a of RULES) for (const b of RULES) for (const between of ['', ',', '|', ':', '/', ' ']) {
      const line = `${head}${stored(a)}${between}${stored(b, 'fedcba987654')}`;
      expect({ lane, text: redactFindings(line, opts).text }).toEqual({ lane, text: line });
    }
  });
});

describe('#13182 a credential against a marker is still claimed, and the marker kept', () => {
  test('a random value, a typed password and a named credential', () => {
    for (const [, opts] of OPTION_SETS.slice(1)) for (const rule of RULES) for (const secret of [RANDOM, TYPED, GITHUB]) {
      for (const line of [`TOKEN="${stored(rule)}${secret}"`, `TOKEN="${stored(rule)}|${secret}"`, `TOKEN="${stored(rule)}/${secret === TYPED ? RANDOM : secret}"`, `TOKEN=${RANDOM}${stored(rule)}`, `password: ${stored(rule)}${secret}`]) {
        const { text } = redactFindings(line, opts);
        for (const value of [secret, RANDOM]) expect(text).not.toContain(value);
        expect(text).toContain(stored(rule));
      }
    }
  });
});

describe('#13182 text beside a claimed credential', () => {
  test('ordinary text after a bot token stays in every lane', () => {
    for (const [lane, opts] of OPTION_SETS) for (const head of HEADS) for (const after of ORDINARY.filter((text) => !isPair(head, text))) {
      const text = redactFindings(`${head}${FAKE_TELEGRAM_TOKEN}${after}`, opts).text;
      expect({ lane, text }).toEqual({ lane, text: `${head}<REDACTED:telegram_bot_token>${after}` });
    }
  });

  test('a password the label names is still claimed after another credential', () => {
    const cases: Array<[string, string[]]> = [
      [`password: ${RANDOM})${SHORT}`, [RANDOM, SHORT]],
      [`password: ${RANDOM})${RANDOM.toLowerCase()}#x`, [RANDOM, RANDOM.toLowerCase()]],
      [`credentials: ${GITHUB}:${SHORT}`, [GITHUB, SHORT]],
      [`login: ${GITHUB}/${TYPED}`, [GITHUB, TYPED]],
      [`credentials: ${FAKE_TELEGRAM_TOKEN})${TYPED}`, [FAKE_TELEGRAM_TOKEN, TYPED]],
      [`TOKEN="${GITHUB}|${TYPED}~${TYPED}"`, [GITHUB, TYPED]],
      [`https://user:${SHORT}@h.example ${GITHUB}`, [SHORT, GITHUB]],
    ];
    for (const [line, secrets] of cases) for (const [, opts] of OPTION_SETS.slice(1)) {
      const { text } = redactFindings(line, opts);
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
  });

  test('the password of a pair whose user is a marker or a token is claimed, and only there', () => {
    const passwords = [['Pass', '99!'], ['Secret', '2026'], ['myverylong', 'password2026'], ['hunt', 'er2']].map((parts) => parts.join(''));
    for (const [, opts] of OPTION_SETS.slice(1)) for (const user of [...RULES.map((rule) => stored(rule)), FAKE_TELEGRAM_TOKEN, GITHUB]) for (const label of ['credentials', 'login', 'password']) for (const between of [':', '/']) for (const password of passwords) {
      if (user === FAKE_TELEGRAM_TOKEN && between === '/' && label !== 'password') continue; // the token's own colon ends this pair
      const word = password.replace(/!$/, '');
      const { text } = redactFindings(`${label}: ${user}${between}${password}`, opts);
      expect({ user, password, text: text.includes(word) }).toEqual({ user, password, text: false });
      if (user.startsWith('<')) expect(text).toStartWith(`${label}: ${user}${between}`);
    }
    const prose = `The page ${passwords[2]} and /sendMessage stay.`;
    expect(redactFindings(`login: ${FAKE_TELEGRAM_TOKEN}:${passwords[2]}\ncredentials: ${FAKE_TELEGRAM_TOKEN}/sendMessage\n${prose}`, BROAD).text).toEndWith(prose);
  });

  test('both halves of an id and secret pair the label names are claimed, whatever the secret holds', () => {
    const ids = [['AKIA', 'Q7RZ00X3M9P2K4W8'].join(''), ['AC', '0123456789abcdef'.repeat(2)].join(''), GITHUB, FAKE_TELEGRAM_TOKEN];
    const uuid = ['3f2b8c1e', '9a4d', '4e21', '8b7c', '5d6e7f8a9b0c'].join('-');
    const secrets = [['My', 'Pass@2026!'], ['Admin', 'Pass99!'], ['mysecret', 'pass2026'], [uuid], ['a#b?c=d', '&e77Z']].map((parts) => parts.join(''));
    for (const [, opts] of OPTION_SETS.slice(1)) for (const id of [...ids, ...RULES.map((rule) => stored(rule))]) for (const secret of secrets) {
      for (const pair of [`${id}:${secret}`, `${id}|${secret}`, `${secret}:${id}`]) for (const [head, tail] of [['{"api_key":"', '"}'], ['export AUTH_TOKEN="', '"'], ...(opts.transcriptRules ? [['Cookie: auth=', '']] : [])] as const) {
        if (head.startsWith('Cookie') && pair.startsWith('<')) continue; // a cookie value that opens with `<` is a placeholder
        const { text } = redactFindings(`${head}${pair}${tail}\n${secret} stays`, opts);
        expect(text.split('\n')[0]).not.toContain(secret);
        expect(text).toEndWith(`${tail}\n${secret} stays`);
        if (id.startsWith('<')) expect(text).toContain(id);
      }
    }
    for (const plain of [':8443', ':8443/health', ':status']) expect(redactFindings(`TOKEN="${FAKE_TELEGRAM_TOKEN}${plain}"`, BROAD).text).toBe(`TOKEN="<REDACTED:telegram_bot_token>${plain}"`);
  });

  test('text right after a marker is read as it is after any other character', () => {
    for (const rule of RULES) {
      const [marker, body] = [stored(rule), ['AbstractBeanFactory', 'ClassNameProvide'].join('')];
      for (const plain of ['Basic AuthenticationMode', `bot12345:${body}`]) expect(redactFindings(`${marker}${plain}`).text).toBe(`${marker}${plain}`);
      expect(redactFindings(`${marker}password: ${SHORT}`, BROAD).text).toBe(`${marker}password: <REDACTED:labeled_credential>`);
      expect(redactFindings(`${marker}TOKEN=${RANDOM}\nRepeat: ${RANDOM}`, BROAD).text).toBe(`${marker}TOKEN=<REDACTED:high_entropy_assignment>\nRepeat: <REDACTED:high_entropy_assignment>`);
      const url = `token="https://cdn.example.com/assets/${RANDOM}/${marker}"`;
      expect(redactFindings(url, BROAD).text).toBe(url);
    }
  });

  test('the word a label names after a token or marker is claimed only there, however it is spaced or quoted', () => {
    const words = [['Release', '2027'], ['May', '4']].map((parts) => parts.join(''));
    for (const [, opts] of OPTION_SETS.slice(1)) for (const user of [FAKE_TELEGRAM_TOKEN, stored('jwt')]) for (const word of words) for (const [between, end] of [[' / ', ''], [':"', '"'], [' / "', '"'], [':', '']] as const) {
      const text = `login: ${user}${between}${word}${end}\nReference ${word} end.`;
      const { claimed, echoValues } = planRedaction(text, opts);
      // A spaced or quoted word after a bot token is not read as its password, on master either.
      const kept = user === FAKE_TELEGRAM_TOKEN && between !== ':';
      expect(redactFindings(text, opts).text).toBe(`login: ${user.startsWith('<') ? user : '<REDACTED:telegram_bot_token>'}${between}${kept ? word : '<REDACTED:labeled_credential>'}${end}\nReference ${word} end.`);
      expect(claimed.filter((claim) => claim.pattern === 'labeled_credential' && !claim.hereOnly)).toEqual([]);
      expect(echoValues.has(word)).toBe(false);
    }
  });

  test('the secret of an unquoted or Bearer id and secret pair is claimed when the id is a key or a marker', () => {
    const ids = [['AKIA', 'Q7RZ00X3M9P2K4W8'].join(''), ['AC', '0123456789abcdef'.repeat(2)].join(''), GITHUB, stored('twilio')];
    for (const [lane, opts] of OPTION_SETS) for (const id of ids) for (const head of ['Authorization: Bearer ', ...(opts.highEntropy ? ['API_KEY='] : [])]) {
      const plan = redactFindings(`${head}${id}:${RANDOM}\nCopy ${RANDOM}\nThen ${id}:8443/health`, opts);
      expect({ lane, head, leaked: JSON.stringify(plan).includes(RANDOM) }).toEqual({ lane, head, leaked: false });
      expect(plan.text).toEndWith(':8443/health');
      if (id.startsWith('<')) expect(plan.text).toStartWith(`${head}${id}:<REDACTED:`);
    }
    const slashes = ['wJalrXUtn', 'FEMI/K7MDENG/bPxRfiCYq8zT4kLm2'].join('');
    for (const secret of [RANDOM, slashes]) for (const between of ['/', ':', '|', ';', ',', '~', '']) {
      const marker = stored('aws_access_key'), { text } = redactFindings(`API_KEY="${marker}${between}${secret}"\nexport A_SECRET=${marker}${/[;|,]/.test(between) ? '/' : between}${secret}`, BROAD);
      expect(text).not.toContain(secret.slice(-10));
      expect(text.split(marker)).toHaveLength(3);
    }
    for (const rest of [':error_invalid_token_401', '/archive:v2/list', ':8443/health', ':2026-01-03T10:11:12Z']) expect(redactFindings(`Bearer ${FAKE_TELEGRAM_TOKEN}${rest}`).text).toBe(`Bearer <REDACTED:telegram_bot_token>${rest}`);
  });

  test('a header with a bot token of any id length, spacing or path keeps its path', () => {
    const body = FAKE_TELEGRAM_TOKEN.split(':')[1]!;
    for (const [lane, opts] of OPTION_SETS) for (const id of ['12345', '9292413971', '9292413971234', '9292413971234567']) for (const space of [' ', ' '.repeat(10)]) for (const path of ['/archive/4b23d507ced3b1ff', '/reads/sequence-2d49ee861b5d8fca.parquet', `/${RANDOM}`]) {
      expect({ lane, text: redactFindings(`Authorization: Bearer${space}${id}:${body}${path}`, opts).text }).toEqual({ lane, text: `Authorization: Bearer${space}<REDACTED:telegram_bot_token>${path}` });
    }
  });

  test('a table cell and a cookie keep nothing of a password beside a token or a marker', () => {
    const lane = OPTION_SETS[2]![1], word = ['River', 'Stone'].join('');
    for (const cell of [`${RANDOM}:${FAKE_TELEGRAM_TOKEN}`, `${RANDOM}${stored('bearer')}`, `${stored('bearer')}${RANDOM}`]) {
      const { text } = redactFindings(`| name | password |\n| --- | --- |\n| app | ${cell} |`, lane);
      expect(text).not.toContain(RANDOM);
      if (cell.includes('<')) expect(text).toContain(stored('bearer'));
    }
    for (const value of [`${GITHUB}:${word}`, `${GITHUB}~Mix42`]) for (const more of ['', `; more=${stored('bearer')}`]) {
      expect(redactFindings(`Cookie: auth=${value}${more}`, lane).text).not.toMatch(/RiverStone|Mix42/);
    }
  });

  test('long punctuation runs beside a claim take linear time', () => {
    const run = (n: number) => { const start = performance.now(); redactFindings(`Bearer ${GITHUB}/Zy${'+'.repeat(n)}1x TOKEN="${stored('jwt')}${'+'.repeat(n)}1x"`, BROAD); return performance.now() - start; };
    run(1_000);
    expect(run(200_000)).toBeLessThan(1_000);
  });

  test('a base64 secret with slashes after a claimed id is claimed whole', () => {
    const secret = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYq8zT4kLm2'].join('/');
    for (const [, opts] of OPTION_SETS.slice(1)) for (const user of [stored('aws_access_key'), stored('github_token'), stored('telegram_bot_token'), FAKE_TELEGRAM_TOKEN, GITHUB]) {
      for (const between of ['/', ':', '|']) {
        const { text } = redactFindings(`API_KEY="${user}${between}${secret}"`, opts);
        for (const part of secret.split('/')) expect(text).not.toContain(part);
      }
    }
  });

  test('a value equal to a marker id, or its hex, is searched for everywhere but inside a marker', () => {
    for (const id of [['ss', '0123456789ab'].join('_'), ['0123456', '789ab'].join('')]) {
      const { text } = redactFindings(`api_key="${id}"\nBearer ${stored('bearer')} then ${id}.`, BROAD);
      expect(text).toEndWith(`Bearer ${stored('bearer')} then <REDACTED:high_entropy_assignment>.`);
      const known = new Map([[id, 'high_entropy_assignment']]), copy = `${stored('bearer')} ${id}`;
      expect(copySpans(copy, [], known).map(({ start, end }) => copy.slice(start, end))).toEqual([id]);
    }
  });

  test('the path after a bot token or its marker stays: any in a URL or a Bearer header, names and files in an assignment', () => {
    const names = ['/album/report_2a91d507ced3b1ff.avif', '/DownloadZIPArchive2027', '/getHTTPResponse2027', '%2FgetHTTPResponse2027', '%2Fphotos%2Ffile_2a91d507ced3b1ff.avif'];
    const paths = [...names, '/documents/4b23d507ced3b1ff', `/${RANDOM}`];
    for (const [, opts] of OPTION_SETS) for (const token of [FAKE_TELEGRAM_TOKEN, stored('telegram_bot_token')]) for (const [heads, after] of [[['TOKEN=', 'TOKEN="'], names], [['Bearer ', 'https://api.example/bot', 'next=https%3A%2F%2Fapi.example%2Fbot'], paths]] as const) for (const head of heads) for (const path of after) {
      const { text } = redactFindings(`${head}${token}${path}`, opts);
      expect(text).toEndWith(`>${path}`);
      expect(text).toStartWith(`${head}<REDACTED:telegram_bot_token`);
    }
    const { text } = redactFindings(`https://api.example/bot${FAKE_TELEGRAM_TOKEN}/setWebhook?secret_token=${RANDOM}&x=1`, BROAD);
    expect(text).toBe('https://api.example/bot<REDACTED:telegram_bot_token>/setWebhook?secret_token=<REDACTED:high_entropy_assignment>&x=1');
  });

  test('text left over beside a credential is not searched for elsewhere', () => {
    for (const [, opts] of OPTION_SETS) for (const token of [FAKE_TELEGRAM_TOKEN, GITHUB, stored('telegram_bot_token')]) for (const after of [...ORDINARY.filter((text) => text.length > 7), `/${RANDOM}`, `/${TYPED}`]) {
      const prose = `Read ${ORDINARY.join(' ')} ${RANDOM} ${TYPED} first.`;
      const { text } = redactFindings(`Bearer ${token}${after}\nTOKEN=${token}${after}\n${prose}`, opts);
      if (!token.startsWith('<')) expect(text).not.toContain(token);
      expect(text.endsWith(`\n${prose}`)).toBe(true);
    }
  });

  test('a password beside another claim is marked as valid only where it stands', () => {
    const { claimed, echoValues } = planRedaction(`password: ${RANDOM})${SHORT}`, BROAD);
    expect(claimed.map((claim) => claim.hereOnly === true)).toEqual([false, true]);
    expect([...echoValues.keys()]).toEqual([RANDOM]);
  });
});
