cd /code/garrytan/gbrain
bun run typecheck > /var/tmp/c1/rs/tc.log 2>&1; echo "typecheck rc=$?"
bun test --timeout=60000 $(cat /var/tmp/c1/rs/units.txt) > /var/tmp/c1/rs/units.log 2>&1; echo "units rc=$?"; grep -E "^\s*[0-9]+ (pass|fail|skip)" /var/tmp/c1/rs/units.log
bun run check:regen-all > /var/tmp/c1/rs/cra.log 2>&1; echo "regen-check rc=$?"
bun run check:engine-sql-ratchet > /var/tmp/c1/rs/esr.log 2>&1; echo "engine-sql-ratchet rc=$?"
bun run check:postgres-lanes > /var/tmp/c1/rs/pgl.log 2>&1; echo "pg-lanes rc=$?"
bash scripts/run-verify-parallel.sh > /var/tmp/c1/rs/verify.log 2>&1; echo "verify rc=$?"; tail -5 /var/tmp/c1/rs/verify.log
bash scripts/ci-census-tests.sh --run > /var/tmp/c1/rs/census.log 2>&1; echo "census rc=$?"; grep -E "^\s*[0-9]+ (pass|fail|skip)" /var/tmp/c1/rs/census.log; awk '/^test\/.*\.test\.ts:$/{f=$0} /^\(fail\)/{if(!seen[$0]++)print f}' /var/tmp/c1/rs/census.log | sort | uniq -c
