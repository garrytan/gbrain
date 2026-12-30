/**
 * Console probe for test/windows-hidden-console.test.ts (Windows only).
 *
 * `consoleState()` reports whether this process has a console and whether that
 * console's window is visible, or becomes visible within WINDOW_SHOW_MS: a new
 * console window can be shown after its program has started, so one early look
 * calls a window hidden that the user then sees. Run as a program, it writes
 * that state as JSON to $GBRAIN_TEST_CONSOLE_STATE_OUT, and the window's class
 * to the same path plus `.window`. The test compiles it to a console .exe,
 * the same kind of binary as gbrain.exe and git.exe, so it also stands in for
 * git on PATH.
 */
import { dlopen, FFIType } from 'bun:ffi';
import { writeFileSync } from 'node:fs';

const WINDOW_SHOW_MS = 5_000;

export function consoleState(): { console: boolean; visibleWindow: boolean } {
  const kernel32 = dlopen('kernel32.dll', {
    GetConsoleWindow: { args: [], returns: FFIType.ptr },
    GetConsoleProcessList: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
  });
  const user32 = dlopen('user32.dll', { IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 } });
  const window = kernel32.symbols.GetConsoleWindow();
  const visible = () => !!window && user32.symbols.IsWindowVisible(window) !== 0;
  for (let waited = 0; window && !visible() && waited < WINDOW_SHOW_MS; waited += 50) Bun.sleepSync(50);
  return {
    console: kernel32.symbols.GetConsoleProcessList(new Uint32Array(8), 8) > 0,
    visibleWindow: visible(),
  };
}

/** The console window's class, to say what stayed hidden: a terminal's stand-in window is PseudoConsoleWindow. */
function windowClass(): string {
  const window = dlopen('kernel32.dll', { GetConsoleWindow: { args: [], returns: FFIType.ptr } }).symbols.GetConsoleWindow();
  if (!window) return 'no window';
  const name = new Uint16Array(256);
  const length = dlopen('user32.dll', { GetClassNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 } })
    .symbols.GetClassNameW(window, name, name.length);
  return String.fromCharCode(...name.subarray(0, length));
}

if (import.meta.main) {
  const out = process.env.GBRAIN_TEST_CONSOLE_STATE_OUT!;
  writeFileSync(`${out}.window`, windowClass());
  writeFileSync(out, JSON.stringify(consoleState()));
}
