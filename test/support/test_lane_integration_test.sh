#!/bin/bash
# Integration test for bin/test-lane telemetry output.
# Runs a tiny test file and verifies the expected output patterns.
#
# Usage: bash test/support/test_lane_integration_test.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$PROJECT_DIR"

PASS=0
FAIL=0

assert_match() {
  local label="$1"
  local pattern="$2"
  local text="$3"
  if echo "$text" | grep -qE "$pattern"; then
    echo "  ✓ $label"
    PASS=$((PASS + 1))
  else
    echo "  ✗ $label (pattern not found: $pattern)"
    FAIL=$((FAIL + 1))
  fi
}

assert_file_exists() {
  local label="$1"
  local path="$2"
  if [ -f "$path" ]; then
    echo "  ✓ $label"
    PASS=$((PASS + 1))
  else
    echo "  ✗ $label (file not found: $path)"
    FAIL=$((FAIL + 1))
  fi
}

echo "═══════════════════════════════════════════════════"
echo "  bin/test-lane integration test"
echo "═══════════════════════════════════════════════════"

# Run a small test file and capture output
echo ""
echo "Running: bin/test-lane test/models/user_test.rb"
OUTPUT=$(script -q /dev/null bin/test-lane test/models/user_test.rb 2>&1) || true

echo ""
echo "Checking timing header..."
assert_match "Shows lane info" "Test lane: lane_[ab]" "$OUTPUT"
assert_match "Shows start time" "Test run started:" "$OUTPUT"
assert_match "Shows free memory" "Free memory:" "$OUTPUT"
assert_match "Shows DB connections" "Active test DB connections:" "$OUTPUT"
assert_match "Shows worker count" "Workers:" "$OUTPUT"

echo ""
echo "Checking summary table..."
assert_match "Shows TEST RUN SUMMARY" "TEST RUN SUMMARY" "$OUTPUT"
assert_match "Shows total tests" "Total tests" "$OUTPUT"
assert_match "Shows duration" "Duration" "$OUTPUT"
assert_match "Shows throughput" "Throughput" "$OUTPUT"
assert_match "Shows workers row" "Workers.*parallel" "$OUTPUT"

echo ""
echo "Checking timing footer..."
assert_match "Shows pass/fail footer" "(PASSED|FAILED)" "$OUTPUT"

echo ""
echo "Checking JSON output..."
assert_file_exists "JSON summary exists" "log/test_runs/latest.json"

# Validate JSON is parseable
if [ -f "log/test_runs/latest.json" ]; then
  REAL_PATH=$(readlink "log/test_runs/latest.json" 2>/dev/null || echo "latest.json")
  JSON_FILE="log/test_runs/$REAL_PATH"
  if python3 -c "import json; json.load(open('$JSON_FILE'))" 2>/dev/null; then
    echo "  ✓ JSON is valid"
    PASS=$((PASS + 1))
  else
    echo "  ✗ JSON is not valid"
    FAIL=$((FAIL + 1))
  fi
fi

echo ""
echo "═══════════════════════════════════════════════════"
echo "  Results: $PASS passed, $FAIL failed"
echo "═══════════════════════════════════════════════════"

if [ "$FAIL" -gt 0 ]; then
  exit 1
fi
