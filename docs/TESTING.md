# Testing

**Purpose:** Test infrastructure, stubbing patterns, and test quality rules.
**When to read:** Before ANY test writing, failure investigation, stubbing, or rake task logic extraction.
**Last updated:** 2026-02-22

> This is the authoritative source for testing rules. CLAUDE.md links here.

## Rake Tasks MUST Be Thin (CRITICAL)

**THIS IS THE #1 RECURRING SOURCE OF PRODUCTION BUGS.**

Rake tasks are THIN ORCHESTRATION ONLY. ALL business logic MUST live in models/services with FULL test coverage. NO EXCEPTIONS. See [docs/BATCH_PROCESSING.md](BATCH_PROCESSING.md) for the full mandatory checklist.

Rake tasks CANNOT be tested. Period. Every time logic lands in a rake task instead of a testable service, it ships untested and BREAKS IN PRODUCTION. The ONLY defense is writing service tests that verify the actual method signatures and response shapes you depend on.

**All new rake tasks MUST be documented in MAINTENANCE.md.** Add the command under the appropriate section with a one-line description.

**MANDATORY checklist before writing a rake task:**
1. Does it have conditional logic, error handling, or data transformation? -> **Extract to a service/model method**
2. Does it call external APIs or do complex queries? -> **Extract to a service/model method**
3. Can the core logic be unit tested? -> If no, **refactor until it can be**
4. The rake task should ONLY contain: log setup, `begin/rescue/ensure`, and calls to tested methods
5. **Is every service method called by this rake task covered by a test that verifies the correct method signature (constructor kwargs vs method kwargs)?** -> If no, **write that test before shipping**

## Query Changes MUST Have Controller Tests (CRITICAL)

**A missing test caused a production 500 on 2026-04-03.** A `.distinct` was added to a channel-filtered post query without a test. Postgres rejects `SELECT DISTINCT` when `ORDER BY` uses an expression (`COALESCE(display_date, created_at)`) not in the SELECT list. The query worked in development but 500'd in production. Channel pages were down until a hotfix deployed.

**The root cause was not the SQL — it was the missing test.** There was zero test coverage for `/posts?channel=X`. If a test had existed, CI would have caught the Postgres error before merge.

**Rule: every controller query path must have a test that hits the database.** This means:
- If you add a query filter (`.where`, `.joins`, `.distinct`, `.group`), add a test that exercises that filter
- If you modify a scope used by a controller, verify the controller test still passes
- If a controller action has conditional query logic (e.g., `if params[:channel]`), each branch needs a test
- Integration tests hit real Postgres — they catch SQL errors that unit tests and development SQLite won't

**MANDATORY checklist before modifying a controller query:**
1. Does a test exist for this query path? -> If no, **write one before changing the query**
2. Does the test exercise the actual database? (not mocked) -> If no, **it won't catch SQL errors**
3. Does the query use `.distinct`, `.group`, or window functions with `.order`? -> **Test with multiple records to exercise the ordering**
4. Run the test locally against Postgres (`bin/test-lane`) before pushing

**Incident reference:** PR #786 added `.distinct` to `Post.published.newest_first.joins(:channels).where(...)`. The `newest_first` scope uses `ORDER BY COALESCE(posts.display_date, posts.created_at) DESC` which is not in the SELECT list. Postgres raises `PG::InvalidColumnReference`. Fixed by replacing `.distinct` with a subquery (`WHERE id IN (...)`).

## Test Failure Investigation (MANDATORY)

**Always investigate EVERY test failure and error in the full suite.** Never assume a failure is "pre-existing" or "unrelated to our changes" without reading the test code and understanding exactly why it fails. Fixtures, routes, layouts, and model changes can have non-obvious ripple effects across the test suite (e.g., adding fixtures can break unrelated tests that scan all records). After running the full suite, read every failure/error, trace it to root cause, and fix any that our branch introduced — even indirectly.

## Test Output

**Always save test output to a file** — don't rely on scrollback:
```bash
bin/test-lane 2>&1 | tee /tmp/test_output.txt
```
Then read `/tmp/test_output.txt` to find failures instead of re-running.

## Test Lane Architecture

Garry's List uses a **two-lane database pool** so you can run up to 2 test suites simultaneously without DB collisions. Each lane gets 8 parallel worker databases.

```
┌─────────────────────────────────────────────────────────┐
│                    LANE POOL (max 2)                    │
├─────────────────────────────────────────────────────────┤
│                                                         │
│  Lane A: INSTANCE=${BASE}_a                             │
│  ┌───┬───┬───┬───┬───┬───┬───┬───┐                     │
│  │-0 │-1 │-2 │-3 │-4 │-5 │-6 │-7 │  8 worker DBs      │
│  └───┴───┴───┴───┴───┴───┴───┴───┘                     │
│  Lock: tmp/test_lanes/lane_a/ (atomic mkdir)            │
│                                                         │
│  Lane B: INSTANCE=${BASE}_b                             │
│  ┌───┬───┬───┬───┬───┬───┬───┬───┐                     │
│  │-0 │-1 │-2 │-3 │-4 │-5 │-6 │-7 │  8 worker DBs      │
│  └───┴───┴───┴───┴───┴───┴───┴───┘                     │
│  Lock: tmp/test_lanes/lane_b/ (atomic mkdir)            │
│                                                         │
└─────────────────────────────────────────────────────────┘

Examples:
  Conductor (INSTANCE=hongkong):  garryslist_test_hongkong_a-{0..7}
  Canonical (no INSTANCE):        garryslist_test_default_a-{0..7}
```

### Why max 2?

Each runner uses 8 parallel workers, each needing its own database. 2 lanes = 16 databases = reasonable resource usage. A 3rd runner would need 8 more databases and is blocked until a lane frees up.

## `bin/test-lane`

Single entry point for all laned test runs. Claims a lane automatically, releases on exit (including Ctrl-C, errors, crashes).

```bash
# Rails tests
bin/test-lane                                       # All tests
bin/test-lane test/models/user_test.rb              # Specific file
bin/test-lane test/models/ test/controllers/        # Multiple paths

# Eval tests (adds PROMPT_EVAL=1)
bin/test-lane --eval test/evals/chat_eval_test.rb
bin/test-lane --eval test/evals/membership_gate_eval_test.rb -n /merit_school/

# With env vars
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/chat_eval_test.rb
EVAL_CACHE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb
```

### Claiming flow

```
bin/test-lane starts
     │
     ▼
try mkdir tmp/test_lanes/lane_a/
     │
  success ──► write PID, set INSTANCE=${BASE}_a, run tests
     │
  fail ──► is PID alive?
              │
           dead ──► clean stale lock, retry
           alive ──► try lane_b (same flow)
                        │
                     both alive ──► ERROR: "Both lanes occupied"
```

### INSTANCE resolution

`bin/test-lane` needs to know the base INSTANCE before Rails boots. It checks in order:

```
$INSTANCE (shell env)  →  .env.local  →  .env  →  default "hongkong"
```

Then appends `_a` or `_b` for the claimed lane.

| Setup | INSTANCE source | Base | Lane A DBs |
|-------|----------------|------|------------|
| Conductor workspace (`hong-kong`) | `.env.local` → `hongkong` | `hongkong` | `garryslist_test_hongkong_a-{0..7}` |
| Another workspace (`kolkata`) | `.env.local` → `kolkata` | `kolkata` | `garryslist_test_kolkata_a-{0..7}` |
| Canonical repo (`~/git/garryslist`) | no INSTANCE set | `default` | `garryslist_test_default_a-{0..7}` |
| Shell override | `INSTANCE=foo bin/test-lane` | `foo` | `garryslist_test_foo_a-{0..7}` |

**Key points:**
- Lane DBs never collide with regular test DBs (e.g., `garryslist_test` or `garryslist_test_hongkong-{0..7}`)
- Different Conductor workspaces get completely separate lane pools
- Lock dirs (`tmp/test_lanes/`) are workspace-local — no cross-workspace interference
- Canonical repo (no Conductor) uses `default` as base — first run auto-creates databases

### Lock mechanism

- **Atomic:** Uses `mkdir` which is atomic on all filesystems (no race conditions)
- **Self-cleaning:** `trap cleanup EXIT INT TERM HUP` removes lock dir on any exit
- **Stale detection:** Reads PID from lock dir, checks `kill -0 $PID`
- **Manual cleanup:** `bin/rails test_lanes:clear_locks`

## Rake Tasks

| Task | Purpose |
|------|---------|
| `test_lanes:status` | Show lane locks, PIDs, database names |
| `test_lanes:clear_locks` | Remove all lock dirs (after crashes) |
| `test_lanes:setup` | Create databases for both lanes |
| `test_lanes:selftest` | Automated verification of lane system |

## Running Tests

### Quick reference

| Command | What it runs |
|---------|--------------|
| `bin/test-lane` | Rails tests (mocked external APIs) |
| `npm run test` | React/Vitest tests |
| `bin/e2e` | Playwright E2E tests (builds assets, loads fixtures, starts Rails on :3001) |
| `bin/test-lane --eval test/evals/<suite>.rb` | LLM evals (real API, costs money) |
| `API_SMOKE=1 bin/test-lane test/smoke/` | Smoke tests (real external APIs) |

### Running 2 suites simultaneously

```bash
# Rails tests + eval suite (each claims its own lane)
bin/test-lane 2>&1 | tee /tmp/test_output.txt &
bin/test-lane --eval test/evals/chat_eval_test.rb 2>&1 | tee /tmp/eval_output.txt &
wait

# Two eval suites
bin/test-lane --eval test/evals/chat_eval_test.rb &
bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb &
wait
```

### First-time setup

Lane databases are auto-created on first `bin/test-lane` run. To pre-create both lanes explicitly:

```bash
bin/setup-test-lanes    # Creates all lane databases + schemas
```

Recommended for canonical repo setups (no Conductor) to avoid a slow first run.

## Worker Counts

| Suite | Workers | Reason |
|-------|---------|--------|
| Rails tests (`test_helper.rb`) | 8 | Standard parallelization |
| Most eval suites | 8 | API calls are I/O-bound, more workers = faster |
| `post_generation_eval_test.rb` | 3 | Opus + ActionText = heavy per-worker load |

## Outlet Tests

Outlet tests are parameterized — each suite is bound to an outlet and runs assertions against it. See [docs/OUTLETS.md](OUTLETS.md#testing) for the full pattern (base classes, overriding per outlet, adding new outlets).

```bash
bin/test-lane test/models/outlets_test.rb test/integration/outlet_routing_test.rb
```

## Stubbing Patterns

**Framework:** Mocha (`require "mocha/minitest"`), NOT WebMock. Use `.stubs()` and `.expects()` on instances/classes.

### DANGER: Mocha Stubs Silently Accept ANY Kwargs

If you stub `AnthropicAdapter.any_instance.stubs(:chat).returns(...)`, the stub will happily accept `adapter.chat(model: "haiku", wrong_param: true)` — kwargs that the REAL method would reject with `ArgumentError`. Your tests pass, production crashes. This has caused multiple production outages.

### Defensive Patterns Against Silent Stub Masking

- **Test constructor kwargs are correct:** verify `AnthropicAdapter.new(model: MODEL_HAIKU)` vs `adapter.chat(model: ...)` — model goes in constructor, NOT in chat()
- **Test response shape:** `AnthropicAdapter#chat` returns `{ content: "..." }`, NOT `{ text: "..." }`. If your service reads `response[:text]`, the stub with `{ text: ... }` passes but production returns `nil`
- **When writing a new service that calls an adapter:** write a test that verifies the exact call signature (which kwargs go to `new` vs which go to the method)

### Global Stubs (test_helper.rb)

No external API calls — all stubbed globally:

| Service | Stub |
|---------|------|
| X/Twitter | `XApiService.any_instance.stubs(...)` |
| Firecrawl | `FirecrawlService.stubs(:scrape)` |
| Anthropic | `AnthropicAdapter.any_instance.stubs(:chat)` |
| OpenAI | `EmbeddingService.stubs(:embed)` |
| oEmbed | `OembedService.any_instance.stubs(:fetch)` |
| S3 | `:test` service (local disk) |

### Bypassing Stubs

- **Eval tests:** `PROMPT_EVAL=1` bypasses stubs for real LLM testing
- **Smoke tests:** `API_SMOKE=1` to test external APIs with real calls

```bash
API_SMOKE=1 bin/test-lane test/smoke/external_apis_test.rb              # All APIs
API_SMOKE=1 bin/test-lane test/smoke/external_apis_test.rb -n /youtube/ # Just YouTube
API_SMOKE=1 bin/test-lane test/smoke/external_apis_test.rb -n /x_api_posts/ # X thread posting
```

### X Thread Smoke Test Setup

The X thread smoke test posts a real 4-tweet thread (image + quote + link + video) using the X account connected to `admin@garryslist.org` in the dev database. Tweets are **not deleted** — they remain as a visual log of successful test runs.

**Setup:**
1. Start dev server: `bin/dev`
2. Log in as `admin@garryslist.org`
3. Go to `/account` and connect an X account (e.g. `@PosthavenTest`)
4. Run the smoke test: `API_SMOKE=1 bin/test-lane test/smoke/external_apis_test.rb -n /x_api_posts/`

The test reads the OAuth token from the dev database (encrypted columns are handled automatically). If the token is expired, it refreshes automatically.

### API Credential Paths

| API | Service | Credential Path |
|-----|---------|-----------------|
| YouTube transcripts | Supadata | `supadata.api_key` |
| PDF OCR | Mistral | `mistral.api_key` |
| Web scraping | Firecrawl | `firecrawl.api_key` |
| Twitter (read) | X API | `x.bearer_token` |
| Twitter (post) | X OAuth | User token via `admin@garryslist.org` social connection |
| Embeddings | OpenAI | `openai.api_key` |
| Video transcription | Groq Whisper | `groq.api_key` |
| Districts | Cicero | `cicero.api_key` |
| Web search | Exa | `exa.api_key` |

## Playwright E2E Tests

Browser-level tests that exercise full user flows against a real Rails test server. Located in `test/e2e/`.

### Running

```bash
bin/e2e                                    # All E2E tests
bin/e2e test/e2e/signup-and-apply.spec.ts  # Single spec
bin/e2e --ui                               # Playwright visual debugger
```

`bin/e2e` handles: asset build → DB prepare → fixture load → start Rails on :3001 → run Playwright.

### What's tested

| Flow | What it covers |
|------|---------------|
| Homepage email signup | Popup appears, enter email, see "Check your email" confirmation |
| Post show email signup | Same flow on a post detail page |
| Magic link auth | Sign up → get token via test endpoint → visit magic link → redirected to /membership |
| Full application | Step 0 (name/location/TOS) → Step 1 (civic issues) → Step 2 (4 essays) → Step 3 (social skip) → Step 4 (review) → Submit → "Under Review" |

### Key details

- **No API keys needed:** `MembershipApplicationEvaluator` fails open in test env (rescue → `{ pass: true }`)
- **Fixtures:** `bin/e2e-load-fixtures.rb` loads a minimal subset (users, posts, permaslugs, etc.) with Rails 8.1 FK validation monkey-patched away
- **Test-only endpoint:** `GET /test/magic_link_token?email=...` returns a token for magic link auth (guarded by `Rails.env.test?`)
- **Config:** `playwright.config.ts` — webServer on :3001, chromium only, 4 workers in CI / 1 locally, CI-aware retries
- **Auth helper:** `test/e2e/helpers/auth.ts` provides `signIn()` and `signInAsAdmin()` for tests that need pre-authenticated sessions
- **Dev toolbar:** `DEV_TOOLBAR=1` in `playwright.config.ts` enables the dev toolbar and its quick-login routes in test env. This does NOT affect `bin/test-lane` runs. The toolbar provides one-click login as admin/member/unapproved user without passwords.

## CI Sharding

**Read this before adding new test files or investigating slow CI runs.**

CI splits the Rails test suite across **8 parallel shards**, each running on its own 8vcpu runner with 8 Minitest workers. This is different from local runs — `bin/test-lane` runs the full suite on one machine.

### How shard assignment works

Tests are assigned to shards via greedy bin-packing in `.github/workflows/ci.yml`:

1. **Restore timing cache** — if a previous CI run saved per-file timing data (in `actions/cache`), load it
2. **Look up each test file's weight** — use cached real duration (in seconds) if available, fall back to method count for new/unknown files
3. Sort files by weight descending
4. Assign each file to the shard with the lowest cumulative weight

The timing cache is updated after every CI run by a `merge_timing` job that blends new measurements with cached data using exponential moving average (70% new / 30% cached). This means the balancer self-corrects — no manual timing overrides needed for new files.

Hardcoded timing overrides still exist in the awk script as a fallback for when no cache is available (first run, cache expired). They're superseded by real data after one run.

### The #1 rule: keep test files under 30 seconds

**A single slow test file is the biggest threat to CI speed.** Each shard has 8 parallel workers, but they can't split a file — one worker gets the whole file while others idle. A 120-second test file means that shard takes 2+ minutes regardless of everything else.

**Signs your test file is too slow:**
- Takes 30+ seconds locally (`bin/rails test test/path/your_test.rb`)
- Your branch's CI has one shard at 2-3 minutes while others finish in ~1 minute
- The CI timing data (uploaded as `ci-timing-shard-N` artifacts) shows your file as the top entry

**How to fix a slow test file:**

1. **Split it** — if the file has many tests and each test is fast, split by functional area. Example: `posts_controller_test.rb` (250 tests) → 6 files of ~42 tests each. Split by section (index, create, actions), not alphabetically.

2. **Stub deeper** — if the file has few tests but each takes 10-20 seconds, you're probably testing routing/orchestration logic but paying for the full pipeline. Ask: "what am I actually asserting?" If you're checking that `CaptainService.fetch_article` gets called (routing), you don't need to run the full article creation pipeline (DB writes, summarization, metadata). Stub the pipeline, assert the routing.

   Example from this codebase: `url_content_fetcher_edge_cases_test.rb` tested Captain vs Firecrawl routing but ran the full fetch pipeline per test. Each test took ~20s × 6 tests = 120s. After stubbing `ensure_source!`, `update_source_with_article_data`, and `summarize_if_needed!`, same 6 tests run in ~1s. The full pipeline is still tested in `url_content_fetcher_routing_test.rb` and `url_content_fetcher_errors_test.rb`.

3. **Avoid real sleeps in tests** — if you're testing a timeout mechanism, mock the timer or promise instead of actually sleeping. Example: `parallel_content_processor_parallel_test.rb` used `sleep 120` to trigger a 30-second wait floor. After mocking `Concurrent::Promises.zip` to return an unresolved promise instantly, same test in ~0s.

**When NOT to split/stub:** Race condition tests (`thread_ingestion_race_test.rb`, ~57s) need real concurrency to prove thread safety. These are legitimately slow — the balancer handles them by putting them on their own shard.

### Writing new test files

- **One class per file, one concern per class.** Don't create 200-test monoliths. If a controller has index/create/show/update/destroy actions, split into 2-3 test files by functional area.
- **Stub external services at the boundary.** Test your code's logic, not the HTTP client. If you're testing "does my service call the right API?", stub the API response and assert the call was made — don't run the full request/response/parse/save pipeline.
- **Check your file's runtime** before pushing: `bin/rails test test/path/your_file.rb`. If it's over 30 seconds, split or stub before merging.
- **After merging, check CI shard balance.** If one shard is 2×+ the others, the timing cache will self-correct on the next run. If it persists for 3+ runs, you have a slow file that needs splitting.

### System tests

System tests (`test/system/`) run in their own `test_system` CI job, not in the sharded `test` jobs. They require the full `bin/rails test:system` Rake task boot sequence and fail under `bin/rails test $FILES`. Don't add system test files to the shard exclusion list — they're already excluded by the `find` command's `-not -path "test/system/*"` filter.

### Debugging slow shards

1. Check the GitHub Actions UI — each shard shows per-step timing
2. Identify the slow shard number
3. Download its timing artifact from the CI run (Artifacts → `ci-timing-shard-N`)
4. Open the JSON — files are sorted by duration descending. The top file is your bottleneck.
5. If a file is 30+ seconds: split it or stub deeper (see above)

### When to add more shards

Each shard pays ~35s of fixed setup (Postgres, Ruby, Node, asset cache). Only add shards when the slowest shard's test execution time significantly exceeds that setup cost. If the slowest shard runs tests for 4-5 minutes, another shard is worth the 35s overhead. If it's under 2 minutes, fix the balance instead — file splits and stubbing are free.

**Rule of thumb:** if the slowest shard's execution time is 2x+ the average of the others, first try a file split or deeper stubbing. Only add a shard if those don't help. Total compute cost is roughly constant (8 × 1min ≈ 1 × 8min) — the only extra cost is duplicated setup time.

## E2E Parallelism

Playwright runs **4 workers in CI** (file-level parallelism) and **1 worker locally**. Tests are also split across **2 E2E shards** via `--shard=N/2`.

### Serial blocks

Use `test.describe.serial` when tests within a file share DB state (create → modify → verify chains). Playwright respects serial blocks even with multiple workers — the entire serial block runs on one worker sequentially.

```typescript
test.describe('Feature name', () => {
  test.describe.configure({ mode: 'serial' });
  // Tests here run in order on one worker
});
```

If your serial block mutates data that retries can't recover from (approve/skip/delete), also disable retries:
```typescript
test.describe.configure({ mode: 'serial', retries: 0 });
```

### Timeouts under parallel load

With 4 browsers hitting Puma simultaneously, server responses are slower than with 1 browser. Use these minimums:
- **Element visibility:** `{ timeout: 15000 }` (not 5000)
- **Toast/notification assertions:** `{ timeout: 10000 }` minimum
- **API response waits:** use `page.waitForResponse()` before asserting UI changes

### Adding new E2E test files

- If the file mutates shared fixture data across tests, add `test.describe.configure({ mode: 'serial' })`
- If it only reads fixture data or creates unique records, it's safe for parallel execution
- `RAILS_MAX_THREADS=10` is set in CI so Puma can handle 4 concurrent browsers — don't reduce this
