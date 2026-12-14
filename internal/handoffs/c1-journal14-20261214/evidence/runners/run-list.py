#!/usr/bin/env python3
"""Standing gate runner (journal lane 4). Usage: run-gate.py <outdir> [workers] [extra files...]
Each worker owns its own disposable Postgres DB (gbrain_test_g<n>), so one parity process per DB."""
import json, subprocess, os, pathlib, re, sys, concurrent.futures as cf, time
ROOT = pathlib.Path(os.environ.get('ROOTDIR', '/code/garrytan/gbrain'))
ADDON = os.environ.get('ADDON', str(ROOT / 'rust/target/addon/gbrain_engine.linux-x64-glibc.node'))
out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
workers = int(sys.argv[2]) if len(sys.argv) > 2 else 4
extra = sys.argv[3:]
files = [l.strip() for l in open(os.environ['FILELIST']) if l.strip()] + [] if True else [
    'test/engine-parity/c1-valid-time-advisory.test.ts', 'test/engine-parity/c1-link-effect-states.test.ts',
    'test/engine-parity/c1-links-rearm.test.ts', 'test/guard-fix-store-origin.test.ts',
    'test/guard-fix-fact-sql-variants.test.ts'] + extra
PSQL = ['psql', '-h', '127.0.0.1', '-p', '55432', '-U', 'postgres', '-q']
for n in range(workers):
    subprocess.run(PSQL + ['-c', f'drop database if exists gbrain_test_g{n}'], check=True)
    subprocess.run(PSQL + ['-c', f'create database gbrain_test_g{n}'], check=True)
    subprocess.run(PSQL + ['-d', f'gbrain_test_g{n}', '-c', 'create extension if not exists vector'], check=True)
import queue, threading
slots = queue.Queue()
for n in range(workers): slots.put(n)
def run(file):
    n = slots.get()
    try:
        env = os.environ.copy()
        env.update(DATABASE_URL=f'postgres://postgres@127.0.0.1:55432/gbrain_test_g{n}', GBRAIN_TEST_ALLOW_DATABASE_URL='1',
                   GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON=ADDON, TMPDIR='/var/tmp')
        log = out / (file.replace('/', '_') + '.log'); t = time.time()
        with log.open('w') as f:
            try: rc = subprocess.run(['bun', 'test', file], cwd=ROOT, env=env, stdout=f, stderr=subprocess.STDOUT, timeout=600).returncode
            except subprocess.TimeoutExpired: rc = 'timeout'
        text = log.read_text(errors='replace')
        counts = {k: int(m[-1]) if (m := re.findall(r'^\s*(\d+) ' + k + r'\b', text, re.M)) else 0 for k in ['pass', 'fail', 'skip', 'todo']}
        r = dict(file=file, rc=rc, secs=round(time.time() - t), **counts); print(json.dumps(r), flush=True); return r
    finally: slots.put(n)
with cf.ThreadPoolExecutor(workers) as ex: results = list(ex.map(run, files))
(out / 'results.json').write_text(json.dumps(results, indent=2))
tot = {k: sum(r[k] for r in results) for k in ['pass', 'fail', 'skip', 'todo']}
bad = [r for r in results if r['rc'] != 0 or r['fail']]
print('FILES', len(results), 'TOTALS', tot, 'NONZERO', [(r['file'], r['rc'], r['fail']) for r in bad])
# 10d: a failing file (non-zero rc, timeout or any fail line) makes the runner exit non-zero.
sys.exit(1 if bad else 0)
