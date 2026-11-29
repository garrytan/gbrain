#!/usr/bin/env bash
# ao-arm.sh: run one NVIDIA-harness arm of the ontology-sql category (C1, NVIDIA's one-shot schema_only_sql control, or
# AO, its auto_ontology_sql arm) on one dataset and one model, with every model call metered by our proxy
# (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md, "Arms"). It is meant for a Ubicloud VM; it spends money
# and refuses to start without --paid and --budget-run-id.
#
#   eval/runner/ontology-sql/ao-arm.sh --arm C1|AO --dataset wwi|bird-minidev|fdabench-lite --model <model> \
#     --tasks <OsqlTask jsonl> --output <dir> --paid --budget-run-id <id> --budget-ledger <path> \
#     [--mode matched|as-shipped] [--ontology build|reuse] [--limit N] [--concurrency N] \
#     [--ao-concurrency anthropic=4,openai=8,...] [--work <dir>] [--keep-db] [--check-args]
#
# Models: claude-opus-5-5, particle:particle-1, gpt-6.2-sol (models.ts). --mode as-shipped is the Opus sensitivity row
# (Opus reasons, Sonnet helps, as NVIDIA's defaults have it). --check-args validates the arguments, prints the plan as
# JSON and exits 0 with nothing started, fetched or written.
#
# What a run does, in order:
#   1. Refuses (exit 2, "REFUSED <CODE>: ... Fix: ..." on stderr, no side effects) on a missing --paid or
#      --budget-run-id, a bad argument, an unwired dataset (beaver-dw needs MySQL wiring; ci-slice is not an NVIDIA
#      dataset) or a provider key the run needs that this shell lacks (checked with test -n, never printed).
#   2. Clones auto-ontology-eval, Auto-Ontology and NeMo Gym at the pins below under --work and checks out each pin;
#      refuses when auto-ontology-eval's pyproject.toml does not pin the same Auto-Ontology and Gym commits.
#   3. Installs Python 3.13 with uv and runs uv sync --locked in auto-ontology-eval.
#   4. Starts Postgres 17 with pgvector in Docker for Auto-Ontology's catalog (image PG_IMAGE, password in a 0600
#      env file for docker run; the random per-run catalog and read-only passwords do reach the argv of ao-env.ts
#      write and docker exec psql on this loopback-only VM), seeds the dataset with NVIDIA's seed script (--no-write-env where it has one), and gives
#      NVIDIA's harness a read-only view of the data: a Postgres role with default_transaction_read_only on and
#      statement_timeout 30s, or SQLite files with their write bits removed.
#   5. Starts eval/runner/harness-metering-proxy.ts with --ao-profile in its own process, joined to the open budget
#      run. Only the proxy holds real keys; every key name it does not need is unset in its environment (env -u, so
#      no value is ever on a command line).
#   6. Writes auto-ontology-eval's .env with ao-env.ts (proxy tokens only) and runs the ao-env.ts preflight on it,
#      which refuses unless every endpoint points at the proxy.
#   7. AO arm: builds the ontology once per dataset with ONTOLOGY_BUILDER_MODEL (main.py --skip-eval), unless
#      --ontology reuse finds this dataset's marker from an earlier build on this machine (pass --keep-db to keep
#      the catalog between runs).
#   8. Builds NVIDIA's task file and runs scripts/run_gym_arm.sh under env -i (no real key in its environment), with
#      NVIDIA's own AO-arm settings from main.py (policy call capped at 1024 output tokens, the arm's max_concurrency
#      equal to --concurrency) and no extra prompts (no sql_examples_csv or value_anchors_csv).
#   9. Writes NVIDIA's raw outputs to <output>/raw, our Prediction rows to <output>/predictions.jsonl
#      (ao-predictions.ts), and the proxy's request log, stored bodies and stats to <output>/proxy.
#
# VM egress allowlist (everything else, NVIDIA's gateways above all, should be blocked):
#   proxy upstreams, reached only by the proxy process: api.anthropic.com, api.openai.com, api.particle.ai,
#     api.voyageai.com
#   source and packages: github.com, codeload.github.com, objects.githubusercontent.com (clones, uv git dependencies,
#     uv's Python builds), pypi.org, files.pythonhosted.org
#   data: huggingface.co and its LFS/CDN hosts (cdn-lfs.huggingface.co, cas-bridge.xethub.hf.co) for FDABench;
#     drive.google.com, drive.usercontent.google.com and bird-bench.oss-cn-beijing.aliyuncs.com for BIRD mini-dev
#   containers: registry-1.docker.io, auth.docker.io, production.cloudflare.docker.com (Docker Hub)
#   blocked on purpose: inference-api.nvidia.com, integrate.api.nvidia.com, ai.api.nvidia.com (an unset endpoint's
#     fallback), usage-stats.ray.io (RAY_USAGE_STATS_ENABLED=0 is set as well)
#
# Not tested end to end here (no keys, no VM): steps 2 to 9. test/eval/ontology-sql-ao-arm.test.ts covers the
# argument checks and the refusal without --paid; the ao-env.ts preflight and the proxy route have their own tests.
set -euo pipefail
unset CDPATH

AOE_REPO=https://github.com/NVIDIA/auto-ontology-eval.git
AOE_PIN=871bb9244ae8efc57a950721e4496dbb4c3adbb5
AO_REPO=https://github.com/NVIDIA/auto-ontology.git
AO_PIN=e83ea37c74408bf1babdc6a2f75a0abd9f85f7a7
GYM_REPO=https://github.com/NVIDIA-NeMo/Gym.git
GYM_PIN=5d6429f5b1362af47954d8cf72f03cbe443ff941
PG_IMAGE=pgvector/pgvector:pg17
PG_CONTAINER=osql-ao-pg
SECRET_KEYS=(OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_GENERATIVE_AI_API_KEY GROQ_API_KEY VOYAGE_API_KEY PARTICLE_API_KEY NVIDIA_API_KEY UBICLOUD_API_KEY EXA_API_KEY AGENTRUN_API_KEY)

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

refuse() {  # <code> <message> <fix>
  echo "REFUSED $1: $2. Fix: $3" >&2
  exit 2
}

arm="" dataset="" model="" tasks="" output="" paid=0 run_id="" ledger="" mode=matched ontology=build
limit="" concurrency=3 ao_concurrency="" work="${HOME}/osql-ao-work" keep_db=0 check_args=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paid) paid=1; shift ;;
    --keep-db) keep_db=1; shift ;;
    --check-args) check_args=1; shift ;;
    --arm|--dataset|--model|--tasks|--output|--budget-run-id|--budget-ledger|--mode|--ontology|--limit|--concurrency|--ao-concurrency|--work)
      [[ $# -ge 2 ]] || refuse AO_ARM_BAD_ARGS "$1 needs a value" "see the usage at the top of eval/runner/ontology-sql/ao-arm.sh"
      case "$1" in
        --arm) arm="$2" ;; --dataset) dataset="$2" ;; --model) model="$2" ;; --tasks) tasks="$2" ;; --output) output="$2" ;;
        --budget-run-id) run_id="$2" ;; --budget-ledger) ledger="$2" ;; --mode) mode="$2" ;; --ontology) ontology="$2" ;;
        --limit) limit="$2" ;; --concurrency) concurrency="$2" ;; --ao-concurrency) ao_concurrency="$2" ;; --work) work="$2" ;;
      esac
      shift 2 ;;
    *) refuse AO_ARM_BAD_ARGS "unknown argument $1" "see the usage at the top of eval/runner/ontology-sql/ao-arm.sh" ;;
  esac
done

if [[ $paid -ne 1 || -z "$run_id" ]]; then
  refuse AO_ARM_NOT_PAID "this arm spends money and needs both --paid and --budget-run-id <id>" \
    "open a budget run with bun eval/runner/budget-ledger.ts open --runner ontology-sql-ao --budget-usd <cap>, then pass --paid --budget-run-id <id>"
fi
[[ -n "$ledger" ]] || refuse AO_ARM_BAD_ARGS "--budget-ledger is required" "pass the ledger the budget run is open in"
case "$arm" in
  C1) server=schema_only_sql aoe_arm=schema_only ;;
  AO) server=auto_ontology_sql aoe_arm=auto_ontology ;;
  *) refuse AO_ARM_BAD_ARGS "--arm must be C1 or AO, not '$arm'" "pass --arm C1 or --arm AO" ;;
esac
case "$dataset" in
  wwi) aoe_dataset=wideworldimporters ;;
  bird-minidev) aoe_dataset=bird ;;
  fdabench-lite) aoe_dataset=fdabench ;;
  beaver-dw) refuse AO_ARM_DATASET_UNWIRED "beaver-dw needs a MySQL data database and a read-only user, which this launcher does not set up yet" "leave beaver-dw out of the NVIDIA-harness arms until that wiring lands" ;;
  *) refuse AO_ARM_BAD_ARGS "--dataset must be wwi, bird-minidev or fdabench-lite, not '$dataset'" "pass one of those datasets" ;;
esac
case "$model" in
  claude-opus-5-5) model_key=ANTHROPIC_API_KEY ;;
  gpt-6.2-sol) model_key=OPENAI_API_KEY ;;
  particle:particle-1) model_key=PARTICLE_API_KEY ;;
  *) refuse AO_ARM_BAD_ARGS "--model must be claude-opus-5-5, gpt-6.2-sol or particle:particle-1, not '$model'" "pass a model under test from eval/runner/ontology-sql/models.ts" ;;
esac
case "$mode" in
  matched) ;;
  as-shipped) [[ "$model" == claude-opus-5-5 && "$arm" == AO ]] || refuse AO_ARM_BAD_ARGS "--mode as-shipped is the AO arm on claude-opus-5-5 only" "drop --mode, or pass --arm AO --model claude-opus-5-5" ;;
  *) refuse AO_ARM_BAD_ARGS "--mode must be matched or as-shipped" "pass --mode matched or --mode as-shipped" ;;
esac
case "$ontology" in build|reuse) ;; *) refuse AO_ARM_BAD_ARGS "--ontology must be build or reuse" "pass --ontology build or --ontology reuse" ;; esac
[[ "$concurrency" =~ ^[1-9][0-9]*$ ]] || refuse AO_ARM_BAD_ARGS "--concurrency must be a whole number of at least 1" "pass --concurrency 3"
[[ -z "$limit" || "$limit" =~ ^[1-9][0-9]*$ ]] || refuse AO_ARM_BAD_ARGS "--limit must be a whole number of at least 1" "drop --limit or pass a count"
[[ -n "$tasks" ]] || refuse AO_ARM_BAD_ARGS "--tasks is required" "pass the OsqlTask jsonl for --dataset, which ao-predictions.ts joins NVIDIA's rows to"
[[ -n "$output" ]] || refuse AO_ARM_BAD_ARGS "--output is required" "pass a fresh output directory"

# Keys the proxy needs: the model's provider, Opus's for the ontology build and the as-shipped helper, Voyage's for the AO arm.
needed_keys=("$model_key")
if [[ "$arm" == AO ]]; then
  needed_keys+=(VOYAGE_API_KEY)
  if [[ "$ontology" == build || "$mode" == as-shipped ]]; then needed_keys+=(ANTHROPIC_API_KEY); fi
fi
mapfile -t needed_keys < <(printf '%s\n' "${needed_keys[@]}" | sort -u)
ontology_shown=n/a
[[ "$arm" == AO ]] && ontology_shown="$ontology"

if [[ $check_args -eq 1 ]]; then
  printf '{"arm":"%s","server":"%s","dataset":"%s","aoe_dataset":"%s","model":"%s","mode":"%s","ontology":"%s","concurrency":%s,"limit":"%s","budget_run_id":"%s","keys_needed":"%s","pins":{"auto-ontology-eval":"%s","auto-ontology":"%s","gym":"%s"}}\n' \
    "$arm" "$server" "$dataset" "$aoe_dataset" "$model" "$mode" "$ontology_shown" "$concurrency" "$limit" "$run_id" "${needed_keys[*]}" "$AOE_PIN" "$AO_PIN" "$GYM_PIN"
  exit 0
fi

for k in "${needed_keys[@]}"; do
  test -n "${!k:-}" || refuse AO_ARM_KEY_MISSING "$k is not set in this shell" "export $k in the VM's environment before running (never on a command line)"
done
[[ ! -e "$output" ]] || refuse AO_ARM_BAD_ARGS "--output $output already exists" "pass a fresh output directory"
[[ -f "$tasks" ]] || refuse AO_ARM_BAD_ARGS "--tasks $tasks is not a file" "pass the OsqlTask jsonl for --dataset"
tasks="$(cd "$(dirname "$tasks")" && pwd)/$(basename "$tasks")"
if docker ps --format '{{.Names}}' | grep -qx "$PG_CONTAINER"; then
  refuse AO_ARM_DB_RUNNING "$PG_CONTAINER is already running, so this run cannot know its password" "docker rm -f $PG_CONTAINER (and docker volume rm osql-ao-pg-data for a fresh catalog), then rerun"
fi

mkdir -p "$output/raw" "$output/proxy" "$work"
output="$(cd "$output" && pwd)"
work="$(cd "$work" && pwd)"
started_db=0 proxy_pid=""
cleanup() {
  if [[ -n "$proxy_pid" ]]; then kill -TERM "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" 2>/dev/null || true; fi
  rm -f "$output/proxy/ready.json" "$work/aoe/.env" "$work/pg.env"
  if [[ $started_db -eq 1 && $keep_db -eq 0 ]]; then docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

# 2. Pinned sources.
checkout() {  # <repo> <dir> <pin>
  [[ -d "$2/.git" ]] || git clone --quiet --filter=blob:none "$1" "$2"
  git -C "$2" fetch --quiet origin "$3" 2>/dev/null || true
  git -C "$2" -c advice.detachedHead=false checkout --quiet "$3"
  [[ "$(git -C "$2" rev-parse HEAD)" == "$3" ]] || refuse AO_ARM_PIN "$2 is not at $3" "delete $2 and rerun"
}
checkout "$AOE_REPO" "$work/aoe" "$AOE_PIN"
checkout "$AO_REPO" "$work/auto-ontology" "$AO_PIN"
checkout "$GYM_REPO" "$work/gym" "$GYM_PIN"
grep -q "auto-ontology.git@$AO_PIN" "$work/aoe/pyproject.toml" || refuse AO_ARM_PIN "auto-ontology-eval at $AOE_PIN does not pin Auto-Ontology $AO_PIN" "change the pins in ao-arm.sh and the preregistration together"
grep -q "Gym.git@$GYM_PIN" "$work/aoe/pyproject.toml" || refuse AO_ARM_PIN "auto-ontology-eval at $AOE_PIN does not pin NeMo Gym $GYM_PIN" "change the pins in ao-arm.sh and the preregistration together"

# 3. Python.
uv python install 3.13 >/dev/null
(cd "$work/aoe" && env -i HOME="$HOME" PATH="$PATH" uv sync --locked --quiet)

# 4. Catalog database and the dataset's read-only data.
umask 077
pg_password="$(openssl rand -hex 16)"
reader_password="$(openssl rand -hex 16)"
printf 'POSTGRES_PASSWORD=%s\n' "$pg_password" > "$work/pg.env"
docker run -d --name "$PG_CONTAINER" --env-file "$work/pg.env" -p 127.0.0.1:5432:5432 -v osql-ao-pg-data:/var/lib/postgresql/data "$PG_IMAGE" >/dev/null
started_db=1
for _ in $(seq 1 60); do docker exec "$PG_CONTAINER" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec "$PG_CONTAINER" psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='auto_ontology'" | grep -q 1 \
  || docker exec "$PG_CONTAINER" psql -U postgres -qc "CREATE DATABASE auto_ontology"
docker exec "$PG_CONTAINER" psql -U postgres -d auto_ontology -qc "CREATE EXTENSION IF NOT EXISTS vector"
docker exec -i "$PG_CONTAINER" psql -U postgres -q -v ON_ERROR_STOP=1 -v pw="$pg_password" <<'SQL'
ALTER ROLE postgres PASSWORD :'pw';
SQL

base_env=(POSTGRES_HOST=localhost POSTGRES_PORT=5432 POSTGRES_USER=postgres "POSTGRES_PASSWORD=$pg_password" POSTGRES_DATABASE=auto_ontology RAY_USAGE_STATS_ENABLED=0 BIRD_INTERACT=false)
in_aoe() {  # run a command in auto-ontology-eval with only its .env (proxy tokens at most) and no real key
  (cd "$work/aoe" && env -i HOME="$HOME" PATH="$PATH" bash -c 'set -a; . ./.env; set +a; exec "$@"' bash "$@")
}
write_env() {  # <model> <mode> <arm>: auto-ontology-eval's .env, then the preflight
  local extra=() kv
  for kv in "${base_env[@]}" "CONNECTION_STRINGS=$connection_strings"; do extra+=(--set "$kv"); done
  bun "$REPO/eval/runner/ontology-sql/ao-env.ts" write --ready-file "$output/proxy/ready.json" --label ao --model "$1" --mode "$2" --arm "$3" \
    --out "$work/aoe/.env" ${extra[@]+"${extra[@]}"} >/dev/null
  bun "$REPO/eval/runner/ontology-sql/ao-env.ts" preflight --proxy-url "$proxy_url" --env-file "$work/aoe/.env"
}

printf '%s\n' "${base_env[@]}" > "$work/aoe/.env"
case "$aoe_dataset" in
  wideworldimporters)
    in_aoe uv run python scripts/seed/seed_wwi.py --database-name wideworldimporters --drop
    docker exec -i "$PG_CONTAINER" psql -U postgres -q -v ON_ERROR_STOP=1 -v pw="$reader_password" <<'SQL'
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'osql_reader') THEN CREATE ROLE osql_reader LOGIN; END IF; END $$;
ALTER ROLE osql_reader PASSWORD :'pw';
ALTER ROLE osql_reader SET default_transaction_read_only = on;
ALTER ROLE osql_reader SET statement_timeout = '30s';
GRANT CONNECT ON DATABASE wideworldimporters TO osql_reader;
SQL
    docker exec -i "$PG_CONTAINER" psql -U postgres -d wideworldimporters -q -v ON_ERROR_STOP=1 <<'SQL'
DO $$ DECLARE s text; BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema' LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO osql_reader', s);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO osql_reader', s);
  END LOOP;
END $$;
SQL
    connection_strings="postgresql://osql_reader:${reader_password}@localhost:5432/wideworldimporters"
    ;;
  bird|fdabench)
    if [[ "$aoe_dataset" == bird ]]; then in_aoe uv run python scripts/seed/seed_bird.py --splits mini-dev --no-write-env
    else in_aoe uv run python scripts/seed/seed_fdabench.py --no-write-env; fi
    mapfile -t dbs < <(find "$work/aoe/datasets/$aoe_dataset" -name '*.sqlite' | sort)
    [[ ${#dbs[@]} -gt 0 ]] || refuse AO_ARM_SEED "NVIDIA's seed script left no SQLite databases under datasets/$aoe_dataset" "read the seed script's output above"
    chmod a-w "${dbs[@]}"
    connection_strings="$(printf 'sqlite:///%s,' "${dbs[@]}")"
    connection_strings="${connection_strings%,}"
    ;;
esac

# 5. The metering proxy, the only process with real keys.
drop=()
for k in "${SECRET_KEYS[@]}"; do
  [[ " ${needed_keys[*]} " == *" $k "* ]] || drop+=(-u "$k")
done
ao_flags=(--ao-profile)
if [[ -n "$ao_concurrency" ]]; then ao_flags+=(--ao-concurrency "$ao_concurrency"); fi
env ${drop[@]+"${drop[@]}"} bun "$REPO/eval/runner/harness-metering-proxy.ts" --budget-ledger "$ledger" --budget-run-id "$run_id" \
  --cell-id "osql-$arm-$dataset-${model//:/-}-$mode" --labels ao --ready-file "$output/proxy/ready.json" \
  --request-log "$output/proxy/proxy-requests.jsonl" --bodies-dir "$output/proxy/proxy-bodies" "${ao_flags[@]}" \
  > "$output/proxy/stats.json" 2> "$output/proxy/proxy.log" &
proxy_pid=$!
for _ in $(seq 1 100); do
  [[ -s "$output/proxy/ready.json" ]] && break
  kill -0 "$proxy_pid" 2>/dev/null || refuse AO_ARM_PROXY "the metering proxy exited before it was ready" "read $output/proxy/proxy.log"
  sleep 0.2
done
[[ -s "$output/proxy/ready.json" ]] || refuse AO_ARM_PROXY "the metering proxy was not ready after 20 seconds" "read $output/proxy/proxy.log"
proxy_url="$(bun -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).url)' "$output/proxy/ready.json")"

# 7. The ontology, built once per dataset by ONTOLOGY_BUILDER_MODEL in matched mode.
marker="$work/ontology-$aoe_dataset-$AOE_PIN.done"
if [[ "$arm" == AO ]]; then
  if [[ "$ontology" == build ]]; then
    write_env claude-opus-5-5 matched AO
    in_aoe uv run python main.py --database-name "$aoe_dataset" --skip-eval
    date -u +%FT%TZ > "$marker"
  else
    [[ -f "$marker" ]] || refuse AO_ARM_NO_ONTOLOGY "no ontology was built for $aoe_dataset on this machine" "rerun with --ontology build"
  fi
fi

# 8. NVIDIA's harness, one arm.
write_env "$model" "$mode" "$arm"
data_dir="$work/aoe/resources_servers/$server/data"
rm -f "$data_dir/tasks_metrics.json" "$data_dir/tasks_prepare.jsonl" "$data_dir/tasks_metrics_conflict.json"
in_aoe uv run python scripts/build_gym_tasks.py --dataset "$aoe_dataset" --arm "$aoe_arm" ${limit:+--limit "$limit"}
gym_args=()
if [[ "$arm" == AO ]]; then
  gym_args+=(--max-output-tokens 1024 "+auto_ontology_sql_resources_server.resources_servers.auto_ontology_sql.max_concurrency=$concurrency")
fi
(cd "$work/aoe" && env -i HOME="$HOME" PATH="$PATH" GYM_CONCURRENCY="$concurrency" RAY_USAGE_STATS_ENABLED=0 \
  scripts/run_gym_arm.sh "$server" "$output/raw/$aoe_dataset.jsonl" ${gym_args[@]+"${gym_args[@]}"})

# 9. Our rows.
bun "$REPO/eval/runner/ontology-sql/ao-predictions.ts" --raw "$output/raw/$aoe_dataset.jsonl" --tasks "$tasks" --arm "$arm" \
  --model "$model" --evidence-condition with-evidence --out "$output/predictions.jsonl"
printf '{"arm":"%s","dataset":"%s","model":"%s","mode":"%s","budget_run_id":"%s","pins":{"auto-ontology-eval":"%s","auto-ontology":"%s","gym":"%s"},"gbrain_evals":"%s"}\n' \
  "$arm" "$dataset" "$model" "$mode" "$run_id" "$AOE_PIN" "$AO_PIN" "$GYM_PIN" "$(git -C "$REPO" rev-parse HEAD)" > "$output/run.json"
echo "ao-arm: $arm $dataset $model done; predictions in $output/predictions.jsonl"
