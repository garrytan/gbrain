#!/usr/bin/env python3
import json
import os
import re
import subprocess
from pathlib import Path

root = Path('/code/gbrain-sqlpin-rule-refresh-f88e16b5')
base = Path('/var/tmp/sqlpin-rule-refresh')
logs = base / 'logs'
base.mkdir(parents=True, exist_ok=True)
logs.mkdir(parents=True, exist_ok=True)

refs = {
  'vorflux/part7-1-facts': '646a83c1fc7c7a3e455a45c18d6054d5f7856ec9',
  'vorflux/part7-2-facts': 'e5479c8596c34f39edb7561483c1639b29f29534',
  'vorflux/part7-3-purge': '7a89230e7b89159b152b646b53949da4824681f0',
  'vorflux/part7-4-repair': '1957a298e00bd988612982095afd90e8867ad5b0',
  'vorflux/part7-5-repair': 'a0cc36747adedf18b1dcbd53c203316684a0835e',
}
base_suites = [line.strip() for line in Path('/var/tmp/sqlpin-39-suites.txt').read_text().splitlines() if line.strip()]
new_suites = [
  'test/rule1-meta-sql-pin.test.ts',
  'test/facts-recall-master-candidate-pin.test.ts',
  'test/facts-publication-ruling-j-sql-pin.test.ts',
  'test/facts-publication-ruling-k-sql-pin.test.ts',
]
suites = base_suites + new_suites

def get_counts(text):
    # Bun summary lines occur at the end. Absence is encoded separately.
    out = {}
    for key in ('pass', 'fail', 'error', 'skip'):
        matches = re.findall(rf'^\s*(\d+)\s+{key}\b', text, re.MULTILINE)
        out[key] = int(matches[-1]) if matches else 0
    out['total'] = out['pass'] + out['fail'] + out['error'] + out['skip']
    return out

result = {
  'schema': 'part7-sqlpin-census/rule-refresh-execution-v1',
  'method': 'serial one Bun process per suite; bun --no-env-file test --timeout=60000; outer timeout 300 seconds',
  'bun': subprocess.check_output(['bash', '-lc', 'export PATH="$HOME/.bun/bin:$PATH"; bun --version'], text=True).strip(),
  'refs': refs,
  'suites': suites,
  'results': {},
}
for ref, sha in refs.items():
    subprocess.run(['git', 'checkout', '--detach', '--force', sha], cwd=root, check=True, stdout=subprocess.DEVNULL)
    per_ref = {}
    for suite in suites:
        if not (root / suite).is_file():
            per_ref[suite] = {'status': 'ABSENT', 'reason': 'missing_on_exact_ref', 'caseCounts': {'kind': 'ABSENT'}}
            continue
        safe = suite.replace('/', '__')
        log_path = logs / f'{ref.replace("/", "__")}__{safe}.log'
        command = ['timeout', '300', 'bash', '-lc', f'export PATH="$HOME/.bun/bin:$PATH"; exec bun --no-env-file test --timeout=60000 ./{suite}']
        run = subprocess.run(command, cwd=root, text=True, capture_output=True)
        text = (run.stdout or '') + (('\n' if run.stdout and run.stderr else '') + (run.stderr or ''))
        log_path.write_text(text)
        counts = get_counts(text)
        if run.returncode == 124:
            status = 'TIMEOUT'
        elif counts['fail'] or counts['error'] or run.returncode != 0:
            status = 'FAIL'
        else:
            status = 'PASS'
        per_ref[suite] = {
            'status': status,
            'exitCode': run.returncode,
            'caseCounts': {'kind': 'EXECUTED', **counts},
            'log': str(log_path),
        }
        print(f'{ref}\t{suite}\t{status}\t{counts}\t{run.returncode}', flush=True)
    result['results'][ref] = per_ref
    Path(base / 'results.json').write_text(json.dumps(result, indent=2) + '\n')

Path(base / 'results.json').write_text(json.dumps(result, indent=2) + '\n')
print('wrote', base / 'results.json', flush=True)
