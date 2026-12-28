/**
 * #10896: password-manager share links carry their decryption key in the URL
 * #fragment. Every share link (1Password, Bitwarden Send, Proton Pass, Keeper
 * One-Time Share, Yopass) must be detected and have its decryption key
 * redacted across default scanning (push gate, write screening), transcript
 * import redaction (including bare cross-message echoes), transcripts
 * audit-secrets, repair secret-spans, and streaming scans — without false
 * positives on non-secret URLs, vault routes, or documentation placeholders.
 *
 * Every key is synthetic and generated at runtime from random bytes (CEO-10).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  NAMED_SECRET_RULES,
  redactFindings,
  scanText,
} from '../src/core/secret-scan.ts';
import { STREAM_SCAN_OVERLAP_CHARS, scanTextStream } from '../src/core/secret-scan-stream.ts';
import { redactFields, residualMatches, resolveSecretRules } from '../src/core/secret-spans.ts';
import { redactSession } from '../src/core/transcripts/render.ts';
import {
  TRANSCRIPT_SECRET_AUDIT_VERSION,
  auditTranscriptSecrets,
  saveTranscriptSecretAudit,
} from '../src/core/transcripts/secret-audit.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import { transcriptSecretExposureCheck } from '../src/commands/doctor/checks/transcript-secrets.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const RULE = 'password_manager_share_link';
const REDACTED = `<REDACTED:${RULE}>`;

/** Synthetic base64url token with mixed case and digits (never a real credential). */
function randKey(n: number): string {
  const bytes = randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += B64U[bytes[i]! & 63]!;
  // Guarantee mixed classes + high entropy regardless of RNG draw (deterministic CI).
  return 'A9z' + out.slice(3);
}

function randId(n: number): string {
  const bytes = randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += B64U[bytes[i]! & 63]!;
  return out;
}

describe('password_manager_share_link: positive detection across providers and host variants', () => {
  test('is registered in NAMED_SECRET_RULES and default repair secret-spans rules', () => {
    expect(NAMED_SECRET_RULES).toContain(RULE);
    expect(resolveSecretRules().rules).toContain(RULE);
  });

  test('1Password share links (.com, .ca, .eu; /s#, /s/<id>#, /s/#, :443, query, http, scheme-less, uppercase)', () => {
    const cases: Array<[string, string]> = [];
    for (const tld of ['com', 'ca', 'eu']) {
      const k1 = randKey(43);
      cases.push([`https://share.1password.${tld}/s#${k1}`, k1]);
      const k2 = randKey(43);
      cases.push([`https://share.1password.${tld}/s/${randId(8)}#${k2}`, k2]);
    }
    const kSlash = randKey(43);
    cases.push([`https://share.1password.com/s/#${kSlash}`, kSlash]);
    const kSubSlash = randKey(43);
    cases.push([`https://share.1password.com/s/${randId(8)}/#${kSubSlash}`, kSubSlash]);
    const kPort = randKey(43);
    cases.push([`https://share.1password.com:443/s#${kPort}`, kPort]);
    const kQuery = randKey(43);
    cases.push([`https://share.1password.com/s?lang=en#${kQuery}`, kQuery]);
    const kHttp = randKey(43);
    cases.push([`http://share.1password.com/s#${kHttp}`, kHttp]);
    const kBare = randKey(43);
    cases.push([`share.1password.com/s#${kBare}`, kBare]);
    const kUpper = randKey(43);
    cases.push([`HTTPS://SHARE.1PASSWORD.COM/S#${kUpper}`, kUpper]);
    const kPadded = randKey(42) + '=';
    cases.push([`https://share.1password.com/s#${kPadded}`, kPadded]);

    for (const [url, key] of cases) {
      const line = `here: ${url} thanks`;
      const findings = scanText(line);
      expect({ url, patterns: findings.map((f) => f.pattern) }).toEqual({ url, patterns: [RULE] });
      expect(findings[0]!.redactedPreview).not.toContain(key);
      const { text } = redactFindings(line);
      expect(text).not.toContain(key);
      expect(text).toBe(`here: ${url.replace(key, REDACTED)} thanks`);
    }
  });

  test('Bitwarden Send links (send.bitwarden.{com,eu} and vault.bitwarden.{com,eu})', () => {
    const cases: Array<[string, string]> = [
      [`https://send.bitwarden.com/#${randId(22)}/`, randKey(22)],
      [`https://send.bitwarden.com/#/${randId(22)}/`, randKey(22)],
      [`https://send.bitwarden.com/#/send/${randId(22)}/`, randKey(22)],
      [`https://send.bitwarden.eu/#${randId(22)}/`, randKey(22)],
      [`https://send.bitwarden.eu/#/send/${randId(22)}/`, randKey(22)],
      [`https://vault.bitwarden.com/#/send/${randId(22)}/`, randKey(22)],
      [`https://vault.bitwarden.eu/#/send/${randId(22)}/`, randKey(22)],
      [`https://vault.bitwarden.eu:443/#/send/${randId(22)}/`, randKey(22)],
      [`send.bitwarden.com/#${randId(22)}/`, randKey(22)],
    ];

    for (const [prefix, key] of cases) {
      const url = prefix + key;
      const findings = scanText(`see ${url}`);
      expect({ url, patterns: findings.map((f) => f.pattern) }).toEqual({ url, patterns: [RULE] });
      const { text } = redactFindings(`see ${url}`);
      expect(text).toBe(`see ${prefix}${REDACTED}`);
      expect(text).not.toContain(key);
    }
  });

  test('Proton Pass, Keeper One-Time Share, and Yopass share links', () => {
    const cases: Array<[string, string]> = [
      [`https://pass.proton.me/s/${randId(16)}#`, randKey(43)],
      [`https://pass.proton.me/s/${randId(16)}/#`, randKey(43)],
      [`https://pass.proton.me/secure-link/${randId(16)}#`, randKey(43)],
      [`https://pass.proton.me/secure-link/${randId(16)}/#`, randKey(43)],
      ['https://keepersecurity.com/vault/share#', randKey(43)],
      ['https://keepersecurity.com/vault/share/#', randKey(43)],
      ['https://www.keepersecurity.com:443/vault/share#', randKey(43)],
      ['https://keepersecurity.eu/vault/share#', randKey(43)],
      ['https://keepersecurity.com.au/vault/share#', randKey(43)],
      ['https://keepersecurity.jp/vault/share#', randKey(43)],
      ['https://keepersecurity.ca/vault/share#', randKey(43)],
      ['https://keepersecurity.us/vault/share#', randKey(43)],
      ['https://govcloud.keepersecurity.us/vault/share#', randKey(43)],
      [`https://yopass.se/#/s/${randId(36)}/`, randKey(22)],
      [`https://yopass.se/#/f/${randId(36)}/`, randKey(22)],
      [`https://share.yopass.se/#/s/${randId(36)}/`, randKey(22)],
    ];

    for (const [prefix, key] of cases) {
      const url = prefix + key;
      const findings = scanText(`open ${url}`);
      expect({ url, patterns: findings.map((f) => f.pattern) }).toEqual({ url, patterns: [RULE] });
      const { text } = redactFindings(`open ${url}`);
      expect(text).toBe(`open ${prefix}${REDACTED}`);
      expect(text).not.toContain(key);
    }
  });

  test('digitless random mixed-case base64url key (2.4% of real 22-char Bitwarden keys) is still caught', () => {
    const key = 'AbCdEfGhIjKlMnOpQrStUv';
    const url = `https://send.bitwarden.com/#${randId(22)}/${key}`;
    expect(scanText(url).map((f) => f.pattern)).toEqual([RULE]);
    expect(redactFindings(url).text).not.toContain(key);
  });
});

describe('password_manager_share_link: wrappers, escapes, multi-link lines, and overlap', () => {
  test('Markdown links, angle brackets, Slack links, and trailing punctuation preserve delimiters', () => {
    const k1 = randKey(43);
    const k2 = randKey(22);
    const id2 = randId(22);
    const k3 = randKey(43);
    const k4 = randKey(43);
    const input = [
      `[1Password secret](https://share.1password.com/s#${k1})`,
      `<https://send.bitwarden.com/#${id2}/${k2}>`,
      `<https://share.1password.eu/s#${k3}|Open item>`,
      `See https://share.1password.ca/s#${k4}.`,
    ].join('\n');
    const { text, redactions } = redactFindings(input);
    expect(redactions.map((r) => r.pattern)).toEqual([RULE, RULE, RULE, RULE]);
    expect(text).toBe([
      `[1Password secret](https://share.1password.com/s#${REDACTED})`,
      `<https://send.bitwarden.com/#${id2}/${REDACTED}>`,
      `<https://share.1password.eu/s#${REDACTED}|Open item>`,
      `See https://share.1password.ca/s#${REDACTED}.`,
    ].join('\n'));
  });

  test('JSON-escaped slashes and encoded boundaries (\\n, %22, =3D, ANSI color) are redacted', () => {
    const k1 = randKey(43);
    const k2 = randKey(22);
    const id2 = randId(22);
    const k3 = randKey(43);
    const k4 = randKey(43);
    const k5 = randKey(43);

    const jsonLine = `{"url":"https:\\/\\/vault.bitwarden.com\\/#\\/send\\/${id2}\\/${k2}"}`;
    expect(redactFindings(jsonLine).text).toBe(`{"url":"https:\\/\\/vault.bitwarden.com\\/#\\/send\\/${id2}\\/${REDACTED}"}`);

    expect(redactFindings(`"a\\nshare.1password.com/s#${k1}"`).text).toBe(`"a\\nshare.1password.com/s#${REDACTED}"`);
    expect(redactFindings(`a%22https://share.1password.com/s#${k3}%22`).text).toBe(`a%22https://share.1password.com/s#${REDACTED}%22`);
    expect(redactFindings(`href=3Dshare.1password.com/s#${k4}`).text).toBe(`href=3Dshare.1password.com/s#${REDACTED}`);
    expect(redactFindings(`\x1b[32mshare.1password.com/s#${k5}\x1b[0m`).text).toBe(`\x1b[32mshare.1password.com/s#${REDACTED}\x1b[0m`);
  });

  test('percent-encoded share links inside safelink/redirect wrappers (%2F, %23, %3A, %3F, %3D) are redacted', () => {
    const k1 = randKey(43);
    const k2 = randKey(22);
    const id2 = randId(22);
    const k3 = randKey(43);
    const id3 = randId(16);
    const k4 = randKey(43);
    const k5 = randKey(22);
    const id5 = randId(36);
    const k6 = randKey(42) + '%3D';
    const cases: Array<[string, string, string]> = [
      [
        `https://safelinks.acme-example.test/?u=https%3A%2F%2Fsend.bitwarden.com%2F%23${id2}%2F${k2}&data=05`,
        `https://safelinks.acme-example.test/?u=https%3A%2F%2Fsend.bitwarden.com%2F%23${id2}%2F${REDACTED}&data=05`,
        k2,
      ],
      [
        `https://redirect.acme-example.test/?target=https%3A%2F%2Fshare.1password.com%2Fs%3Flang%3Den%23${k1}&v=1`,
        `https://redirect.acme-example.test/?target=https%3A%2F%2Fshare.1password.com%2Fs%3Flang%3Den%23${REDACTED}&v=1`,
        k1,
      ],
      [
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fpass.proton.me%2Fsecure-link%2F${id3}%2F%23${k3}`,
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fpass.proton.me%2Fsecure-link%2F${id3}%2F%23${REDACTED}`,
        k3,
      ],
      [
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fkeepersecurity.com%2Fvault%2Fshare%23${k4}`,
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fkeepersecurity.com%2Fvault%2Fshare%23${REDACTED}`,
        k4,
      ],
      [
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fyopass.se%2F%23%2Fs%2F${id5}%2F${k5}`,
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fyopass.se%2F%23%2Fs%2F${id5}%2F${REDACTED}`,
        k5,
      ],
      [
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fshare.1password.com%2Fs%23${k6}&x=1`,
        `https://redirect.acme-example.test/?u=https%3A%2F%2Fshare.1password.com%2Fs%23${REDACTED}&x=1`,
        k6.slice(0, 42),
      ],
    ];

    for (const [input, expected, rawSecret] of cases) {
      const { text, redactions } = redactFindings(input);
      expect(redactions.map((r) => r.pattern)).toEqual([RULE]);
      expect(text).toBe(expected);
      expect(text).not.toContain(rawSecret);
    }
  });

  test('encoded multi-parameter inner query (%26) is redacted and raw outer & stops the encoded query', () => {
    const k1 = randKey(43);
    const k2 = randKey(43);
    const id1 = randId(16);
    const wrapped = `https://safelinks.acme-example.test/?u=https%3A%2F%2Fpass.proton.me%2Fs%2F${id1}%3Fa%3D1%26b%3D2%23${k1}&outer=1`;
    const { text, redactions } = redactFindings(wrapped);
    expect(redactions.map((r) => r.pattern)).toEqual([RULE]);
    expect(text).toBe(`https://safelinks.acme-example.test/?u=https%3A%2F%2Fpass.proton.me%2Fs%2F${id1}%3Fa%3D1%26b%3D2%23${REDACTED}&outer=1`);
    expect(text).not.toContain(k1);

    const outerFrag = `https://safelinks.acme-example.test/?url=https%3A%2F%2Fshare.1password.com%2Fs%3Fz&data=1#${k2}`;
    expect(scanText(outerFrag)).toEqual([]);
    expect(redactFindings(outerFrag).text).toBe(outerFrag);

    const lastParamOuterFrag = `https://docs.acme-example.test/?u=https%3A%2F%2Fshare.1password.com%2Fs%3Flang%3Den#DocumentationSection1234`;
    expect(scanText(lastParamOuterFrag)).toEqual([]);
    expect(redactFindings(lastParamOuterFrag).text).toBe(lastParamOuterFrag);

    const lastParamNoQueryOuterFrag = `https://docs.acme-example.test/?u=https%3A%2F%2Fshare.1password.com%2Fs#DocumentationSection1234`;
    expect(scanText(lastParamNoQueryOuterFrag)).toEqual([]);
  });

  test('finding preview scrubs a bare repeat of the share-link key on the same short line', () => {
    const k1 = randKey(43);
    const line = `https://share.1password.com/s#${k1} (key: ${k1})`;
    const findings = scanText(line);
    expect(findings.map((f) => f.pattern)).toEqual([RULE]);
    expect(findings[0]!.redactedPreview).not.toContain(k1);
    expect(findings[0]!.redactedPreview).toBe(`https://share.1password.com/s#${REDACTED} (key: ${REDACTED})`);

    const kPadBase = randKey(42);
    const padLine = `u=https%3A%2F%2Fshare.1password.com%2Fs%23${kPadBase}%3D bare=${kPadBase}=`;
    const padFindings = scanText(padLine);
    expect(padFindings.map((f) => f.pattern)).toEqual([RULE]);
    expect(padFindings[0]!.redactedPreview).not.toContain(kPadBase);

    const kOther = randKey(43);
    const longLine = `https://share.1password.com/s#${k1} ${'x'.repeat(240)} https://share.1password.com/s#${kOther} near=${k1} ${'y'.repeat(18)}${k1}`;
    const longFindings = scanText(longLine);
    expect(longFindings.map((f) => f.pattern)).toEqual([RULE, RULE]);
    for (const f of longFindings) {
      expect(f.redactedPreview).not.toContain(k1.slice(0, 12));
      expect(f.redactedPreview).not.toContain(k1.slice(-12));
      expect(f.redactedPreview).not.toContain(kOther.slice(0, 12));
    }
  });

  test('fragment keys longer than 512 characters are redacted completely with no leaked tail', () => {
    const longKey = randKey(600);
    const tail = longKey.slice(-64);
    const id = randId(22);
    const url = `https://send.bitwarden.com/#${id}/${longKey}`;
    const { text, redactions } = redactFindings(`link: ${url} done`);
    expect(redactions.map((r) => r.pattern)).toEqual([RULE]);
    expect(text).toBe(`link: https://send.bitwarden.com/#${id}/${REDACTED} done`);
    expect(text).not.toContain(tail);
    expect(text).not.toContain(longKey.slice(0, 32));
  });

  test('comma-joined and space-joined links on one line are all caught', () => {
    const k1 = randKey(43);
    const k2 = randKey(22);
    const id2 = randId(22);
    const line = `https://share.1password.com/s#${k1},https://send.bitwarden.com/#${id2}/${k2}`;
    const { text, redactions } = redactFindings(line);
    expect(redactions.map((r) => r.pattern)).toEqual([RULE, RULE]);
    expect(text).toBe(`https://share.1password.com/s#${REDACTED},https://send.bitwarden.com/#${id2}/${REDACTED}`);
  });

  test('URL carrying both userinfo password and share-link fragment key redacts both cleanly', () => {
    const pw = randKey(16);
    const key = randKey(43);
    const line = `https://alice-example:${pw}@share.1password.com/s#${key}`;
    const { text, redactions } = redactFindings(line);
    expect(redactions.map((r) => r.pattern).sort()).toEqual([RULE, 'url_credentials']);
    expect(text).not.toContain(pw);
    expect(text).not.toContain(key);
    expect(text).toBe(`<REDACTED:url_credentials>share.1password.com/s#${REDACTED}`);
  });
});

describe('password_manager_share_link: negatives and false-positive guards', () => {
  test('ordinary URLs on the same hosts without a secret fragment stay untouched', () => {
    const clean = [
      'https://share.1password.com',
      'https://share.1password.com/',
      'https://share.1password.com/s',
      'https://share.1password.eu/s/',
      'https://send.bitwarden.com/',
      'https://send.bitwarden.com/#' + randId(22),
      'https://vault.bitwarden.com/',
      'https://vault.bitwarden.com/#/login',
      'https://vault.bitwarden.com/#/vault',
      'https://vault.bitwarden.com/#/hint',
      'https://vault.bitwarden.com/#/recover-delete',
      'https://vault.bitwarden.com/#/settings/two-factor-authentication',
      'https://vault.bitwarden.com/#/organizations/550e8400-e29b-41d4-a716-446655440000',
      'https://vault.bitwarden.com/#/tools/password-health-report',
      'https://vault.bitwarden.com/#/send/create',
      'https://vault.bitwarden.com/#/send/550e8400-e29b-41d4-a716-446655440000',
      'https://pass.proton.me/',
      'https://pass.proton.me/u/0/vault',
      'https://keepersecurity.com/vault/share',
      'https://keepersecurity.com/vault/#login',
      'https://yopass.se/',
      'https://yopass.se/docs/api#encrypt-before-you-upload',
    ];
    for (const url of clean) {
      expect({ url, findings: scanText(url) }).toEqual({ url, findings: [] });
      expect(redactFindings(url, { highEntropy: true }).text).toBe(url);
    }
  });

  test('documentation placeholders and low-entropy masks on share hosts stay untouched', () => {
    const id = randId(22);
    const placeholders = [
      'https://share.1password.com/s#...',
      'https://share.1password.com/s#<key>',
      'https://share.1password.com/s#${SHARE_KEY}',
      'https://share.1password.com/s#***',
      'https://share.1password.com/s#short',
      'https://share.1password.com/s#encryption_key',
      'https://share.1password.com/s#your-share-key-goes-here',
      'https://share.1password.com/s#YOUR_ENCRYPTION_KEY_HERE',
      'https://share.1password.com/s#getting-started-with-sharing',
      'https://share.1password.com/s#xxxxxxxxxxxxxxxxxxxxxxxx',
      'https://share.1password.com/s#AAAAAAAAAAAAAAAAAAAAAAAA',
      'https://share.1password.com/s#000000000000000000000000',
      'https://share.1password.com/s#AbAbAbAbAbAbAbAbAbAbAbAb',
      `https://send.bitwarden.com/#${id}/your-encryption-key-here`,
      `https://vault.bitwarden.com/#/send/${id}/encryption_key`,
      `https://pass.proton.me/s/RANDOM_TOKEN#link_key`,
    ];
    for (const url of placeholders) {
      expect({ url, findings: scanText(url) }).toEqual({ url, findings: [] });
      expect(redactFindings(url).text).toBe(url);
    }
  });

  test('unrelated hosts and subdomain/suffix lookalikes stay untouched', () => {
    const key = randKey(43);
    const id = randId(22);
    const lookalikes = [
      `https://app.example.com/s/${randId(8)}#${key}`,
      `https://support.1password.com/share-items/#view-a-shared-item`,
      `https://evil.share.1password.com/s#${key}`,
      `https://evil-share.1password.com/s#${key}`,
      `https://notshare.1password.com/s#${key}`,
      `https://share.1password.com.evil.example/s#${key}`,
      `https://send.bitwarden.com.evil.example/#${id}/${key}`,
      `https://evil.vault.bitwarden.com/#/send/${id}/${key}`,
      `https://evil.pass.proton.me/s/${id}#${key}`,
      `https://evil.keepersecurity.com/vault/share#${key}`,
      `https://evil.yopass.se/#/s/${id}/${key}`,
      `https://docs.example.com/share.1password.com/s#${key}`,
      `https://docs.example.com/mirror%2Fshare.1password.com%2Fs%23${key}`,
      `https://docs.example.com/send.bitwarden.com/#${id}/${key}`,
      `"https://docs.example.com\\u002fshare.1password.com/s#DocumentationSection1234"`,
      `"https://docs.example.com\\x2fshare.1password.com/s#DocumentationSection1234"`,
    ];
    for (const url of lookalikes) {
      expect({ url, findings: scanText(url) }).toEqual({ url, findings: [] });
      expect(redactFindings(url).text).toBe(url);
    }
  });
});

describe('password_manager_share_link: redaction fixed-point, echoes, repair secret-spans, and streaming', () => {
  test('redactSession scrubs share links and bare cross-message echoes, and is idempotent', () => {
    const k1 = randKey(43);
    const k2 = randKey(22);
    const id2 = randId(22);
    const session: ParsedSession = {
      meta: { harness: 'claude-code', sessionId: 'share-link-echo' },
      messages: [
        { role: 'user', timestamp: '2026-12-02T10:00:00.000Z', text: `Here is the 1Password link: https://share.1password.com/s#${k1}` },
        { role: 'assistant', timestamp: '2026-12-02T10:00:05.000Z', text: `Got it, the fragment key ${k1} and backup https://vault.bitwarden.eu/#/send/${id2}/${k2}` },
        { role: 'user', timestamp: '2026-12-02T10:00:10.000Z', text: `confirming key ${k2}` },
      ],
    };
    const first = redactSession(session, { patterns: [] });
    expect(first.redactionCount).toBe(2);
    const serialized = JSON.stringify(first.session);
    expect(serialized).not.toContain(k1);
    expect(serialized).not.toContain(k2);
    expect(first.session.messages[0]!.text).toBe(`Here is the 1Password link: https://share.1password.com/s#${REDACTED}`);
    expect(first.session.messages[1]!.text).toBe(`Got it, the fragment key ${REDACTED} and backup https://vault.bitwarden.eu/#/send/${id2}/${REDACTED}`);
    expect(first.session.messages[2]!.text).toBe(`confirming key ${REDACTED}`);

    const second = redactSession(first.session, { patterns: [] });
    expect(second.redactionCount).toBe(0);
    expect(second.session).toEqual(first.session);
  });

  test('percent-encoded %3D padded key scrubs decoded bare = and unpadded echoes', () => {
    const kBase = randKey(42);
    const input = `u=https%3A%2F%2Fshare.1password.com%2Fs%23${kBase}%3D&v=1\nbare padded: ${kBase}=\nbare raw: ${kBase}`;
    const { text, redactions } = redactFindings(input);
    expect(redactions.map((r) => r.pattern)).toEqual([RULE]);
    expect(text).not.toContain(kBase);
    expect(text).toBe(`u=https%3A%2F%2Fshare.1password.com%2Fs%23${REDACTED}&v=1\nbare padded: ${REDACTED}\nbare raw: ${REDACTED}`);
  });

  test('many unique share links use their own echo bucket and never crowd vendor keys out of echo scrubbing', () => {
    const links = Array.from({ length: 35 }, () => `https://share.1password.com/s#${randKey(43)}`);
    const vendorKey = ['npm', '_', randKey(36).replace(/[-_]/g, 'A')].join('');
    const text = [
      ...links,
      `token=${vendorKey}`,
      `glued=prefix${vendorKey}suffix`,
    ].join('\n');
    const result = redactFindings(text);
    expect(result.redactions.filter((r) => r.pattern === RULE).length).toBe(35);
    expect(result.redactions.filter((r) => r.pattern === 'npm_token').length).toBe(1);
    expect(result.text).not.toContain(vendorKey);
    expect(result.text).toContain('glued=prefix<REDACTED:npm_token>suffix');
  });

  test('repair secret-spans planner proves spans, echoes across fields, and reaches fixed point', () => {
    const k1 = randKey(43);
    const rules = resolveSecretRules();
    const fields = [
      { key: 'compiled_truth', text: `Shared via [1P](https://share.1password.com/s#${k1}).` },
      { key: 'facts/1/fact', text: `Fragment key was ${k1}.` },
    ];
    const results = redactFields(fields, rules);
    expect(results.every((r) => r.proven)).toBe(true);
    expect(results[0]!.next).toBe(`Shared via [1P](https://share.1password.com/s#${REDACTED}).`);
    expect(results[1]!.next).toBe(`Fragment key was ${REDACTED}.`);
    expect(results[1]!.spans).toEqual([expect.objectContaining({ rule: RULE, echo: true })]);
    for (const r of results) expect(residualMatches(r.next, rules)).toEqual({});
    const again = redactFields(results.map((r) => ({ key: r.key, text: r.next })), rules);
    expect(again.every((r) => r.proven && r.spans.length === 0)).toBe(true);
  });

  test('scanTextStream matches scanText across a window seam', async () => {
    const k1 = randKey(43);
    const pad = 'a'.repeat(STREAM_SCAN_OVERLAP_CHARS + 100);
    const text = `${pad}\nsee https://share.1password.com/s#${k1}\n${pad}\n`;
    const enc = new TextEncoder();
    async function* chunks() {
      const buf = enc.encode(text);
      for (let i = 0; i < buf.length; i += 16384) yield buf.subarray(i, i + 16384);
    }
    const streamed = await scanTextStream(chunks(), {}, STREAM_SCAN_OVERLAP_CHARS * 2);
    const direct = scanText(text);
    expect(streamed).toEqual(direct);
    expect(streamed.map((f) => f.pattern)).toEqual([RULE]);
  });
});

describe('password_manager_share_link: audit-secrets and doctor version bump (PGLite)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
  afterAll(async () => {
    await engine.disconnect();
  });
  beforeEach(async () => {
    await resetPgliteState(engine);
  });

  test('auditTranscriptSecrets detects stored share links without leaking keys and bumps detector version to 8', async () => {
    const k1 = randKey(43);
    const k2 = randKey(22);
    const id2 = randId(22);
    await engine.putPage('conversations/sessions/2026-12-02-codex-aaaaaaaaaaaa', {
      type: 'conversation',
      title: 'share-links',
      compiled_truth: [
        'line 1 clean',
        `line 2 https://share.1password.com/s#${k1}`,
        `line 3 https://send.bitwarden.com/#${id2}/${k2}`,
      ].join('\n'),
      frontmatter: { transcript_import: { harness: 'codex', session_id: 'share-links' } },
    });

    expect(TRANSCRIPT_SECRET_AUDIT_VERSION).toBe(8);
    const audit = await auditTranscriptSecrets(engine);
    expect(audit.pages_affected).toBe(1);
    expect(audit.hits_total).toBe(2);
    expect(audit.by_pattern).toEqual({ [RULE]: 2 });
    expect(audit.pages[0]!.lines).toEqual([2, 3]);
    expect(JSON.stringify(audit)).not.toContain(k1);
    expect(JSON.stringify(audit)).not.toContain(k2);

    // A clean audit from version 7 triggers doctor to ask for a fresh audit.
    const ctx = { engine, progress: { heartbeat() {} } } as unknown as DoctorContext;
    await saveTranscriptSecretAudit(engine, {
      ...audit,
      detector_version: 7,
      pages_affected: 0,
      hits_total: 0,
      by_pattern: {},
    });
    const stale = await transcriptSecretExposureCheck(ctx);
    expect(stale?.status).toBe('warn');
    expect(stale?.message).toContain('the last audit used older detectors');
  });
});
