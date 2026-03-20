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
- **Config:** `playwright.config.ts` — webServer on :3001, chromium only, workers: 1, CI-aware retries
- **Auth helper:** `test/e2e/helpers/auth.ts` provides `signIn()` and `signInAsAdmin()` for tests that need pre-authenticated sessions
- **Dev toolbar:** `DEV_TOOLBAR=1` in `playwright.config.ts` enables the dev toolbar and its quick-login routes in test env. This does NOT affect `bin/test-lane` runs. The toolbar provides one-click login as admin/member/unapproved user without passwords.
