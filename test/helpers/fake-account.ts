/** Puts `getent` and `id -P` in `bin`, so that the account record gbrain reads on Linux and on macOS names `home`. A test that
 * lets `sources harden` write a fake crontab needs it: the crontab lock is in that folder, whatever HOME says (#13202). */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function fakeAccountHome(bin: string, home: string): void {
  const quoted = "'" + home.replace(/'/g, "'\\''") + "'";
  writeFileSync(join(bin, 'getent'), '#!/bin/sh\nprintf "alice-example:x:%s:%s::%s:/bin/sh\\n" "$2" "$2" ' + quoted + '\n', { mode: 0o755 });
  writeFileSync(join(bin, 'id'), '#!/bin/sh\n[ "$1" = -P ] || exec /usr/bin/id "$@"\nprintf "alice-example:*:501:20::0:0:Alice Example:%s:/bin/sh\\n" ' + quoted + '\n', { mode: 0o755 });
}
