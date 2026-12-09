#!/usr/bin/env python3
"""Part 5 corrected accounting universe; no unsupported relocation credit."""
import json, subprocess, sys
base, head = sys.argv[1:3]
for ref in (base, head):
    subprocess.run(['git', 'rev-parse', '--verify', '--quiet', ref], check=True, stdout=subprocess.DEVNULL)
rows = []
for line in subprocess.check_output(['git', 'diff', '--no-ext-diff', '--no-renames', '--numstat', base, head, '--', 'src', 'rust/crates', 'test'], text=True).splitlines():
    added, removed, path = line.split('\t')
    if not added.isdigit() or not removed.isdigit():
        raise ValueError('Binary source requires explicit accounting: ' + path)
    kind = 'test' if path.startswith('test/') or '/tests/' in path else 'source'
    if path == 'src/shadow/adapter-digests.generated.ts':
        kind = 'generated_excluded'
    rows.append({'path': path, 'added': int(added), 'removed': int(removed), 'kind': kind})
result = {'base': base, 'head': head, 'method': 'git diff --no-ext-diff --no-renames --numstat BASE HEAD -- src rust/crates; exclude Rust tests and generated adapter digests; raw additions minus verified base-to-head moves. No moves claimed for this cut.', 'rows': rows}
for kind in ('source', 'test', 'generated_excluded'):
    group = [r for r in rows if r['kind'] == kind]
    result[kind] = {'files': len(group), 'added': sum(r['added'] for r in group), 'removed': sum(r['removed'] for r in group)}
result.update(valid_move_credit=0, inherited_lines=0, adjusted_source_additions=result['source']['added'], net_source=result['source']['added']-result['source']['removed'])
print(json.dumps(result, indent=2))
