import { expect, test } from 'bun:test';
import { nativeLockLoadMessage } from '../src/core/persistence/native-lock.ts';

test('#10967: an addon the operating system refused is not answered with "reinstall"', () => {
  const cause = Object.assign(new Error('An Application Control policy has blocked this file. \\\\?\\C:\\Users\\Alice Example\\gbrain\\win32-x64.node'), { code: 'ERR_DLOPEN_FAILED' });
  const message = nativeLockLoadMessage(cause, 'win32-x64');
  expect(message).toContain('refused to load the native writer lock addon for win32-x64: An Application Control policy has blocked this file.');
  expect(message).toContain('Reinstalling the same version does not change that');
  expect(message).toContain('docs/ENGINES.md#native-lock-addon-refused');
  expect(message).not.toMatch(/Alice|Example|Users/);
});

test('#10967: a missing addon still says to reinstall', () => {
  expect(nativeLockLoadMessage(Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' }), 'linux-x64')).toBe('Cannot load the native writer lock addon; reinstall this GBrain version');
});
