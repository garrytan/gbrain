#!/usr/bin/env python3
"""Mechanical fixes for allow_attributes_without_reason and undocumented_unsafe_blocks.
Reads clippy short output sites from argv[1]; run from rust/."""
import re, sys

sites = [l.split(':') for l in open(sys.argv[1]).read().splitlines()]

def reason_for(path, line, text, ctx_before):
    t = text.strip()
    if 'too_many_arguments' in t:
        if '/tests/' in path:
            return 'a test helper that takes every field of the row it builds'
        if 'gbrain-napi' in path:
            return 'one parameter per argument of the JavaScript member it binds'
        return 'the parameters mirror the TypeScript function or SQL statement this ports'
    if 'cfg_attr(test, allow(dead_code))' in t:
        return 'the napi macros register exports at load time, so cargo test sees no caller'
    if 'cfg_attr(not(test), allow(dead_code))' in t:
        return 'only tests call this today'
    if 'unused_imports' in t:
        return 're-exported for the families that call it; some builds use none of these names'
    if 'enum_variant_names' in t:
        return 'the names follow the C enum (WAITFIRSTOPERAND, WAITOPERAND, WAITOPERATOR)'
    if 'cast_possible_truncation' in t:
        return 'SQL binds the floor as the REAL column type, so it is compared at f32'
    if 'dead_code' in t:
        if path.endswith('keyword/rank.rs') or path.endswith('keyword/tsearch.rs') and t.startswith('#!'):
            return 'only the golden tests use these until the keyword members call them'
        if path.endswith('keyword/stem.rs'):
            return 'nothing in this crate calls these functions yet'
        if path.endswith('keyword/trgm.rs'):
            return 'other families call these; no caller in this crate uses them yet'
        if path.endswith('keyword/parser.rs'):
            return 'mirrors every Postgres ts_parse token type; not all are used'
        if path.endswith('keyword/tsearch.rs'):
            return 'mirrors all four Postgres tsvector weights; not all are built'
        if path.endswith('src/lib.rs'):
            return 'the vector search family reads it'
        if path.endswith('atom_backlog.rs'):
            return 'accepted and unused: it bounds partial dispositions the store never records'
        if path.endswith('page_columns.rs'):
            return 'no family adds a column yet; the first one built calls this'
        if path.endswith('src/facts.rs'):
            return 'eval capture calls it once it drops its facts/<id> refusal'
        if path.endswith('src/trust.rs'):
            return 'parts of the TypeScript contract it mirrors are read only by its tests'
        if '/tests/' in path and t.startswith('#!'):
            return 'shared by many test files; each uses only some of the helpers'
    raise SystemExit(f'no reason for {path}:{line}: {t}')

def add_reason(text, reason):
    # Drop a trailing `// ...` comment that only restated the reason.
    code, _, _ = text.partition(' //')
    m = re.search(r'allow\(([^()]*)\)', code)
    if not m:
        raise SystemExit(f'cannot parse {text}')
    new = code[:m.start()] + f'allow({m.group(1)}, reason = "{reason}")' + code[m.end():]
    return new.rstrip()

SAFETY_UNSAFE_IMPL = ('// SAFETY: every method forwards to `System` with the caller\'s own pointer and layout, so '
                      'the `GlobalAlloc` contract holds as it does for `System`; the counters are atomics.')
SAFETY_CALL = {
    'alloc': '// SAFETY: forwards the caller\'s layout unchanged; `GlobalAlloc::alloc` gives the same guarantees.',
    'dealloc': '// SAFETY: `ptr` came from this allocator, which got it from `System`, with this same layout.',
    'realloc': '// SAFETY: `ptr` came from `System` through this allocator with `layout`; the caller upholds the rest.',
}

edits = {}
for parts in sites:
    path, line = parts[0], int(parts[1])
    msg = ':'.join(parts[3:])
    edits.setdefault(path, []).append((line, msg))

for path, items in edits.items():
    lines = open(path).read().split('\n')
    # bottom-up so inserted lines do not shift later sites
    for line, msg in sorted(items, reverse=True):
        i = line - 1
        text = lines[i]
        indent = text[:len(text) - len(text.lstrip())]
        if 'reason' in msg and 'allow' in text:
            lines[i] = add_reason(text, reason_for(path, line, text, lines[max(0, i - 4):i]))
        elif 'unsafe impl' in msg:
            lines.insert(i, indent + SAFETY_UNSAFE_IMPL)
        elif 'unsafe block' in msg:
            if 'remove_var' in text:
                lines.insert(i, indent + '// SAFETY: the tool runs on one thread and no other thread reads the environment.')
            else:
                fn = next((k for k in ('realloc', 'dealloc', 'alloc') if f'System.{k}(' in text), None)
                if fn is None:
                    raise SystemExit(f'unknown unsafe block {path}:{line}: {text}')
                lines.insert(i, indent + SAFETY_CALL[fn])
        else:
            raise SystemExit(f'unhandled {path}:{line}: {msg} | {text}')
    open(path, 'w').write('\n'.join(lines))
print('ok', sum(len(v) for v in edits.values()))
