import { describe, expect, test } from 'bun:test';
import { formatRememberResult } from '../src/cli/remember-format.ts';

describe('formatRememberResult secrets_redacted reporting (#14762)', () => {
  test('single fact prints redaction count and pattern names', () => {
    const out = formatRememberResult({
      status: 'inserted',
      id: 7,
      secrets_redacted: { count: 2, patterns: ['aws_key', 'github_token'] },
    });
    expect(out).toBe('inserted (fact #7)\n  note: 2 secrets redacted before saving (aws_key, github_token)\n');
  });

  test('single fact prints singular count when patterns are absent', () => {
    const out = formatRememberResult({
      status: 'inserted',
      id: 8,
      secrets_redacted: { count: 1 },
    });
    expect(out).toBe('inserted (fact #8)\n  note: 1 secret redacted before saving\n');
  });

  test('batch prints redaction note only on items where secrets were redacted', () => {
    const out = formatRememberResult({
      saved: 2,
      items: [
        { index: 0, status: 'inserted', id: 7, secrets_redacted: { count: 2, patterns: ['aws_key'] } },
        { index: 1, status: 'inserted', id: 8 },
      ],
    });
    expect(out).toBe(
      'saved 2 of 2 fact(s)\n' +
      '  items[0]: inserted (fact #7); 2 secrets redacted before saving (aws_key)\n' +
      '  items[1]: inserted (fact #8)\n'
    );
  });

  test('control: receipts without secrets_redacted (or count 0) print unchanged', () => {
    expect(formatRememberResult({ status: 'inserted', id: 7 })).toBe('inserted (fact #7)\n');
    expect(formatRememberResult({ status: 'inserted', id: 7, secrets_redacted: { count: 0 } })).toBe('inserted (fact #7)\n');
    expect(formatRememberResult({ saved: 1, items: [{ index: 0, status: 'inserted', id: 7 }] })).toBe(
      'saved 1 of 1 fact(s)\n  items[0]: inserted (fact #7)\n'
    );
  });
});
