/**
 * #13182: what the scanner does with text beside a redaction marker or beside a credential another rule claimed.
 *
 * Pinned here: a store-backed marker is never changed (`gbrain secrets restore` finds an original by it), ordinary
 * text beside one or beside a bot token stays, a password or token written directly against one is still claimed,
 * and only a whole credential is searched for elsewhere. Every credential is synthetic and assembled at runtime.
 */
import { describe, expect, test } from 'bun:test';
import { TRANSCRIPT_LANE_SCAN_OPTS, planRedaction, redactFindings, type ScanOpts } from '../src/core/secret-scan.ts';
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
const ORDINARY = ['', '/', '.', ',', '/api/v1/users/profile', '/sendMessage', '/getFile?chat_id=1234567890', ':error_invalid_token_401', '.example.com/v1/health', '@db1.example.com/prod2', '"}', ' and more'];

describe('#13182 a store-backed marker and the ordinary text beside it stay', () => {
  for (const rule of RULES) {
    test(rule, () => {
      for (const [lane, opts] of OPTION_SETS) for (const head of HEADS) for (const after of ORDINARY) {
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
      for (const line of [`TOKEN="${stored(rule)}${secret}"`, `TOKEN="${stored(rule)}/${secret}"`, `TOKEN=${RANDOM}${stored(rule)}`, `password: ${stored(rule)}${secret}`]) {
        const { text } = redactFindings(line, opts);
        for (const value of [secret, RANDOM]) expect(text).not.toContain(value);
        expect(text).toContain(stored(rule));
      }
    }
  });
});

describe('#13182 text beside a claimed credential', () => {
  test('ordinary text after a bot token stays in every lane', () => {
    for (const [lane, opts] of OPTION_SETS) for (const head of HEADS) for (const after of ORDINARY) {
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

  test('text left over beside a credential is not searched for elsewhere', () => {
    for (const [, opts] of OPTION_SETS) for (const token of [FAKE_TELEGRAM_TOKEN, GITHUB]) for (const after of ORDINARY.filter((text) => text.length > 7)) {
      const prose = `Read ${ORDINARY.join(' ')} first.`;
      const { text } = redactFindings(`Bearer ${token}${after}\nTOKEN=${token}${after}\n${prose}`, opts);
      expect(text).not.toContain(token);
      expect(text.endsWith(`\n${prose}`)).toBe(true);
    }
  });

  test('a short password beside another claim is marked as valid only where it stands', () => {
    const { claimed, echoValues } = planRedaction(`password: ${RANDOM})${SHORT}`, BROAD);
    expect(claimed.map((claim) => claim.hereOnly === true)).toEqual([false, true]);
    expect([...echoValues.keys()]).toEqual([RANDOM]);
  });
});
