#!/usr/bin/env python3
"""p16.py: the p16 plan = p15 + the moves and overrides of the p16 debug round (agents A-E, SC) + shadowcap + R6 (if present).

Inputs (all next to this file unless noted):
  moves-in.tsv        path, key, to, why[, a1]   (key: 'whole' | '@unhub' | a unit key as a JSON string)   # written by mkmovesin.py
  overrides-in.tsv    cut, path, src, why        (src: a file, a 40-hex blob, or 'null' = the override ends at <cut>)
  /var/tmp/trunk2/p16/moves-R6-in.tsv  (optional)   same columns as moves-in.tsv; merged after moves-in.tsv
  a1-adjust.tsv       (optional) path, to_cut, delta   measured A1 of a hubified src file, moved from its old node
Always restarts from ../p15/{graph,placement,cut-plan}.json, so a rerun gives the same files (idempotent).
Writes cut-plan.json, placement.json, graph.json, moves-p16.tsv, overrides.tsv and overrides/<cut>/<path> here;
override texts are hashed into /var/tmp/trunk2/ms8 with `git hash-object -w` (no other write to that repo).

Rules:
  whole: the path's G copy lands at <to> (only moves EARLIER unless why starts with 'later:'). A hub gets every unit later than <to> at <to>.
         A path in no list (master's copy on every cut) gets files[path]=<to> and a new F: node (a1 from column 5; tests 0).
  unit:  a whole-file path is hubified first: its hub keys are the units that differ between G and master (mkmovesin's ukeys2.ts,
         the same keys rebuild() looks at), every key at the file's old cut; then the unit moves (any direction).
         A multi-unit node is split: its moved units go to one new node X:<path>@<to>#<node>.
  @default: for a path that gets hubified, the cut of the differing units no row names (default: the file's old cut).
  @unhub: the hub is removed and the whole file lands at <to> (files[path]=<to>).
"""
import json, os, sys, subprocess, collections, shutil
D = os.path.dirname(os.path.abspath(__file__)); P15 = os.path.join(D, '..', 'p15')
G_SHA, M_SHA = 'b8820dcf10', 'e5bdba554e'
MS8 = '/var/tmp/trunk2/ms8'
ENV = dict(os.environ, PATH=os.path.expanduser('~/.bun/bin') + ':' + os.environ['PATH'],
           CUT_TYPESCRIPT='/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js')
g = json.load(open(f'{P15}/graph.json')); pl = json.load(open(f'{P15}/placement.json')); cp = json.load(open(f'{P15}/cut-plan.json'))
po = pl['pr_of']; prs = cp['prs']; o = prs.index
N = {n['id']: n for n in g['nodes']}; un = {k: nid for k, nid in g['unitNode']}
log = []; warns = []
UK = {}
def ukeys(paths):
    need = [p for p in paths if p not in UK]
    if need:
        out = subprocess.run(['bun', os.path.join(D, 'ukeys2.ts'), G_SHA, M_SHA, *need], capture_output=True, text=True, env=ENV, cwd=D)
        assert out.returncode == 0, out.stderr
        for p, ks in json.loads(out.stdout).items(): UK[p] = [k for _, k in ks]
    return {p: UK[p] for p in paths}
def setnode(nid, to): po[nid] = to
XN = {}
def hub_move(p, key, to, why):
    h = cp['hubs'][p]
    fr = h.get(key)
    if fr == to: return
    h[key] = to
    u = p + '\0' + key; nid = un.get(u)
    if nid is not None and len(N[nid]['units']) == 1: setnode(nid, to)
    else:
        xk = (p, to, nid)
        if xk not in XN:
            new = f'X:{p}@{to}#{nid}'; assert new not in N, new
            N[new] = {'id': new, 'own': 0, 'a1': 0, 'test': 0, 'isTest': p.startswith('test/'), 'files': [p], 'units': [], 'deps': []}
            g['nodes'].append(N[new]); XN[xk] = new; setnode(new, to)
        if nid is not None: N[nid]['units'].remove(u)
        N[XN[xk]]['units'].append(u); un[u] = XN[xk]
    log.append(f'p16\t{why}\t{p}#{key}\t{fr}\t{to}')
DEFAULT = {}   # path -> cut for the hub keys no row names (set by an '@default' row; else the file's old cut)
HUBIFIED = {}
def hubify(p, why):
    fr = cp['files'][p]; keys = UK[p]; d = DEFAULT.get(p, fr)
    cp['hubs'][p] = {k: d for k in keys}; del cp['files'][p]; HUBIFIED[p] = (fr, d, set(keys))
    log.append(f'p16\thubify\t{p}\t{fr}\t{d}\t{len(keys)} units')
def move_whole(p, to, why, a1=0):
    later = why.startswith('later:')
    if p in cp['files']:
        fr = cp['files'][p]
        if fr == to: return
        assert later or o(to) < o(fr), (p, fr, to)
        cp['files'][p] = to; setnode('F:' + p, to)
        log.append(f'p16\t{why}\t{p}\t{fr}\t{to}')
    elif p in cp['hubs']:
        assert not later, p
        for k, c in list(cp['hubs'][p].items()):
            if o(c) > o(to): hub_move(p, k, to, why)
    else:
        assert p not in cp['masterOnly'], ('masterOnly', p)
        assert p.startswith('test/') or a1, ('need a1 for new non-test file', p)
        cp['files'][p] = to; nid = 'F:' + p; assert nid not in N
        N[nid] = {'id': nid, 'own': a1, 'a1': a1, 'test': 0, 'isTest': p.startswith('test/'), 'files': [p], 'units': [], 'deps': []}
        g['nodes'].append(N[nid]); setnode(nid, to)
        log.append(f'p16\t{why}\tnew:{p}\tmaster\t{to}')
def unhub(p, to, why):
    assert p in cp['hubs'] and p not in cp['files'], p
    del cp['hubs'][p]; cp['files'][p] = to
    ids = {nid for k, nid in un.items() if k.startswith(p + '\0')}
    for nid in ids: setnode(nid, to)
    nid = 'F:' + p
    if nid not in N:
        N[nid] = {'id': nid, 'own': 0, 'a1': 0, 'test': 0, 'isTest': p.startswith('test/'), 'files': [p], 'units': [], 'deps': []}
        g['nodes'].append(N[nid])
    setnode(nid, to)
    log.append(f'p16\t{why}\t{p}\thub\t{to}')

rows = []
def readrows(f):
    for line in open(f):
        if not line.strip() or line.startswith('#'): continue
        c = line.rstrip('\n').split('\t')
        assert len(c) >= 4, (f, line[:100])
        key = json.loads(c[1]) if c[1].startswith('"') else c[1]
        rows.append((c[0], key, c[2], c[3], int(c[4]) if len(c) > 4 and c[4] else 0))
readrows(f'{D}/moves-in.tsv')
R6 = '/var/tmp/trunk2/p16/moves-R6-in.tsv'
r6rows = 0
if os.path.exists(R6):
    n0 = len(rows); readrows(R6); r6rows = len(rows) - n0
for r in rows: assert r[2] in prs, r
# paths that need hubifying: a unit row for a path that is in files
for p, k, to, why, a1 in rows:
    if k == '@default': DEFAULT[p] = to
need = sorted({p for p, k, to, why, a1 in rows if k not in ('whole', '@unhub', '@default') and p in cp['files']})
ukeys(need)
for p in need:
    hubify(p, 'hubify')
for p, k, to, why, a1 in rows:
    if k == '@default': continue
    if k == 'whole': move_whole(p, to, why, a1)
    elif k == '@unhub': unhub(p, to, why)
    else:
        assert p in cp['hubs'], p
        if k not in cp['hubs'][p]:
            warns.append(f'new hub key {p}#{k[:80]}')
        hub_move(p, k, to, why)

for p, (fr, d, keys) in HUBIFIED.items():
    named = {k for q, k, *_ in rows if q == p}
    print(f'hubified {p}: file cut {fr}, default {d}, {len(keys)} keys, {len(keys - named)} not named by a row, {len(named - keys)} row keys that are not differing units')
# A1 calibration of hubified src files (measured on the cut trees; see report)
adj = f'{D}/a1-adjust.tsv'
if os.path.exists(adj):
    for line in open(adj):
        if not line.strip() or line.startswith('#'): continue
        p, to, delta = line.rstrip('\n').split('\t')[:3]; delta = int(delta)
        src = N.get('F:' + p)
        new = f'A1:{p}@{to}'; assert new not in N
        N[new] = {'id': new, 'own': 0, 'a1': delta, 'test': 0, 'isTest': False, 'files': [p], 'units': [], 'deps': []}
        g['nodes'].append(N[new]); setnode(new, to)
        if src is not None: src['a1'] -= delta
        log.append(f'p16\ta1-adjust\t{p}\t{po.get("F:" + p)}\t{to}\t{delta}')

# overrides
ovrows = []
ovf = f'{D}/overrides-in.tsv'
ovdir = f'{D}/overrides'
if os.path.isdir(ovdir): shutil.rmtree(ovdir)
ov = cp.setdefault('overrides', {})
tsv = ['cut\tpath\tblob\tsource\twhy']
for pr, p in [(pr, p) for pr, m in ov.items() for p in m]:
    tsv.append(f'{pr}\t{p}\t{ov[pr][p]}\tp15 plan\tp15 override (named commit PR-A)')
if os.path.exists(ovf):
    for line in open(ovf):
        if not line.strip() or line.startswith('#'): continue
        c = line.rstrip('\n').split('\t'); cut, p, src, why = c[:4]
        assert cut in prs, line
        if src == 'null': blob = None
        elif len(src) == 40 and all(ch in '0123456789abcdef' for ch in src):
            assert subprocess.run(['git', '-C', MS8, 'cat-file', '-e', src]).returncode == 0, src; blob = src
        else:
            assert os.path.isfile(src), src
            dst = f'{ovdir}/{cut}/{p}'; os.makedirs(os.path.dirname(dst), exist_ok=True); shutil.copyfile(src, dst)
            blob = subprocess.run(['git', '-C', MS8, 'hash-object', '-w', '--no-filters', dst], capture_output=True, text=True, check=True).stdout.strip()
        if cut in ov and p in ov[cut] and ov[cut][p] != blob and ov[cut][p] is not None:
            warns.append(f'override {cut} {p} replaced')
        ov.setdefault(cut, {})[p] = blob
        tsv.append(f'{cut}\t{p}\t{blob or "null"}\t{src if src != "null" else "-"}\t{why}')
open(f'{D}/overrides.tsv', 'w').write('\n'.join(tsv) + '\n')

g['unitNode'] = [[k, v] for k, v in un.items()]
json.dump(cp, open(f'{D}/cut-plan.json', 'w'), indent=0, sort_keys=True)
json.dump(pl, open(f'{D}/placement.json', 'w'), indent=0, sort_keys=True)
json.dump(g, open(f'{D}/graph.json', 'w'))
open(f'{D}/moves-p16.tsv', 'w').write('\n'.join(log) + '\n')
print(collections.Counter(l.split('\t')[1] for l in log).most_common(8), f'R6 rows merged: {r6rows}')
for w in warns[:40]: print('WARN', w)
print(len(warns), 'warnings')
