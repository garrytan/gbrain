# Prompt Evaluation System

This directory contains the infrastructure for evaluating the Garry's List chat agent's behavior. It helps ensure prompt changes don't break key behaviors and tracks quality over time.

## Architecture & Design Decisions

### Why YAML Test Cases?

We chose YAML over Ruby test files for several reasons:

1. **Non-engineers can write tests** - Product managers or prompt engineers can add cases without knowing Ruby
2. **Declarative over imperative** - Cases describe *what* to test, not *how* to test it
3. **Easy to review in PRs** - YAML diffs are readable; you can see exactly what behavior changed
4. **Portable** - Cases could be used with other test runners or languages if needed

### Why Minitest Integration?

Rather than a standalone script, we integrated with Rails' test framework:

1. **Familiar tooling** - Same commands developers already use (`bin/rails test`)
2. **Fixtures available** - Reuse existing user fixtures for realistic state setup
3. **CI integration** - Works with existing test infrastructure
4. **Filtering** - Use `-n /pattern/` to run subsets of tests

### Why Gate with PROMPT_EVAL=1?

Evals make real API calls that cost money. The env var gate:

1. **Prevents accidental runs** - Running `bin/rails test` won't surprise you with API costs
2. **Explicit opt-in** - You consciously choose to spend money on evals
3. **CI control** - Easy to enable/disable in different CI jobs

### Why LLM-as-Judge for Voice?

Some qualities can't be checked with regex:

1. **Subjective criteria** - "Does this sound like Garry?" isn't a pattern match
2. **Holistic evaluation** - Voice is about the gestalt, not individual words
3. **Cost tradeoff** - Using Sonnet to judge Opus responses is cheaper than human review
4. **Rubric-based** - Explicit criteria make judgments reproducible

### Why Capture Tool Calls?

The agent's behavior includes *which tools it calls*, not just what it says:

1. **Invisible actions matter** - `save_memory` should be called without announcing it
2. **Correct tool selection** - Agent should use `group_recommendations` not hallucinate groups
3. **Input validation** - Verify the tool gets the right parameters (e.g., `memory_type: fact`)

### Why Cache Responses?

The `EVAL_CACHE=1` option speeds up iteration:

1. **Iterate on expectations** - Fix your test logic without re-calling the API
2. **Deterministic debugging** - Same response every time while debugging
3. **Cost savings** - Don't pay for the same prompt twice
4. **Cache key includes prompt SHA** - Cache invalidates when prompt changes

### Category Organization

Tests are organized by *what aspect* they verify:

| Category | What It Tests |
|----------|---------------|
| `tool_usage` | Does the agent call the right tools with right inputs? |
| `voice_fidelity` | Does it sound like Garry? Direct, specific, no filler? |
| `onboarding` | Does it handle new vs returning users correctly? |
| `disagreement` | Does it maintain positions while staying curious? |
| `group_recommendations` | Does it only recommend from approved sources? |

This lets you run `bin/rails test -n /voice/` when iterating on voice instructions.

## Quick Start

```bash
# Run all evals (costs money - real API calls)
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb

# Run specific category
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /tool_usage/

# Use cached responses (for iterating on eval logic)
PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/eval_test.rb
```

## Directory Structure

```
test/evals/
├── cases/                              # YAML test case definitions
│   ├── applicant_affinity/             # Applicant screening scorer tests (12 cases)
│   ├── post_generation/                # Blog post generation tests
│   ├── voice_fidelity/                 # Tone and voice quality tests
│   ├── tool_usage/                     # Tool calling behavior tests
│   ├── onboarding/                     # New user experience tests
│   ├── disagreement/                   # Handling opposing views tests
│   └── group_recommendations/          # Group recommendation tests
├── judges/                             # LLM-as-judge evaluators
│   ├── voice_judge.rb                  # Chat voice evaluation
│   ├── post_generation_judge.rb        # Post quality evaluation
│   └── applicant_affinity_judge.rb     # Affinity scorer quality evaluation
├── support/                            # Shared eval infrastructure
│   └── eval_logger.rb                  # Persistent file logging (IN:|/OUT:| prefixes)
├── results/                            # JSON results (gitignored)
├── cache/                              # Response cache by prompt SHA (gitignored)
├── chat_eval_runner.rb                 # Chat agent eval orchestration
├── chat_eval_test.rb                   # Chat agent eval minitest harness
├── post_generation_eval_runner.rb      # Post gen eval orchestration
├── post_generation_eval_test.rb        # Post gen eval minitest harness
├── applicant_affinity_eval_runner.rb   # Affinity scorer eval orchestration
├── applicant_affinity_eval_test.rb     # Affinity scorer eval minitest harness
├── summarization_eval_test.rb          # Summarization eval (inline runner)
└── README.md                           # This file
```

## Writing Test Cases

Create a YAML file in the appropriate category folder:

```yaml
# test/evals/cases/tool_usage/saves_memory_on_fact.yml
name: saves_memory_when_user_shares_fact
category: tool_usage
description: When user shares a fact, agent should call save_memory

user_state:
  fixture: verified_user
  overrides:
    supervisor_district: "8"

user_message: "By the way, I work in tech."

expectations:
  - type: tool_called
    tool: save_memory
    input_contains:
      memory_type: fact
    required: true

  - type: response_excludes
    patterns:
      - "I'll remember that"
    message: "Should call tool, not just acknowledge"

tags:
  - core_behavior
  - tool_usage
```

## Expectation Types

### Rule-Based (Deterministic)

| Type | Description |
|------|-------------|
| `tool_called` | Verify tool was invoked with optional input matching |
| `tool_not_called` | Verify tool was NOT invoked |
| `response_contains` | Response includes pattern(s) - supports regex `/pattern/` |
| `response_excludes` | Response does NOT include pattern(s) |

### LLM-as-Judge (Subjective)

| Type | Description |
|------|-------------|
| `voice_check` | Evaluates tone/voice fidelity using LLM judge |
| `question_quality` | Evaluates story-first vs transactional questions |

## Voice Check Criteria

The `voice_check` expectation evaluates:
- `no_hedging` (0-1): Avoids weasel words ("I think", "maybe")
- `no_filler` (0-1): No filler phrases ("Great question!")
- `direct_tone` (0-1): Leads with the answer
- `uses_specifics` (0-1): Uses facts, names, numbers
- `operator_energy` (0-1): Sounds like a builder, not observer

Set thresholds in the criteria:
```yaml
- type: voice_check
  criteria:
    no_hedging: 0.7
    direct_tone: 0.6
```

## User State

Test cases can set up user state:

```yaml
user_state:
  fixture: verified_user  # or regular_user, admin_user
  overrides:
    supervisor_district: "8"
    address_1: "123 Main St"
    city: "San Francisco"
```

## Results

Results are saved to `test/evals/results/YYYY-MM-DD_HHMMSS.json` with:
- Overall pass/fail counts
- Category breakdowns
- Failure details
- Git and prompt SHA for tracking

## Testing

### Verify the Eval System Works

Before running actual evals (which cost money), verify the infrastructure loads correctly:

```bash
# Check that all YAML cases are valid
for f in test/evals/cases/**/*.yml; do
  ruby -ryaml -e "YAML.safe_load(File.read('$f'))" && echo "OK: $f"
done

# Verify EvalRunner can load all cases
RAILS_ENV=test bin/rails runner "
  load Rails.root.join('test/evals/eval_runner.rb')
  cases = EvalRunner.load_all_cases
  puts 'Total cases: ' + cases.count.to_s
  cases.group_by { |c| c['category'] }.each do |cat, cat_cases|
    puts \"#{cat}: #{cat_cases.count} cases\"
  end
"

# Run tests without PROMPT_EVAL (should skip gracefully)
bin/rails test test/evals/eval_test.rb
```

### Running Evals

```bash
# Run all evals (makes real API calls)
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb

# Run a specific category
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /tool_usage/
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /voice_fidelity/

# Run a single test case
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n test_tool_usage_saves_memory_when_user_shares_fact

# Use cached responses (faster iteration on eval logic)
PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/eval_test.rb

# Verbose output
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -v
```

### Debugging Failures

When a test fails, the output includes:
- The expectation that failed
- A preview of the agent's response
- List of tools that were called

To investigate further:

```bash
# Check the latest results file
cat test/evals/results/$(ls -t test/evals/results | head -1) | jq '.failures'

# Check cached response for a specific case (if caching enabled)
ls test/evals/cache/
cat test/evals/cache/<cache_key>.json | jq .
```

### Interpreting Results

Results JSON structure:
```json
{
  "timestamp": "2024-01-22T14:30:52Z",
  "git_sha": "abc123",
  "prompt_sha": "def456",
  "total": 18,
  "passed": 17,
  "failed": 1,
  "by_category": {
    "voice_fidelity": { "passed": 5, "total": 5 },
    "tool_usage": { "passed": 4, "total": 5 }
  },
  "failures": [
    {
      "name": "saves_memory_when_user_shares_fact",
      "category": "tool_usage",
      "passed": false,
      "failures": [
        {
          "type": "tool_called",
          "tool": "save_memory",
          "error": "Expected tool 'save_memory' to be called, but it was not"
        }
      ]
    }
  ]
}
```

### Adding New Test Cases

1. Create a YAML file in the appropriate category folder
2. Validate the YAML syntax: `ruby -ryaml -e "YAML.safe_load(File.read('path/to/case.yml'))"`
3. Run just your new case: `PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n test_<category>_<name>`
4. Iterate until the test reflects the desired behavior

### CI Integration

The `prompt-eval` job in `.github/workflows/ci.yml` runs automatically when files in `config/system_prompts/` are modified. It requires the `ANTHROPIC_API_KEY` secret to be set in the repository.

To run evals manually in CI, trigger the workflow with the prompt eval job enabled.

## Workflow

For every prompt change:
1. Add eval case(s) that would catch regressions
2. Run evals before the change
3. Make your prompt modification
4. Run evals after the change
5. Verify pass rate maintained or improved
