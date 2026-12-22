/**
 * Doctor's `shadow_leftovers` verdicts (src/commands/doctor/checks/shadow-leftovers.ts).
 * 1. Protects: a brain whose database still carries shadow mode's triggers or side tables, or whose machine still holds its folder, is told
 *    so, with the cleanup command and the warning that another machine may still use them; a clean brain is quiet.
 * 2. Regression it catches: a silent leftover capture, which copies every old page body into a table nothing trims.
 * 3. Existing coverage: test/e2e/shadow-leftovers.test.ts runs the check against a real catalog.
 * 4. No production seam: the verdict function takes the catalog read's result.
 */
import { describe, expect, test } from 'bun:test';
import { shadowLeftoversVerdict } from '../src/commands/doctor/checks/shadow-leftovers.ts';

const none = { writer_hook_tables: 0, capture_triggers: 0, capture_function: false, capture_objects: [] };
const capture = { writer_hook_tables: 90, capture_triggers: 24, capture_function: true, capture_objects: ['engine_shadow_row_images'] };

describe('shadow_leftovers', () => {
  test('a clean database, or a PGLite brain, with no folder is ok', () => {
    expect(shadowLeftoversVerdict(none, []).status).toBe('ok');
    expect(shadowLeftoversVerdict(null, []).status).toBe('ok');
  });

  test('leftovers in the database warn, name what is there, and leave the removal to the person', () => {
    const check = shadowLeftoversVerdict(capture, []);
    expect(check.status).toBe('warn');
    expect(check.message).toContain('writer triggers on 90 table(s); 24 write capture trigger(s); side tables engine_shadow_row_images');
    expect(check.message).toContain('Every page save still copies the old text');
    expect(check.message).toContain('If no other machine on an older gbrain runs shadow mode on this database');
    expect(check.message).toContain('gbrain engine shadow stop');
    expect(check.fix_unavailable_reason).toBe('no_safe_automatic_fix');
    expect(check.fix).toBeUndefined();
  });

  test('a side table alone still warns, without claiming that it grows', () => {
    const check = shadowLeftoversVerdict({ ...none, capture_objects: ['engine_shadow_row_images'] }, []);
    expect(check.status).toBe('warn');
    expect(check.message).not.toContain('Every page save');
  });

  test('a folder on this machine warns, whichever engine the brain runs on, and names the option that deletes it', () => {
    for (const left of [none, null]) {
      const check = shadowLeftoversVerdict(left, ['pglite-0123456789ab']);
      expect(check.status).toBe('warn');
      expect(check.message).toContain('(pglite-0123456789ab)');
      expect(check.message).toContain('gbrain engine shadow stop --delete');
      expect(check.message).not.toContain('This database still has');
    }
  });
});
