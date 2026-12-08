#!/usr/bin/env bash
# ship-remote-tests.sh — run the unit suite on GitHub's on-demand cloud
# runners instead of locally, and block until it finishes with a real
# pass/fail exit code.
#
# WHY: a local machine running many Conductor agents at once gets CPU/memory
# saturated (observed: load avg 120 on 16 cores, ~15 sibling `bun test`
# processes). The PGLite WASM test suite then OOMs (8-shard) or crawls
# (~12min for 1/3 of files vs ~85s normally). The suite already runs on
# GitHub's ephemeral runners on every PR push; this script makes a local
# caller (human or agent, e.g. /ship Step 5) AWAIT that cloud run exactly
# like a local `bun run test` — push, dispatch (or reuse/attach to an
# existing run on HEAD), and watch with `gh run watch --interval 30`.
#
# USAGE:
#   scripts/ship-remote-tests.sh [--workflow test.yml] [--branch <name>]
#                                [--no-push] [--ref <sha>] [--force]
#
# EXIT: mirrors the GitHub run — 0 on success, non-zero on failure (so it
# drops into a test gate unchanged). 2 = usage/precondition error.
#
# REQUIRES: `gh` authenticated; the workflow must declare `workflow_dispatch:`
# (test.yml does as of v0.41.32.0).
set -euo pipefail

WORKFLOW="test.yml"
BRANCH=""
DO_PUSH=1
REF=""
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --workflow) WORKFLOW="$2"; shift 2 ;;
    --branch)   BRANCH="$2"; shift 2 ;;
    --ref)      REF="$2"; shift 2 ;;
    --no-push)  DO_PUSH=0; shift ;;
    --force)    FORCE=1; shift ;;
    -h|--help)
      sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "ship-remote-tests: unknown arg '$1'" >&2; exit 2 ;;
  esac
done

command -v gh >/dev/null 2>&1 || { echo "ship-remote-tests: gh CLI not found" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "ship-remote-tests: jq not found" >&2; exit 2; }
gh auth status >/dev/null 2>&1 || { echo "ship-remote-tests: gh not authenticated — run 'gh auth login'" >&2; exit 2; }

[ -n "$BRANCH" ] || BRANCH="$(git branch --show-current 2>/dev/null || true)"
[ -n "$BRANCH" ] || { echo "ship-remote-tests: could not determine branch (detached HEAD?) — pass --branch" >&2; exit 2; }

if [ "$DO_PUSH" = "1" ] && [ -z "$REF" ] && [ "$FORCE" = "0" ]; then
  if [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then
    echo "ship-remote-tests: working tree has uncommitted changes — commit first, or pass --no-push / --force" >&2
    exit 2
  fi
fi

if [ "$DO_PUSH" = "1" ]; then
  echo "ship-remote-tests: pushing $BRANCH ..." >&2
  git push -u origin "$BRANCH"
fi

# Dispatch against the branch (or an explicit ref). Requires workflow_dispatch
# on the workflow. Resolve the exact target commit SHA for --ref or --branch
# (never falling back to local HEAD when --branch names another branch).
REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)"
if [ -n "$REF" ]; then
  HEAD_SHA="$(git rev-parse "$REF")"
elif [ "$DO_PUSH" = "1" ]; then
  HEAD_SHA="$(git rev-parse --verify "refs/heads/$BRANCH" 2>/dev/null || git rev-parse HEAD)"
else
  HEAD_SHA=""
  if [ -n "$REPO" ]; then
    remote_sha="$(gh api "repos/$REPO/commits/heads/$BRANCH" --jq .sha 2>/dev/null || true)"
    if [[ "$remote_sha" =~ ^[0-9a-f]{40}$ ]]; then
      HEAD_SHA="$remote_sha"
    else
      echo "ship-remote-tests: could not verify remote HEAD for branch '$BRANCH' in $REPO — check GitHub API access or pass --ref" >&2
      exit 2
    fi
  else
    HEAD_SHA="$(git rev-parse --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || git rev-parse --verify "refs/heads/$BRANCH" 2>/dev/null || true)"
    if [ -z "$HEAD_SHA" ]; then
      echo "ship-remote-tests: could not resolve commit for branch '$BRANCH' — fetch origin or pass --ref" >&2
      exit 2
    fi
  fi
fi

RUN_ID=""
FULL_JOB=""
case "$WORKFLOW" in
  test.yml) FULL_JOB="full-suite" ;;
  e2e.yml)  FULL_JOB="e2e-full-suite" ;;
esac

PRE_RUN_IDS="[]"
PRE_DISPATCH_OK=0
if [ -n "$REPO" ]; then
  if existing_json="$(gh api "repos/$REPO/actions/workflows/$WORKFLOW/runs?head_sha=$HEAD_SHA&event=workflow_dispatch&per_page=20" 2>/dev/null)"; then
    PRE_RUN_IDS="$(printf '%s' "$existing_json" | jq -c --arg sha "$HEAD_SHA" '[.workflow_runs[] | select(.head_sha == $sha) | .id]')"
    PRE_DISPATCH_OK=1
    # Only reuse/attach for workflows whose full-profile jobs we can verify (test.yml, e2e.yml).
    # Other workflows (e.g. upgrade-matrix.yml) may take custom inputs and always dispatch fresh.
    if [ "$FORCE" = "0" ] && [ -n "$FULL_JOB" ]; then
      # Reuse an already-passed full run or attach to an already-active full run on HEAD_SHA.
      # Stops at the newest completed non-diagnostic failure/timed_out run (matching ci-reuse.ts).
      while IFS='|' read -r cand_id cand_status cand_conclusion cand_url; do
        [ -n "$cand_id" ] && [ "$cand_id" != "-" ] || continue
        if [ "$cand_status" != "completed" ]; then
          jobs_json="$(gh api --paginate "repos/$REPO/actions/runs/$cand_id/jobs?per_page=100" 2>/dev/null)" || continue
          is_diag="$(printf '%s' "$jobs_json" | jq -s --arg job "$FULL_JOB" 'any(.[].jobs[]?; ((.name == "full-suite-not-run" or .name == "Native-only result (full CI not run)" or .name == "unit-suite-not-run" or .name == "race-hunt") and .conclusion != "skipped") or (.name == $job and .conclusion == "skipped") or ($job == "full-suite" and (.name == "typecheck" or .name == "verify" or .name == "gitleaks") and .conclusion == "skipped"))')"
          [ "$is_diag" = "true" ] && continue
          has_full_signal="$(printf '%s' "$jobs_json" | jq -s --arg job "$FULL_JOB" 'any(.[].jobs[]?; .conclusion != "skipped" and (($job == "full-suite" and (.name == "full-suite" or .name == "typecheck" or .name == "verify" or .name == "gitleaks" or .name == "dependency-audit")) or ($job == "e2e-full-suite" and (.name == "e2e-full-suite" or .name == "prepare-e2e" or .name == "JSONB parity (#2339 regression guard)" or .name == "Tier 1 (Mechanical)"))))')"
          [ "$has_full_signal" = "true" ] || continue
          RUN_ID="$cand_id"
          echo "ship-remote-tests: attaching to already-active $WORKFLOW run $RUN_ID ($cand_status) on ${HEAD_SHA:0:8}  $cand_url" >&2
          break
        fi
        case "$cand_conclusion" in
          cancelled|skipped|neutral) continue ;;
        esac
        jobs_json="$(gh api --paginate "repos/$REPO/actions/runs/$cand_id/jobs?per_page=100" 2>/dev/null)" || break
        is_diag="$(printf '%s' "$jobs_json" | jq -s --arg job "$FULL_JOB" 'any(.[].jobs[]?; ((.name == "full-suite-not-run" or .name == "Native-only result (full CI not run)" or .name == "unit-suite-not-run" or .name == "race-hunt") and .conclusion != "skipped") or (.name == $job and .conclusion == "skipped") or ($job == "full-suite" and (.name == "typecheck" or .name == "verify" or .name == "gitleaks") and .conclusion == "skipped"))')"
        [ "$is_diag" = "true" ] && continue
        if [ "$cand_conclusion" = "success" ]; then
          full_ok="$(printf '%s' "$jobs_json" | jq -s --arg job "$FULL_JOB" '[.[].jobs[]? | select(.name == $job and .conclusion == "success")] | length')"
          if [ "$full_ok" = "1" ]; then
            echo "ship-remote-tests: REUSE PASS $WORKFLOW run $cand_id ($FULL_JOB) on ${HEAD_SHA:0:8}  $cand_url" >&2
            exit 0
          fi
          continue
        fi
        # Newest completed full-profile run failed or timed_out: dispatch fresh instead of reusing an older pass.
        break
      done < <(printf '%s' "$existing_json" | jq -r --arg sha "$HEAD_SHA" '[.workflow_runs[] | select(.head_sha == $sha)] | sort_by(.id) | reverse | .[] | [(.id | tostring), (.status // "-"), (.conclusion // "-"), (.html_url // "-")] | map(if . == "" then "-" else . end) | join("|")')
    fi
  fi

  # Before dispatching a new full run of test.yml or e2e.yml, refuse if cheap-tier pull_request Test failed on HEAD_SHA.
  if [ "$FORCE" = "0" ] && [ -z "$RUN_ID" ] && { [ "$WORKFLOW" = "test.yml" ] || [ "$WORKFLOW" = "e2e.yml" ]; }; then
    if cheap_json="$(gh api "repos/$REPO/actions/workflows/test.yml/runs?head_sha=$HEAD_SHA&event=pull_request&per_page=10" 2>/dev/null)"; then
      cheap_line="$(printf '%s' "$cheap_json" | jq -r --arg sha "$HEAD_SHA" '[.workflow_runs[] | select(.head_sha == $sha and .status == "completed")] | sort_by(.id) | reverse | .[0] | if . then [(.id | tostring), (.conclusion // "-"), (.html_url // "-")] | map(if . == "" then "-" else . end) | join("|") else "" end')"
      if [ -n "$cheap_line" ]; then
        IFS='|' read -r cheap_id cheap_conclusion cheap_url <<< "$cheap_line"
        if [ "$cheap_conclusion" = "failure" ] || [ "$cheap_conclusion" = "timed_out" ]; then
          echo "ship-remote-tests: cheap-tier Test run $cheap_id concluded $cheap_conclusion on ${HEAD_SHA:0:8} ($cheap_url); fix cheap-tier before dispatching $WORKFLOW (or pass --force)" >&2
          exit 1
        fi
      fi
    fi
  fi
fi

if [ -z "$RUN_ID" ]; then
  echo "ship-remote-tests: dispatching $WORKFLOW on $BRANCH @ ${HEAD_SHA:0:8} ..." >&2
  DISPATCH_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  dispatch_out="$(gh workflow run "$WORKFLOW" --ref "${REF:-$BRANCH}" 2>&1)"
  if [[ "$dispatch_out" =~ /actions/runs/([0-9]+) ]]; then
    RUN_ID="${BASH_REMATCH[1]}"
  fi

  # Poll for the newly dispatched run to register when gh workflow run did not return a run URL.
  # Exclude pre-existing run IDs when PRE_DISPATCH_OK=1; otherwise fail closed unless createdAt >= DISPATCH_TS.
  if [ -z "$RUN_ID" ]; then
    for _ in $(seq 1 30); do
      list_json="$(gh run list --workflow "$WORKFLOW" --branch "$BRANCH" \
        --event workflow_dispatch --limit 10 \
        --json databaseId,headSha,status,createdAt 2>/dev/null || echo '[]')"
      if [ "$PRE_DISPATCH_OK" = "1" ]; then
        RUN_ID="$(printf '%s' "$list_json" | jq -r --arg sha "$HEAD_SHA" --argjson pre "$PRE_RUN_IDS" '[.[] | select(.headSha == $sha and (.databaseId as $id | ($pre | index($id) | not)))] | sort_by(.databaseId) | last | .databaseId // ""')"
      else
        RUN_ID="$(printf '%s' "$list_json" | jq -r --arg sha "$HEAD_SHA" --arg since "$DISPATCH_TS" '[.[] | select(.headSha == $sha and ((.createdAt // "") >= $since))] | sort_by(.databaseId) | last | .databaseId // ""')"
      fi
      [ -n "$RUN_ID" ] && [ "$RUN_ID" != "null" ] && break
      sleep 3
    done
  fi

  if [ -z "$RUN_ID" ] || [ "$RUN_ID" = "null" ]; then
    echo "ship-remote-tests: could not identify the newly dispatched run after 90s." >&2
    echo "  Check manually: gh run list --workflow $WORKFLOW --branch $BRANCH" >&2
    exit 2
  fi
fi

RUN_URL="$(gh run view "$RUN_ID" --json url -q .url 2>/dev/null || echo "")"
echo "ship-remote-tests: watching run $RUN_ID  $RUN_URL" >&2

# Block until the cloud run finishes; mirror its pass/fail as our exit code.
if gh run watch "$RUN_ID" --interval 30 --exit-status; then
  if [ -n "$FULL_JOB" ] && [ -n "$REPO" ]; then
    jobs_json="$(gh api --paginate "repos/$REPO/actions/runs/$RUN_ID/jobs?per_page=100" 2>/dev/null || true)"
    full_ok="$(printf '%s' "$jobs_json" | jq -s --arg job "$FULL_JOB" '[.[].jobs[]? | select(.name == $job and .conclusion == "success")] | length' 2>/dev/null || echo 0)"
    if [ "$full_ok" != "1" ]; then
      echo "ship-remote-tests: FAIL — run $RUN_ID finished green without passing $FULL_JOB (diagnostic dispatch?): $RUN_URL" >&2
      exit 1
    fi
  fi
  echo "ship-remote-tests: PASS  $RUN_URL" >&2
  exit 0
else
  rc=$?
  echo "ship-remote-tests: FAIL (exit $rc)  $RUN_URL" >&2
  echo "--- failed logs ---" >&2
  gh run view "$RUN_ID" --log-failed 2>/dev/null | tail -120 >&2 || true
  exit "$rc"
fi
