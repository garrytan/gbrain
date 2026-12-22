/**
 * #13182: no rule claimed a Telegram bot token (`<bot id>:<35 characters>`),
 * and the broad rules skipped it because their value classes stop at `:`.
 *
 * Pinned here: the `telegram_bot_token` rule in every form a token is pasted
 * in (bare, assigned, JSON, Bearer, the `/bot<token>` API URL, escaped and
 * percent-encoded), the colon-carrying `<id>:<secret>` values the `Bearer`
 * and assignment rules now claim whole, and the text that must stay intact
 * (timestamps, ports, URLs, ARNs, cache keys, slugs, code, prose).
 *
 * Every token is synthetic and assembled at runtime.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { NAMED_SECRET_RULES, TRANSCRIPT_LANE_SCAN_OPTS, redactFindings, scanText, type ScanOpts } from '../src/core/secret-scan.ts';
import { resolveSecretRules } from '../src/core/secret-spans.ts';
import { FAKE_TELEGRAM_TOKEN, TELEGRAM_RULE, telegramBody, telegramToken } from './helpers/telegram-tokens.ts';
import { cpuMs } from './helpers/cpu-time.ts';

/** `n` fixed hex digits, always with letters and digits. */
const hex = (n: number) => createHash('sha256').update(`acme-example-${n}`).digest('hex').slice(0, n);
/** `n` fixed letters and digits in both cases: a random draw now and then reads as words, which the scanner leaves alone. */
const opaque = (n: number) => createHash('sha512').update(`acme-example-${n}`).digest('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const BROAD: ScanOpts = { highEntropy: true, labeledCredentials: true };
const OPTION_SETS: Array<[string, ScanOpts]> = [['default', {}], ['broad', BROAD], ['transcript lane', TRANSCRIPT_LANE_SCAN_OPTS]];
const API = ['https:', '', 'api.telegram.org', ''].join('/');
const M = (rule: string) => `<REDACTED:${rule}>`;
const patterns = (text: string, opts: ScanOpts = {}) => scanText(text, opts).map((f) => f.pattern);

/** Each form a token reaches a transcript in, as [name, text before, text after]. */
const FORMS: ReadonlyArray<readonly [string, string, string]> = [
  ['bare', '', ''],
  ['in a sentence', 'here is the bot token ', ', keep it safe.'],
  ['env assignment', 'TELEGRAM_BOT_TOKEN=', ''],
  ['yaml', 'token: ', ''],
  ['Bearer', 'Authorization: Bearer ', ''],
  ['camelCase JSON', '{"botToken":"', '"}'],
  ['snake_case JSON', '{"bot_token": "', '"}'],
  ['JSON inside a JSON string', '{"out":"{\\"botToken\\":\\"', '\\"}"}'],
  ['after an escaped newline', '{"out":"token\\n', '\\nok"}'],
  ['API URL', `curl ${API}bot`, '/getMe'],
  ['file URL', `${API}file/bot`, '/photos/file_0.jpg'],
  ['self-hosted API URL', 'http://localhost:8081/bot', '/getUpdates?offset=1'],
  ['JSON-escaped API URL', '{"url":"https:\\/\\/api.telegram.org\\/bot', '\\/getMe"}'],
  ['percent-encoded API URL', 'next=https%3A%2F%2Fapi.telegram.org%2Fbot', '%2FgetMe'],
  ['bot prefix without a slash', 'the path is bot', '/getMe'],
  ['query parameter', 'https://hooks.example/tg?token=', '&chat=42'],
  ['Markdown code span', 'use `', '` here'],
  ['chat id beside it', 'chat -1001234567890, bot ', ' ok'],
];

describe('#13182 telegram_bot_token', () => {
  for (const [name, before, after] of FORMS) {
    test(`${name}: one finding in every lane, the token redacted and the text around it kept`, () => {
      for (const [lane, opts] of OPTION_SETS) {
        const token = telegramToken();
        const line = `${before}${token}${after}`;
        const findings = scanText(line, opts);
        expect({ lane, found: findings.map((f) => f.pattern) }).toEqual({ lane, found: [TELEGRAM_RULE] });
        expect(JSON.stringify(findings)).not.toContain(token);
        expect(redactFindings(line, opts).text).toBe(`${before}${M(TELEGRAM_RULE)}${after}`);
      }
    });
  }

  test('a percent-encoded colon is the same token', () => {
    const line = `${API}bot${telegramToken().replace(':', '%3A')}/getMe`;
    expect(patterns(line)).toEqual([TELEGRAM_RULE]);
    expect(redactFindings(line).text).toBe(`${API}bot${M(TELEGRAM_RULE)}/getMe`);
  });

  test('2000 random tokens: none missed, bot ids of 5 to 16 digits', () => {
    const missed = Array.from({ length: 2000 }, (_, i) => telegramToken('1234567890123456'.slice(0, 5 + (i % 12))))
      .filter((token) => patterns(`x ${token} y`).join() !== TELEGRAM_RULE);
    expect(missed).toEqual([]);
  });

  test('a copy glued to a word is scrubbed as an echo of the claimed one', () => {
    const token = telegramToken();
    expect(redactFindings(`${token}\nsaved as token_${token}`).text).toBe(`${M(TELEGRAM_RULE)}\nsaved as token_${M(TELEGRAM_RULE)}`);
  });

  test('two tokens on one line are two findings', () => {
    expect(patterns(`old ${telegramToken()} new ${telegramToken('55555')}`)).toEqual([TELEGRAM_RULE, TELEGRAM_RULE]);
  });

  test('it is a named rule: the default of `repair secret-spans`, and allowable by rule', () => {
    expect(NAMED_SECRET_RULES).toContain(TELEGRAM_RULE);
    expect(resolveSecretRules().rules).toContain(TELEGRAM_RULE);
  });

  test('near misses fire no rule in any lane', () => {
    const body = telegramBody();
    const misses = [
      telegramToken('1234567890', body.slice(0, 34)),
      telegramToken('1234567890', `${body}x`),
      telegramToken('1234', body),
      telegramToken('12345678901234567', body),
      telegramToken('1234567890', `B${body.slice(1)}`),
      `x${telegramToken('1234567890', body)}`,
      `robot${telegramToken('1234567890', body)}`,
      ['1234567890', body].join(': '),
    ];
    for (const miss of misses) for (const [lane, opts] of OPTION_SETS) expect({ lane, miss, found: patterns(`see ${miss} end`, opts) }).toEqual({ lane, miss, found: [] });
  });

  test('an identifier or a slug of the same length after a number is not a token', () => {
    const pad = (s: string, fill: string) => s.padEnd(35, fill).slice(0, 35);
    const lookalikes = [
      `src/app.ts:12345:${pad('AbstractBeanFactoryClassNameProvider', 'x')}`,
      `12345:${pad('A_LONG_CONSTANT_NAME_IN_THE_SOURCE_X', 'X')}`,
      `10234:${pad('Add-support-for-longer-branch-names-x', 'x')}`,
      `10234:${pad('Add_Support_For_Webhook_Retries_V2_ab', 'b')}`,
      `arn:aws:sns:us-east-1:123456789012:${pad('AppStack-AlarmTopicD01E77F9-1A2bC3dE', 'x')}`,
    ];
    for (const line of lookalikes) for (const [lane, opts] of OPTION_SETS) expect({ lane, line, found: patterns(line, opts) }).toEqual({ lane, line, found: [] });
  });
});

describe('#13182 a credential value that carries a colon', () => {
  const uuid = () => [hex(8), hex(4), hex(4), hex(4), hex(12)].join('-');

  test('Bearer <id>:<secret> is claimed whole, whatever the length of the id', () => {
    for (const id of ['alice-example', 'key12', opaque(24), uuid()]) {
      const value = [id, opaque(32)].join(':');
      for (const [lane, opts] of OPTION_SETS) {
        const line = `curl -H "Authorization: Bearer ${value}" -X POST`;
        expect({ lane, id, found: patterns(line, opts) }).toEqual({ lane, id, found: ['bearer'] });
        expect(redactFindings(line, opts).text).toBe(`curl -H "Authorization: Bearer ${M('bearer')}" -X POST`);
      }
    }
    const value = [uuid(), hex(32)].join(':');
    expect(redactFindings(`{"h":"x\\nBearer ${value}\\ny"}`).text).toBe(`{"h":"x\\nBearer ${M('bearer')}\\ny"}`);
    expect(redactFindings(`Bearer ${value}\nused ${value} again`).text).toBe(`Bearer ${M('bearer')}\nused ${M('bearer')} again`);
  });

  test('sentence punctuation stays outside a Bearer <id>:<secret>, so previews and bare copies never show it', () => {
    const value = ['key12', 'xy95q7ab' + 'CXLMNi12t7QR'].join(':');
    for (const end of ['.', '...']) for (const [lane, opts] of OPTION_SETS) {
      const line = `Bearer ${value}${end} Copy ${value}`;
      expect({ lane, preview: JSON.stringify(scanText(line, opts)).includes(value) }).toEqual({ lane, preview: false });
      expect(redactFindings(line, opts).text).toBe(`Bearer ${M('bearer')}${end} Copy ${M('bearer')}`);
    }
    expect(redactFindings(`Authorization: Bearer ${FAKE_TELEGRAM_TOKEN}. Done.`).text).toBe(`Authorization: Bearer ${M(TELEGRAM_RULE)}. Done.`);
  });

  test('an unquoted KEY=<id>:<secret> is claimed whole, not only up to the colon', () => {
    for (const value of [[uuid(), hex(32)].join(':'), [opaque(6), opaque(22)].join('.') + ':' + opaque(43), ['key12', opaque(32)].join(':')]) {
      for (const [before, after] of [['FAL_KEY=', ''], ['api_key: ', ''], ['export ABLY_API_KEY=', ' && run'], ['?api_key=', '&x=1'], ['TOKEN=', '. Then retry']] as const) {
        const line = `${before}${value}${after}`;
        expect({ line, found: patterns(line, BROAD) }).toEqual({ line, found: ['high_entropy_assignment'] });
        expect(redactFindings(line, BROAD).text).toBe(`${before}${M('high_entropy_assignment')}${after}`);
      }
    }
  });

  test('quoted, labeled and next-line values with a colon were and stay claimed', () => {
    const value = [opaque(20), opaque(32)].join(':');
    expect(redactFindings(`{"api_key":"${value}"}`, BROAD).text).toBe(`{"api_key":"${M('high_entropy_assignment')}"}`);
    expect(redactFindings(`password: ${value}`, { labeledCredentials: true }).text).toBe(`password: ${M('labeled_credential')}`);
    expect(redactFindings(`here is my API key:\n${value}`, TRANSCRIPT_LANE_SCAN_OPTS).text).toBe(`here is my API key:\n${M('labeled_credential')}`);
  });
});

describe('#13182 colons in ordinary text stay intact', () => {
  const sha = createHash('sha256').update('acme-example').digest('hex');
  const id = [sha.slice(0, 8), '4b5a', '4968', '8776', sha.slice(-12)].join('-');
  const CLEAN = [
    'the deploy ran at 2026-12-22T07:12:55Z and again at 07:12:55.123456',
    'token_expires_at: 2026-12-22T07:12:55Z',
    'token_refreshed=2026-12-22T07:12:55.123456789+00:00',
    'access_token_ttl: 3600:86400',
    'listening on http://127.0.0.1:18789/api/v1/webhooks/telegram and localhost:5432',
    'token_endpoint: https://auth.example.com:8443/oauth2/v2.0/token',
    'token_url' + '=http://localhost:8080/realms/acme2/protocol/openid-connect/token',
    'api_key_host' + '=registry2:5000/acme/app-v2.14.3-build20261222',
    'image_key' + '=ghcr.io/acme/app:v1.2.3-20261222abcdef0123',
    'cache_key' + '=session:' + id,
    'cache_key' + '=user42:' + id,
    'cache_key' + ': user:12345:profile_v2:en-US',
    'partition_key' + '=tenant42:region:us-east-1:shard0017',
    'integrity_key' + '=sha256:' + sha,
    'role_key' + ': arn:aws:iam::123456789012:role/acme-deploy-role-2026',
    'key_urn=urn:ietf:params:oauth:grant-type:jwt-bearer2',
    'secret_ref: vault2:secret/data/myapp2/config',
    'Bearer tokens: see RFC6750:section-2.1-authorization-header2 for the format',
    'Bearer https://docs.example.com/auth/v2/tokens-and-scopes-2026',
    'Bearer localhost:8080/api/v1/items/a1b2c3d4e5f6',
    'WWW-Authenticate: Bearer error:invalid_token_description_2026',
    'the bearer rfc6750:section-2.1-authorization-header2 text',
    'Genesis 12:3 and ratio 16:9, score 101:99, at 10:30:45',
    'src/core/secret-scan.ts:12345:const value = tokenFor(id)',
    'the bot (@acme_example_bot) has id 1234567890: AAA batteries included',
    'token: string; botToken: TelegramToken; const token2: Record<string, number> = {}',
    'API_KEY=$KEY_ID_1:$KEY_SECRET_2_FROM_VAULT',
    `token: ${M('openai')} and api_key=${M('high_entropy_assignment:ss_0123456789ab')}`,
    'token_seen=user42:20261222T071255Z and key_at: user42:2026-12-22T0712Z',
    'token_ref=vault2://a1b2c3d4e5f6g7h8',
    'mac 00:1A:2b:3C:4d:5E ipv6 2001:db8:85a3::8a2e:370:7334 port 65535:Alpha',
  ];
  for (const line of CLEAN) {
    test(line.slice(0, 70), () => {
      for (const [lane, opts] of OPTION_SETS) {
        expect({ lane, found: patterns(line, opts) }).toEqual({ lane, found: [] });
        expect(redactFindings(line, opts).text).toBe(line);
      }
    });
  }
});

describe('#13182 a store-backed marker is a fixed point', () => {
  test('`repair secret-spans` markers of rules named like an assignment key read clean in every lane', () => {
    const keyLike = NAMED_SECRET_RULES.filter((rule) => /(?:token|key|pat)$/.test(rule));
    expect(keyLike).toContain(TELEGRAM_RULE);
    for (const rule of keyLike) {
      const marker = M(`${rule}:ss_0123456789ab`);
      for (const line of [`the key is ${marker}.`, `credentials: ${marker}`, `login: ${marker}`, `next=${encodeURIComponent(`${API}bot`)}${marker}%2FsendMessage%3Fchat_id%3D1234567890`, `${API}bot${marker}/sendMessage?chat_id=1234567890`, `TOKEN=${marker}`, `{"botToken":"${marker}"}`]) {
        for (const [lane, opts] of OPTION_SETS) {
          expect({ lane, line, found: patterns(line, opts) }).toEqual({ lane, line, found: [] });
          expect(redactFindings(line, opts).text).toBe(line);
        }
      }
    }
  });
});

describe('#13182 only the marker itself is exempt', () => {
  const id = ['ss', '0123456789ab'].join('_');
  const marker = M(['github_token', id].join(':'));
  const tail = `${id}>`;

  test('a credential glued to a store-backed marker is still found and scrubbed', () => {
    const glued = ['xy95q7ab', 'CXLMNi12t7QR'].join('');
    const phrase = ['Winter2026', '!!', 'Spring'].join('');
    for (const [before, secret] of [[marker, glued], ['API_' + 'KEY="' + `${marker}/`, glued], [marker, phrase], ['API_' + 'KEY=' + tail, glued], ['API_' + 'KEY="' + tail, glued]] as const) {
      const line = before + secret;
      expect({ line, found: patterns(line, BROAD) }).toEqual({ line, found: ['high_entropy_assignment'] });
      expect(redactFindings(line, TRANSCRIPT_LANE_SCAN_OPTS).text).not.toContain(secret);
    }
  });

  test('markers side by side and markup after a marker read clean', () => {
    for (const line of [`${marker}${marker}`, `<td>${marker}</td><td>next</td>`, `see ${marker}.`]) {
      for (const [lane, opts] of OPTION_SETS) expect({ lane, line, found: patterns(line, opts) }).toEqual({ lane, line, found: [] });
    }
  });
});

describe('#13182 the new shapes do bounded work per start', () => {
  const inputs: Array<[string, (n: number) => string]> = [
    ['digits and colons', (n) => '12345:A'.repeat(n)],
    ['near-token bodies', (n) => `12345:A${'a'.repeat(33)}! `.repeat(n / 5)],
    ['Bearer colon runs', (n) => 'Bearer a:b:c:d'.repeat(n / 2)],
    ['token colon runs', (n) => 'token:token1:'.repeat(n / 2)],
    ['token with dots', (n) => `token=key12:${'a1.'.repeat(n)}`],
  ];
  for (const [name, make] of inputs) {
    test(`${name}: 10x the input costs < 30x the time`, () => {
      const small = make(4_000), large = make(40_000);
      scanText(small, BROAD);
      const best = Math.min(...[0, 1, 2].map(() => {
        const t = cpuMs(() => { for (let k = 0; k < 50; k++) scanText(small, BROAD); }) / 50;
        return cpuMs(() => { for (let k = 0; k < 5; k++) scanText(large, BROAD); }) / 5 / Math.max(t, 0.02);
      }));
      expect(best).toBeLessThan(30);
    }, 60_000);
  }
});
