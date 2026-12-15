/**
 * #10967 Pt 1: NativeLockUnavailableError preserves ERR_DLOPEN_FAILED and surfaces Windows
 * Smart App Control / Application Control policy blocks without advising a futile reinstall.
 */
import { describe, expect, test } from 'bun:test';
import { nativeLockOsError, NativeLockUnavailableError } from '../src/core/persistence/native-lock.ts';
import * as nativeLock from '../src/core/persistence/native-lock.ts';
import { redactForTransport } from '../src/core/agent-output.ts';

describe('#10967 Pt 1 native lock error clarity', () => {
  test('nativeLockOsError extracts Node/Bun ERR_* codes like ERR_DLOPEN_FAILED while keeping errno codes', () => {
    expect(nativeLockOsError(Object.assign(new Error('LoadLibrary failed'), { code: 'ERR_DLOPEN_FAILED' }))).toBe('ERR_DLOPEN_FAILED');
    expect(nativeLockOsError(Object.assign(new Error('access denied'), { code: 'EACCES' }))).toBe('EACCES');
    expect(nativeLockOsError(Object.assign(new Error('gbrain code'), { code: 'writer_lock_unavailable' }))).toBeUndefined();
  });

  test('surfaces Windows Application Control / Smart App Control block without advising reinstall', () => {
    const format = (nativeLock as Record<string, unknown>).formatNativeLockLoadError as
      | ((cause: unknown, target: string, platform?: string) => string)
      | undefined;
    expect(typeof format).toBe('function');
    const cause = Object.assign(
      new Error('LoadLibrary failed: An Application Control policy has blocked this file.'),
      { code: 'ERR_DLOPEN_FAILED' },
    );
    const err = new NativeLockUnavailableError(format!(cause, 'win32-x64', 'win32'), cause);
    expect(err.osError).toBe('ERR_DLOPEN_FAILED');
    expect(err.message).toContain('Smart App Control');
    expect(err.message).toContain('Application Control policy');
    expect(err.message).toContain('ERR_DLOPEN_FAILED');
    expect(err.message).toContain('docs/ENGINES.md');
    expect(err.message).not.toMatch(/; reinstall this GBrain version/i);
  });

  test('surfaces generic ERR_DLOPEN_FAILED cause without assuming corrupt install', () => {
    const format = (nativeLock as Record<string, unknown>).formatNativeLockLoadError as
      | ((cause: unknown, target: string, platform?: string) => string)
      | undefined;
    expect(typeof format).toBe('function');
    const cause = Object.assign(new Error('libfoo.so: cannot open shared object file'), { code: 'ERR_DLOPEN_FAILED' });
    const err = new NativeLockUnavailableError(format!(cause, 'linux-x64-glibc', 'linux'), cause);
    expect(err.osError).toBe('ERR_DLOPEN_FAILED');
    expect(err.message).toContain('libfoo.so: cannot open shared object file');
    expect(err.message).not.toMatch(/; reinstall this GBrain version/i);
  });

  test('keeps reinstall guidance alongside underlying cause when addon file is missing', () => {
    const format = (nativeLock as Record<string, unknown>).formatNativeLockLoadError as
      | ((cause: unknown, target: string, platform?: string) => string)
      | undefined;
    expect(typeof format).toBe('function');
    const cause = Object.assign(new Error("Cannot find module '../../../native/locks/prebuilds/win32-x64.node'"), { code: 'MODULE_NOT_FOUND' });
    const msg = format!(cause, 'win32-x64', 'win32');
    expect(msg).toContain('Cannot find module');
    expect(msg).toMatch(/reinstall this GBrain version/i);
  });

  test('does not misclassify bare 4551 in paths as Application Control and redacts user home directories cleanly for HTTP transport', () => {
    const cause = Object.assign(
      new Error('Failed to load C:\\Users\\alice-example\\build-4551\\gbrain-lock.node: missing VCRUNTIME140.dll'),
      { code: 'ERR_DLOPEN_FAILED' },
    );
    const msg = nativeLock.formatNativeLockLoadError(cause, 'win32-x64-msvc', 'win32');
    expect(msg).not.toContain('reinstalling will not fix it');
    expect(msg).not.toContain('alice-example');
    expect(msg).toContain('~/build-4551/gbrain-lock.node');
    const httpRedacted = redactForTransport({ message: msg }, 'http');
    expect(httpRedacted.message).not.toContain('build-4551');
    expect(httpRedacted.message).not.toContain('gbrain-lock.node');
    expect(httpRedacted.message).toContain('<path>');
  });

  test('detects Smart App Control past 220-char paths, redacts lowercase/spaced/UNC/forward-slash Windows homes, and deduplicates osError', () => {
    const longMsg = `LoadLibraryExW failed on \\\\?\\c:\\users\\Jane Sample\\${'deep-segment\\'.repeat(18)}win32-x64.node: An Application Control policy has blocked this file.`;
    const cause = Object.assign(new Error(longMsg), { code: 'ERR_DLOPEN_FAILED' });
    const msg = nativeLock.formatNativeLockLoadError(cause, 'win32-x64', 'win32');
    expect(msg).toContain('Smart App Control');
    expect(msg).toContain('An Application Control policy has blocked this file.');
    expect(msg).not.toContain('reinstall this GBrain version');
    expect(msg).not.toMatch(/Jane|Sample|c:\\users|\\\\\?\\/i);
    const httpRedacted = redactForTransport({ message: msg }, 'http');
    expect(httpRedacted.message).not.toContain('deep-segment');
    expect(httpRedacted.message).not.toContain('win32-x64.node');

    const fwdCause = Object.assign(new Error('Failed to load C:/Users/Jane Sample/.bun/win32-x64.node'), { code: 'ERR_DLOPEN_FAILED' });
    const fwdMsg = nativeLock.formatNativeLockLoadError(fwdCause, 'win32-x64', 'win32');
    expect(fwdMsg).not.toMatch(/Jane|Sample|C:\/Users/i);
    expect(fwdMsg).toContain('~/.bun/win32-x64.node');

    const dedupErr = new NativeLockUnavailableError('Addon failed (ERR_DLOPEN_FAILED)', cause);
    expect(dedupErr.message).toBe('Addon failed (ERR_DLOPEN_FAILED)');
  });
});
