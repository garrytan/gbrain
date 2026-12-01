/**
 * ontology-sql spend records (eval/runner/ontology-sql/spend.ts): how a metering proxy request log becomes the spend
 * behind cost per correct answer. Pure and keyless: no provider, no network.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpendError, summarizeRequestLog } from '../../eval/runner/ontology-sql/spend.ts';

const line = (label: string | null, actual_usd: number | null, reserved_usd: number, settlement: string | null) =>
  JSON.stringify({ label, actual_usd, reserved_usd, settlement });

function log(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'osql-spend-')), 'proxy-requests.jsonl');
  writeFileSync(path, text);
  return path;
}

const LOG = [
  line('agent', 0.5, 1, 'reconciled'),
  line('gbrain', null, 0.3, 'charged_reservation'),
  line('agent', null, 0.9, null),
  line(null, 0, 0.2, 'reconciled'),
  line('ao', 2, 3, 'reconciled'),
].join('\n') + '\n' + '{"label":"agent","actual_usd":9';

describe('summarizeRequestLog', () => {
  test('actual cost wins, a settled line without one counts its reservation, an unsettled line counts nothing', () => {
    const s = summarizeRequestLog(log(LOG));
    expect(s.usd).toBeCloseTo(2.8, 10);
    expect(s.requests).toBe(5);
    expect(s.usd_by_label.agent).toBeCloseTo(0.5, 10);
    expect(s.usd_by_label.gbrain).toBeCloseTo(0.3, 10);
    expect(s.usd_by_label['(unknown)']).toBe(0);
    expect(s.usd_by_label.ao).toBe(2);
    expect(s.ontology_build).toBeNull();
  });

  test('a partial last line is left out', () => {
    expect(summarizeRequestLog(log(LOG)).requests).toBe(5);
  });

  test('the build-lines range moves to ontology_build and out of the answering spend', () => {
    const s = summarizeRequestLog(log(LOG), [5, 5]);
    expect(s.usd).toBeCloseTo(0.8, 10);
    expect(s.ontology_build).toEqual({ usd: 2, lines: [5, 5] });
    expect(s.usd_by_label.ao).toBeUndefined();
    expect(s.requests).toBe(5);
  });

  test('a missing log refuses', () => {
    expect(() => summarizeRequestLog('/nonexistent/osql-spend.jsonl')).toThrow(SpendError);
  });

  test('the CLI refuses a malformed --build-lines', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'osql-spend-')), 'spend.json');
    const r = spawnSync('bun', ['eval/runner/ontology-sql/spend.ts', 'write', '--out', out, '--dataset', 'wwi', '--arm', 'AO', '--model', 'm',
      '--evidence-condition', 'with-evidence', '--variant', 'matched', '--request-log', log(LOG), '--build-lines', '5:3'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--build-lines');
  });
});
