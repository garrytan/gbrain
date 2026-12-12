import { describe, expect, test } from 'bun:test';
import { TRANSCRIPT_LANE_SCAN_OPTS, redactFindings, scanText } from '../src/core/secret-scan.ts';

const ID = ['ss_a1b2c3', 'd4e5f6'].join('');
const PW = ['Tr0ub4', 'dor&3x'].join('');

describe('secret store markers', () => {
  test('store markers are not reported or rewritten', () => {
    for (const rule of ['github_token', 'password', 'api_key']) {
      for (const line of [`<REDACTED:${rule}:${ID}>`, `CI token: <REDACTED:${rule}:${ID}> (already redacted).`, `creds: **<REDACTED:${rule}:${ID}>**`]) {
        expect({ line, hits: scanText(line, TRANSCRIPT_LANE_SCAN_OPTS).map(f => f.pattern) }).toEqual({ line, hits: [] });
        expect(redactFindings(line, TRANSCRIPT_LANE_SCAN_OPTS).text).toBe(line);
      }
    }
  });

  test('a credential beside or glued onto a store marker is still claimed', () => {
    for (const line of [`login <REDACTED:password:${ID}> / ${PW}`, `password: <REDACTED:password:${ID}>${PW}`]) {
      expect(redactFindings(line, TRANSCRIPT_LANE_SCAN_OPTS).text).not.toContain(PW);
    }
  });
});
