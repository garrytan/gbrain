#!/usr/bin/env python3
"""resolve.py <file> <choice>[,<choice>...]  choice per hunk: m (master), d (donor), md (master then donor), dm."""
import sys
path, choices = sys.argv[1], sys.argv[2].split(',')
out, i, state, m, d = [], 0, None, [], []
for line in open(path, encoding='utf8').read().split('\n'):
    if state is None and line.startswith('<<<<<<< '):
        state, m, d = 'm', [], []
    elif state == 'm' and line == '=======':
        state = 'd'
    elif state == 'd' and line.startswith('>>>>>>> '):
        c = choices[i] if i < len(choices) else choices[-1]
        for ch in c:
            out.extend(m if ch == 'm' else d)
        i += 1
        state = None
    elif state == 'm':
        m.append(line)
    elif state == 'd':
        d.append(line)
    else:
        out.append(line)
assert state is None, 'unterminated hunk'
open(path, 'w', encoding='utf8').write('\n'.join(out))
print(f'{path}: {i} hunks')
