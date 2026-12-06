#!/usr/bin/env python3
"""p16_1.py: plan revision p16.1 = plan p16 + the override rows below (coordinator ruling EMBER-p16.1-deadline:1545-PST).

Run from the repository root (it needs the override blobs' source commits):
  python3 docs/handoff/parts-cutter/generator/p16_1.py
Reads and rewrites docs/handoff/parts-cutter/cut-plan.json and overrides.tsv, and writes each override text to
overrides/<cut>/<path>.blob. Idempotent: a row that is already in the plan with the same blob changes nothing.
No unit or file move: an override only replaces a path's text from its cut on, until the path's own `files` cut lands
the merged head's copy (cut.ts ovFor).
"""
import json, os, subprocess, sys

D = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
ROWS = [
    # cut, path, source (<commit>:<path>), why
    ('5.1c', 'src/core/persistence/bounded-reads.ts', '7002fe888c83338ca800234d47250cc6600cfa96:src/core/persistence/bounded-reads.ts',
     "p16.1: master's text plus the 12 VIEW_BOUND_STORES lines of the merged head's copy (part 5 commit 7002fe888c), so an "
     "owner-source import's trust-config read through groupPublishStore ends at the preparation deadline; files cut stays 6.7 (G text)"),
]

plan_path = os.path.join(D, 'cut-plan.json')
plan = json.load(open(plan_path))
tsv_path = os.path.join(D, 'overrides.tsv')
tsv = open(tsv_path).read().rstrip('\n').split('\n')
for cut, path, src, why in ROWS:
    assert cut in plan['prs'], cut
    text = subprocess.run(['git', 'show', src], capture_output=True, check=True).stdout
    dst = os.path.join(D, 'overrides', cut, path + '.blob')
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    open(dst, 'wb').write(text)
    blob = subprocess.run(['git', 'hash-object', '-w', '--no-filters', dst], capture_output=True, text=True, check=True).stdout.strip()
    old = plan.setdefault('overrides', {}).setdefault(cut, {}).get(path)
    if old == blob:
        continue
    assert old is None, f'{cut} {path} already has override {old}'
    plan['overrides'][cut][path] = blob
    tsv.append(f'{cut}\t{path}\t{blob}\tgit {src}\t{why}')
    print(f'override {cut} {path} -> {blob}')
json.dump(plan, open(plan_path, 'w'), indent=0, sort_keys=True)
open(tsv_path, 'w').write('\n'.join(tsv) + '\n')
