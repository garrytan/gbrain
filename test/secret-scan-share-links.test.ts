/**
 * #10896: password-manager share links carry the key in the URL fragment.
 * Values are random and built at runtime.
 */
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'crypto';
import { redactFindings, scanText } from '../src/core/secret-scan.ts';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function rand(n: number): string {
  const bytes = randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += ALNUM[bytes[i]! % ALNUM.length];
  return s;
}

describe('password-manager share links', () => {
  test('1password share link with fragment key is found and redacted', () => {
    const key = rand(43);
    const link = 'https://share.1password.com/s/' + rand(8) + '#' + key;
    const text = 'here: ' + link + ' thanks';
    const findings = scanText(text);
    expect(findings.length).toBe(1);
    expect(redactFindings(text).text).not.toContain(key);
  });

  test('bitwarden send link with fragment key is found', () => {
    const link = 'https://send.bitwarden.com/#' + rand(22) + '/' + rand(22);
    expect(scanText('see ' + link).length).toBe(1);
  });

  test('negative: generic SPA fragment on another host is not flagged', () => {
    const link = 'https://app.example.com/s/' + rand(8) + '#' + rand(43);
    expect(scanText('see ' + link).length).toBe(0);
  });
});
