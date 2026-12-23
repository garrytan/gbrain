/** A temporary GBRAIN home whose `spend.hook` is a small shell script: it logs every event and prints what `answer` holds for a "before". */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpendHookEvent } from '../../src/core/spend-hook/hook.ts';

export function installSpendHook() {
  const home = mkdtempSync(join(tmpdir(), 'gb-spend-hook-'));
  const at = (name: string) => join(home, name);
  mkdirSync(at('.gbrain'), { recursive: true });
  const script = at('hook.sh');
  let writes = 0;
  const write = (body: string) => { writeFileSync(script, `#!/bin/sh\n${body}\n`); chmodSync(script, 0o755); };
  const set = (hook: unknown) => writeFileSync(at('.gbrain/config.json'), JSON.stringify({ engine: 'pglite', spend: { hook }, n: ' '.repeat(++writes) }));
  const normal = `read -r line\nprintf '%s\\n' "$line" >> '${at('log')}'\ncase "$line" in *'"event":"before"'*) cat '${at('answer')}';; esac`;
  const hook = {
    home, script, set, write,
    /** Prints `text` for every "before" from now on; '' lets everything through. */
    answer: (text: string) => writeFileSync(at('answer'), text),
    stop: (reason = 'the day is full') => writeFileSync(at('answer'), JSON.stringify({ stop: true, reason })),
    /** Lets `calls` through from now on, then stops. */
    allow: (calls: number) => {
      writeFileSync(at('left'), 'x'.repeat(calls));
      write(`read -r line\ncase "$line" in *'"event":"before"'*) left=$(cat '${at('left')}'); if [ -n "$left" ]; then printf '%s' "\${left#x}" > '${at('left')}'; else echo '{"stop":true,"reason":"the day is full"}'; fi;; esac`);
    },
    events: (): SpendHookEvent[] => existsSync(at('log')) ? readFileSync(at('log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [],
    reset() { rmSync(at('log'), { force: true }); rmSync(at('.gbrain/spend-hook-stops'), { recursive: true, force: true }); write(normal); set([script]); hook.answer(''); },
    dispose: () => rmSync(home, { recursive: true, force: true }),
  };
  hook.reset();
  return hook;
}
