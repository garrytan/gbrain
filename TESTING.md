# Testing Guide

## Test Categories

| Category | Location | What It Tests |
|----------|----------|---------------|
| Unit Tests | `test/` | Models, services, jobs |
| Eval Tests | `test/evals/` | LLM behavior (real API calls) |
| Integration | `test/integration/` | End-to-end flows |

## Running Tests

```bash
# All unit tests
bin/rails test

# Specific file
bin/rails test test/services/content_bundle_builder_test.rb

# Specific test by name
bin/rails test test/services/post_generation_service_test.rb -n test_format_available_tweets_filters_out_pure_retweets

# Verbose output
bin/rails test test/services/content_bundle_completeness_test.rb -v
```

## Eval Tests (LLM Behavior)

Eval tests make real API calls to verify Claude behaves correctly. They cost money.

```bash
# Run all evals
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb

# Run specific category
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /tool_usage/
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /voice_fidelity/

# Use cached responses (faster iteration)
PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/eval_test.rb

# Post generation evals
PROMPT_EVAL=1 bin/rails test test/evals/post_generation_eval_test.rb
```

### Eval Categories

| Category | What It Tests |
|----------|---------------|
| `tool_usage` | Correct tool calls (save_memory, update_profile, etc.) |
| `voice_fidelity` | Sounds like Garry - direct, specific, no filler |
| `onboarding` | New vs returning user handling |
| `disagreement` | Maintains positions while staying curious |
| `group_recommendations` | Only recommends from approved sources |
| `post_generation` | Blog post quality, tweet embeds, citations |

## Key Test Files

### Content Bundle Pipeline

```bash
# Bundle building logic
bin/rails test test/services/content_bundle_builder_test.rb

# Comprehensive bundle content gathering
bin/rails test test/services/content_bundle_completeness_test.rb
```

**ContentBundleCompletenessTest** covers:
- Thread tweets inclusion
- Linked articles from all thread tweets
- Media from all thread tweets
- Quote tweets and their threads
- Links from quoted tweets
- Media from quoted tweets
- OG images from articles
- Full article text in generation
- Repost filtering (RT vs original)
- Complex multi-source scenarios

### Post Generation

```bash
# RT filtering, tweet handling
bin/rails test test/services/post_generation_service_test.rb

# LLM-generated post quality (eval)
PROMPT_EVAL=1 bin/rails test test/evals/post_generation_eval_test.rb
```

**PostGenerationServiceTest** covers:
- Pure RTs filtered from available tweets
- Quote tweets with commentary kept
- No duplicate tweet embeds

### Other Services

```bash
bin/rails test test/services/thread_ingestion_service_test.rb
bin/rails test test/services/x_api_service_test.rb
bin/rails test test/services/content_bundle_formatter_test.rb
bin/rails test test/services/channel_classification_service_test.rb
```

## Writing New Tests

### Unit Tests (Services)

```ruby
# test/services/my_service_test.rb
require "test_helper"

class MyServiceTest < ActiveSupport::TestCase
  test "does the thing" do
    result = MyService.new(input).call
    assert_equal expected, result
  end
end
```

### Eval Tests (LLM)

1. Create YAML case in `test/evals/cases/<category>/`
2. Define user state, message, and expectations
3. Run: `PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n test_<category>_<name>`

See `test/evals/README.md` for full documentation.

## Test Conventions

1. **Always verify tests pass** before committing
2. **Run related tests** after making changes
3. **Use fixtures** from `test/fixtures/` when possible
4. **Create helper methods** for common setup patterns
5. **Eval tests for AI services** that use LLM calls

## Fixtures

Key fixtures in `test/fixtures/`:

| File | Contents |
|------|----------|
| `content_sources.yml` | Sample tweets, articles |
| `content_bundles.yml` | Sample bundles |
| `x_accounts.yml` | X accounts |
| `users.yml` | Test users |
| `channels.yml` | Classification channels |
