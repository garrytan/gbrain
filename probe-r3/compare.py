#!/usr/bin/env python3
"""Compare C1 matrix outputs of each arm against fresh PGLite, byte for byte after named masks.

Usage: compare.py <matrix-out> [arms...]   (default arms: pg17 pg16 rust)
Masks (each is named in the output; nothing else is masked):
  home      /var/tmp/c1r3/homes/<arm>-<surface>  -> <home>
  db        r3_<arm>_<surface> and the postgres URL / port -> <db>
  iso_time  ISO-8601 timestamps                   -> <ts>
  uuid      UUIDs                                 -> <uuid>
  duration  "<key>_ms": n, "duration_s": n, "<n>ms", "took <n>s" -> <dur>
Exit files hold "<code> <ms>"; only the code is compared.
"""
import json, os, re, sys

MASKS = [
    ('home', re.compile(r'/var/tmp/c1r3/homes/[a-z0-9]+-(?:cli|mcp)'), '<home>'),
    ('db', re.compile(r'postgresql://[^\s"\']+'), '<db>'),
    ('db', re.compile(r'\br3_[a-z0-9]+_(?:cli|mcp)\b'), '<db>'),
    ('iso_time', re.compile(r'\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?'), '<ts>'),
    ('uuid', re.compile(r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b'), '<uuid>'),
    ('duration', re.compile(r'("[a-z_]*(?:_ms|duration_s|elapsed[a-z_]*)\\?"\s*:\s*)[0-9.]+'), r'\1<dur>'),
    ('duration', re.compile(r'\b\d+(?:\.\d+)?ms\b'), '<dur>'),
]

def norm(text, hits):
    for name, rx, rep in MASKS:
        text, n = rx.subn(rep, text)
        if n: hits[name] = hits.get(name, 0) + n
    return text

def read(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f: return f.read()
    except FileNotFoundError: return None

def main():
    out = sys.argv[1]; arms = sys.argv[2:] or ['pg17', 'pg16', 'rust']
    report = []
    for surface in ('cli', 'mcp'):
        base = os.path.join(out, 'pglite', surface)
        steps = sorted(f[:-5] for f in os.listdir(base) if f.endswith('.exit'))
        for step in steps:
            row = {'surface': surface, 'step': step}
            for arm in arms:
                d = os.path.join(out, arm, surface)
                res = {}
                for ext in ('exit', 'stdout', 'stderr'):
                    a, b = read(os.path.join(base, f'{step}.{ext}')), read(os.path.join(d, f'{step}.{ext}'))
                    if ext == 'exit':
                        a = a.split()[0] if a else a; b = b.split()[0] if b else b
                        res['exit'] = 'same' if a == b else f'pglite={a} {arm}={b}'
                        continue
                    if b is None: res[ext] = 'missing'; continue
                    hits = {}
                    na, nb = norm(a or '', hits), norm(b, hits)
                    res[ext] = 'identical' if na == nb else 'DIFF'
                    if hits: res[ext + '_masks'] = hits
                row[arm] = res
            report.append(row)
    json.dump(report, sys.stdout, indent=1)
    print()

if __name__ == '__main__':
    main()
