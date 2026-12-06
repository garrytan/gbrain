# The nightly gbrain check

The nightly check runs a frozen development set against one gbrain commit, usually gbrain master, and reports what
broke since the night before. It answers three questions a person changing gbrain needs every morning: which tasks
fail, why they fail, and whether last night's commits made anything worse. The runner is
[`eval/runner/nightly/run.ts`](../eval/runner/nightly/run.ts); the report is written by
[`report.ts`](../eval/runner/nightly/report.ts).

A night's numbers are development numbers. They exist to catch regressions and point at causes, so they are never a
published benchmark result and never stand in for one.

## What a night runs

The dev set is a versioned list of suites and items in
[`eval/data/nightly/devset-v2.json`](../eval/data/nightly/devset-v2.json), chosen for headroom: items that frontier
models on gbrain still miss, plus a few spread-out canaries. `devset-v1.json` stays committed because the nights
recorded before v2 name it. Each suite has its own digest. A night is compared with an
earlier night only suite by suite, and only where the digests match, so changing one suite starts a new baseline for
that suite alone. `bun eval/runner/nightly/select-devset.ts --check` rebuilds the file from the committed results and
checks that nothing changed.

| Suite | What it checks | Scoring |
|---|---|---|
| `cat40-hard-m` | Cat 40 Hard world M: company questions an agent answers through gbrain's MCP tools | deterministic |
| `refresh-barrier-agents` | An agent saves four facts while a refresh holds the first write, as production runs it | deterministic, from the brain's pages and facts, Git and the tool log |
| `refused-write-agents` | The same task with the barrier off, so the first write is refused: does the agent recover? A replay under the request id the refusal names is a retry, not a resend | deterministic |
| `concurrent-writers` | Seeded keyless trials where writers race refreshes, crashes, kills and imports, on PGLite and Postgres | deterministic |
| `system-smokes` | Seven keyless smokes on a seeded synthetic brain (below) | deterministic |
| `lme-s-hard` | LongMemEval-S questions a frontier reader on gbrain got wrong, plus canaries | judge |
| `beam-1m-hard` | Every answerable question of the eight public BEAM-1M dev conversations whose items are support-checked: 126 questions, supported or partial in [the answerability classes](#the-sota-loop-answerability-attribution-and-the-fix-list) | judge |
| `tool-contract-replay` | Each model family's recorded tool calls replayed keyless through gbrain's rollout, write-capture and MCP paths | deterministic |

The seven system smokes cover the places where gbrain master broke in the 30 days before the check was built:
upgrading from the previous night's commit, upgrading from an old release, an ingest retried across an upgrade,
managed sync, source-pinned sync, Postgres 15 and the query contract. The upgrade smokes start from a brain the older
build wrote, so they need a gbrain clone with its release tags.

A suite can name a gbrain commit it requires. On a ref that lacks that commit, the suite is skipped and the report says
why.

## Tiers

Each invocation runs one gbrain ref (`--ref master`, `--ref stable` or a commit) at one tier:

- **nightly** runs the keyless suites that are cheap to repeat every night: `tool-contract-replay`,
  `concurrent-writers` and `system-smokes`.
- **matrix** runs every suite with both frontier readers, `claude-opus-5-5` and `gemini-4-neon`, the two write-agent
  suites (`refresh-barrier-agents` and `refused-write-agents`) included, so those run once a week. On matrix nights the
  report also compares master with stable, unless stable is close to master: when gbrain has two or fewer release
  tags newer than the one `stable` points to, the stable leg is skipped and master is compared with last week's
  matrix master night instead (see [What the report shows](#what-the-report-shows)).
- **smoke** runs every item once, with both readers, on master only. It checks that every path works end to end.
- **bisect** reruns one suite's firing items on one commit. [`bisect.ts`](../eval/runner/nightly/bisect.ts) drives it
  (see [Find the commit that broke something](#find-the-commit-that-broke-something)).

`--suites`, `--items`, `--readers` and `--k` narrow or override a tier's plan. Keyless suites (the replay, the trials
and the smokes) never call a model, so they run without keys on every tier.

`--ref stable` is gbrain's soaked release, the commit its `stable` tag points to (`latest-stable` is the alpha
channel). The runner reads the tag from the gbrain clone's `origin` when a night starts, with `git ls-remote`, and
fetches the commit if the clone lacks it. It never reads the clone's own `stable` tag, because a plain `git fetch`
doesn't move a tag the clone already has. If the remote can't be reached, has no `stable` tag or the commit can't be
fetched, the night doesn't start and the runner exits 1. `night.json` records where the commit came from under
`stable`: the remote, the tag object when the tag is annotated, and when the tag was read. The stable night's report
says so under its title, and master's section against stable names the stable commit and version. `--resume` keeps
the commit the night started on, even if the tag has moved since.

## Readers and k

A reader is the model that answers or acts in a suite. The matrix and smoke tiers read with `claude-opus-5-5` and
`gemini-4-neon`, the nightly tier defaults to `gemini-4-neon` when a paid suite is selected, and keyless suites have no
reader. The dev set file still names `claude-opus-5-5` and `gpt-6.1-sol`, the readers its items were selected from,
and a run with no tier readers (a bisect without `--reader`) falls back to them.

k is the number of trials per item. Agent suites run each item 3 times; QA suites, the replay, the trials and the
smokes run once, and the smoke tier runs everything once. One exception: Cat 40 world M's stable leg runs each item
once (`stable_trials` in its suite config) while master keeps 3, so master and stable are compared at pass^1 over all
trials and no strong flip is filed between them. The QA suites are judged across model families, so no judge
grades its own family: GPT-6.2 Astra judges every family's answers except OpenAI's, which Claude Opus 5.5 judges (so
Google never judges `gemini-4-neon`). Thus `claude-opus-5-5`, `gemini-4-neon` and `particle-1` share a cross-family
judge. Cat 40 world M follows the same rule with one cells run per reader: `gpt-6.2-astra` grades the claims of Claude's,
Gemini's and `particle-1`'s rows, and Claude Opus 5.5 grades OpenAI rows, so no family judges itself. QA judgments and
provider calls are cached by content, so a resumed night repeats none of them.

The QA reader may write up to 8,192 output tokens per answer. The limit is `qa_max_tokens` in each QA suite's config,
so it is part of the suite digest, and memory-qa's receipt records the limit it sent. 8,192 is what the BEAM rows of
the file agent (a model with list, grep and read tools over the sessions as files) give Claude on every turn, and at
half that no frontier answer on BEAM-1M dev reached the limit ([S1 fixes](benchmarks/2026-10-12-beam-1m-s1-fixes.md)). memory-qa's own default is 1,024 tokens, and Claude's
adaptive thinking counts against it. On the 2026-11-10 master night, at that default, 19 of Opus's 25 BEAM failures
were answers cut off before they finished. `gemini-4-neon` keeps its 16,000-token thinking output floor on both QA and write-agent suites (write-agent episode
records log both the 4,096 suite request and the sent `max_output_tokens_sent`), and `particle-1` keeps its
16,000-token floor on QA suites. Each night's manifest also records the per-reader judge for judged suites, so
`compareNights` starts a new baseline automatically whenever a suite's judge changes.

## What the report shows

Each night writes `report.md`, `summary.json` and `outcomes.jsonl.gz` into its night directory,
`<out>/<night>/<ref>`. For each suite, reader and ref, the report shows:

- **pass^1 and pass^k.** pass^1 is the plain pass rate. pass^k (pass^3 on agent suites) is tau-bench's estimator: the
  chance that k trials drawn from an item's trials all pass, averaged over items. It rewards an agent that succeeds
  every time, not just once.
- **Failures by cause.** Every failed row gets one cause from the shared failure-cause library
  ([`eval/runner/failure-causes`](../eval/runner/failure-causes), causes listed in
  [TAXONOMY.md](failure-causes/TAXONOMY.md)), the same rules the other evals' failures go through, or `unclassified`
  when no deterministic rule explains it. The nightly never sends a row to a model labeller. Provider and harness
  failures are `harness` rows (`harness_error`): they are counted on their own line and left out of every rate. An
  answer cut off at its output limit (finish reason `length`, `max_tokens` or `max_output_tokens`) is a harness row
  too, whatever the judge gave it, because it measured our limit and not gbrain. Rows from older nights that record only
  the finish reason are read the same way. Items the night scheduled and didn't run are shown as not run, with the
  reason, and left out of every rate.
- **Write-agent rows you can read without a rerun.** A fact counts as saved when a page holds it or, with no page, a
  live row of gbrain's facts table does: `remember` with no entity page stores the fact there alone and recall finds it,
  so that fact is neither lost nor missing; two live rows of it, with no page, are a duplicate. A fact a page holds
  still counts duplicates from pages and Git. Each `refresh-barrier-agents`
  and `refused-write-agents` row keeps every tool call's arguments and the agent's report as given (`raw`) with the
  reason it couldn't be read, so a flag can be pinned from the row alone.
- **Finish reasons.** Every row records the reader's finish reason where the suite's runner records one (the QA
  suites, from memory-qa's reader receipt), and null where it records none: Cat 40 Hard and the Part C agent suites
  keep no per-call finish, and the keyless suites have no reader.
- **Weekly failure causes.** Each outcome row carries the fields the failure-cause `nightly` adapter reads, so a week
  of nights can go through `bun eval/runner/failure-causes/cli.ts classify` and `report` beside the other evals. List a
  QA suite's published logs archive (`logs/<suite>.tar.gz`, role `logs`) beside its outcomes: its memory-qa receipts say
  how many sessions each reader was given, so a question with more gold sessions than that is labelled `reader_budget`,
  a suite cause, instead of a gbrain retrieval or ranking cause. Without the archive those rows label as before. The
  weekly report still shows what retrieval did on those rows: each one's first secondary cause, counted per source on
  the "Suite causes" list and in `summary.json` as `reader_budget_secondary`.
- **Items the support check rejects.** `eval/data/nightly/beam-1m-hard-support.json` records, per beam-1m-hard item,
  what the BEAM support check found: whether each of its two validators (gemini-3.8-flash and claude-haiku-5-5) judged
  the reference answer supported by the turns the item cites, and whether the October arm given every gold session
  passed it. A failed row on an item both validators reject, or one that cites no turn, counts as `item_unsupported` in
  the weekly failure causes, not as a gbrain failure, when that arm failed the item too (3 items): the cited gold
  sessions don't support the answer. The label is the only effect. Those items stay in the pass-rate and strong-flip
  flags, and the report lists their failed rows on one line. The arm ran before the 8,192-token output limit, so some of
  its fails may be truncation; an answer it left empty at its output limit records no verdict and labels nothing. The
  record sits beside the dev
  set, not in it, so the suite digest doesn't change. The six abstention items cite no turn by design and are not
  checked.
- **Cost per correct answer.** The suite's recorded cost divided by its passing rows. It's a metric for spotting a
  change that costs more for the same result.
- **Against the previous master night.** Suite by suite, where the digests match, the report flags any increase per
  trial run in a deterministic signal (refused tool calls, tool errors, harness errors, lost, stuck, duplicated or
  overwritten writes, failed smokes), counting harness rows as trials run, and a strong flip (an item that passed every trial and now passes none) on the night it happens. A
  pass-rate drop of at least 5 points whose paired bootstrap interval excludes zero, or a rise of 25% or more in cost
  per correct answer with no gain in pass rate (a night with no correct answers at a positive cost counts as a rise),
  is first a watch line in the report and in `summary.json`'s
  `watches`. It becomes a flag only if the next night shows it again against the same baseline night; otherwise it
  lapses. A cut-off answer counts there as a harness error, never as a pass-rate drop or a flip. It also lists the
  gbrain commits since that night. A flag that waited a night carries its own `commit_range` in `summary.json`, from
  its baseline night's commit to tonight's, because the change landed before the night it first showed; the report
  prints that range and the bisect's `--good` under the flag.
- **Why pass-rate and cost changes wait a night.** Every suite and reader is tested every night, so on a noisy suite a
  drop that clears the interval by chance comes about once a month: in a simulation of `refused-write-agents` with
  nothing changed, on 3.3% of nights. Run-to-run variation in the pass rate isn't the cause. Seven runs of that suite on
  gpt-6.1-sol on 2026-11-10 and 11, all scored the same under either scoring rule (four nightly cells and three
  same-day control cells, gbrain v0.60.620.0 to v0.60.666.0), varied in pass rate 1.04 times as much as trial sampling
  predicts, which the item bootstrap already covers, and 2 of their 21 pairs still flagged, the 2026-11-11 flag among
  them. Which tool the agent reaches for first does swing between runs far more than sampling predicts (the trials whose
  first refused write is `remember` ran from 34 to 70 of 90), but at these pass rates that didn't move the pass rate.
  Requiring the drop on two nights against the same baseline cuts chance flags to 0.5% of nights in the same
  simulation. It costs a night of delay and a little power: from a 90-of-90 baseline at 30 items and three trials, the
  smallest drop it catches with 80% power is about 9 points (8 of 90 trials), against about 8 on one night, and about 13
  points from a 97% baseline. It applies to every suite, because the chance flags come from testing every night, not
  from one suite's variance. Deterministic signals and strong flips don't wait.
- **Against stable.** On matrix nights the same rules compare master with the stable release, in their own section,
  and flag on the night they are seen, because the next matrix night is a week away. Cat 40 world M's stable leg runs
  one trial against master's three, so comparing per trial matters there: 2 refusals in 25 trials (0.08 per trial)
  against 5 in 75 (0.0667) is no rise. Each signal flag gives both nights' counts, trials run and rates per trial.
- **Refused tool calls need three more per 90 trials.** Against any night, refused tool calls flag only when tonight
  has at least 3 more per 90 trials run than the other night's rate predicts, and at least one more, because one or two
  extra refusals in 90 trials is run-to-run noise. The other deterministic signals still flag on any rise.
- **Against last week's matrix night.** When a matrix night skips its stable leg because stable is within two releases
  of master, the stable night's `night.json` and `summary.json` record why under `stable_leg`, its report says so under
  its title, and master's report compares master with the latest earlier matrix master night in the output folder,
  flagging at once as against stable. The automation has to put that night's `master` folder in the output folder for
  the comparison to be found; without it the report says there was nothing to compare with.
- **particle-1's agreement with Opus.** On a night that runs particle-1 beside claude-opus-5-5 (`--readers
  claude-opus-5-5,particle-1`), the report checks whether the low-cost reader marks the same items right and wrong as
  Opus. particle-1 runs on the QA suites only: Part C's worker and the Cat 40 Hard runner take Claude and GPT readers,
  so the night leaves particle-1 off the agent suites. The nightly tier plans no QA suite, so pass `--suites
  lme-s-hard,beam-1m-hard` there, or use the matrix or smoke tier. particle-1's first trial of an item and Opus's first
  counted trial are each reader's pass or fail. Two kinds of error say nothing about either reader, so they leave the
  item unpaired with their cause named: a harness row whose cause is a stage both readers share, before or after the
  reader (embedding, retrieval, rerank or the judge), and a gbrain tool error, on either reader's row, whose embedding
  or retrieval provider returned a 429 or 5xx. So do a row a run-level stop cut off, an item Opus has no counted trial
  for and one the night didn't run for particle-1. Three kinds of error stay fails: an error from particle-1's own
  provider or call (a crash, an invalid answer, a 4xx or 5xx on the reader call), so a reader that breaks on hard items
  can't drop them; a particle-1 harness row whose text names no shared stage, which counts as particle-1's own; and a
  gbrain tool error with no provider marker, which is gbrain's own failure and a fail for the reader whose row it is.
  Each harness row's cause is the one the runner wrote with it, else a named marker in its error text (memory-qa's
  `RERANKER_INACTIVE` refusal, whose hint is "make the reranker reachable", an embedding or retrieval failure, a judge
  error), else particle-1's own. memory-qa records a gbrain search or import failure as gbrain's own error, not a
  harness row, and the QA adapter turns it into a `search` tool error. That error's provider cause is the one the
  adapter wrote from the whole error text, else, for an error that isn't a refusal, a marker in its stored message: an
  HTTP 429 or 5xx status (`HTTP 503`, `status 429`, gbrain's `returned 503:`, the OpenAI SDK's `429 status code`) or
  a provider's wording for one (`Rate limit reached`, `rate limit exceeded`, `The server had an error`, `Too Many
  Requests`, `Internal Server Error`, `Bad Gateway`, `Service Unavailable`, `Gateway Timeout`). A retry-exhaustion
  message such as `Failed after 3 attempts. Last error: ...` counts through the error it quotes, so retries that ended
  on a dropped connection stay a fail. The cause is embedding when the text names embedding (`text-embedding-3-large`,
  `[embed(...)]`) and retrieval otherwise. Only the agreement check reads that cause: pass rates, flags and failure
  causes count the row as they did before. The report and `summary.json` count unpaired items by cause, per suite and
  for the verdict. Per suite the report
  shows raw agreement, Cohen's kappa (agreement beyond what the two pass rates give by chance) and particle-1's pass-rate
  gap to Opus. A suite counts toward the verdict with at least 20 paired items. particle-1 passes when the counted suites
  hold at least 40 items, no more than 10% of scheduled items are unpaired, the item-weighted mean of the counted suites'
  kappas is at least 0.6 and their raw agreement is at least 85%. Below those floors the verdict reads not measured, with
  the reason, and a scheduled suite with no paired item is listed with its reason. A night that ends on a budget stop
  (including Particle's 402) or loses its VM also reads not measured, because the items it never reached aren't
  particle-1's fails, and a suite that stopped before writing any row counts every item it planned as unpaired. The
  kappa of every suite's table pooled is shown for reference only, because pooling counts differences in difficulty
  between suites as agreement. The verdict decides whether particle-1 joins as a nightly reader.
- **Fixes.** [`eval/data/nightly/fixes.json`](../eval/data/nightly/fixes.json) records each gbrain fix shipped for a
  nightly finding, and the report shows its items every night, so a fix that regresses shows up next to its record.

A night run with `--fake` says so at the top of its report: its numbers test the plumbing and measure no model.

## The SOTA loop: answerability, attribution and the fix list

The nightly says what failed. The weekly SOTA loop asks which of those misses gbrain could fix, how many points each
fix could return, and whether a shipped fix delivered them. Each step is keyless: it reads the week's nights and a cache
of answers bought once, in a paid run of its own, and never calls a model.

- **Answerability.** Every dev question gets one class, frozen in
  [`eval/runner/sota/answerability.ts`](../eval/runner/sota/answerability.ts) and written to
  `eval/data/answerability/<benchmark>.json` (`--check` rebuilds them and fails on a difference). *Supported*: at most
  one of the two support validators rejects the turns the question cites. *Partial*: both reject them (or it cites no
  turn), yet the oracle, a frontier reader given only the gold evidence, answers it right; BEAM's rubric gives partial
  credit, so an answer can be right where the cited turns don't spell it out. *Unsupported*: both reject it and the
  oracle fails it. *Unresolved*: both reject it and no oracle verdict exists yet. *Unchecked*: the support check left
  it out. The answerable questions are supported plus partial, which is how `beam-1m-hard` holds every answerable
  question of its eight conversations.
- **The outcome cache.** [`eval/runner/sota/cache.ts`](../eval/runner/sota/cache.ts) keeps one oracle answer and one
  leader answer per question and reader. The leader is the strongest system we have for the benchmark: the
  whole-history reader on LongMemEval and the grep agent on BEAM. A row counts only for the exact inputs it was
  measured on: the system's code, the reader's effort and output limit, the judge and its prompt, the pass bar, the
  dataset, the answerability file and the harness. A question with no row is *unknown* and never guessed. A row measured
  on other inputs is *stale*, and the step that needed it stops with `SOTA_CACHE_STALE` (below), the inputs that changed
  and the command that buys fresh rows. Rows are bought in paid runs of their own: `bun eval/runner/sota/oracle.ts run`
  for the oracle, and `bun eval/runner/sota/leader.ts run` for the leader, which runs two cells of the Q1 scoreboard's
  runner (the whole history on `lme-s-hard` questions, the grep agent on `beam-1m-hard` questions). The oracle buys
  rows for the nightly's readers (Claude Opus 5.5, GPT-6.2 Sol and particle-1); GPT-6.1 Sol's oracle rows stay only for
  the answerability files, which A4's BEAM answers and the LongMemEval export froze on it. Oracle and leader answers are
  judged by the nightly's own QA judge for that reader (GPT-6.2 Astra for Claude and particle-1, Claude Opus 5.5 for
  GPT), so a cache row and the nightly row it explains share a judge. The leader and dev-test cells give each answer
  only its per-reader judge and skip the benchmark's canonical judge (GPT-4o on LongMemEval, GPT-4.1 mini on BEAM-1M),
  so no suspended or older model grades them. `leader.ts import` reuses the dev test's own
  grep-agent answers where that judge graded them. The 2026-11-12 dev test's scored Claude answers were graded by
  GPT-6.1 Sol, so import leaves each unknown and names that judge; its GPT reader was GPT-6.1 Sol, which the nightly no
  longer uses, so those answers are skipped. Only its answers that ran out of turns or context import, as failures, and
  the leader run buys the rest of the BEAM-1M pool. The SOTA dev test's cells now judge each frontier reader's answers
  with that reader's leader judge, so a later dev test's scored answers import. `plan` on either tool lists the rows
  still missing; the oracle's `plan` writes a buy file only for the readers the oracle buys, never for GPT-6.1 Sol.
- **Attribution.** `bun eval/runner/failure-causes/cli.ts attribute --labels <week's labels> --cache <cache> --out
  attribution.json` puts each failed row of a QA suite into one bucket, the first that applies: *harness* (a provider
  or harness error, or an answer cut off at its output limit), *unsupported*, *reader limited* (the oracle fails it
  too), *retrieval lost* (the oracle passes it and the gold never reached the reader whole), *context use* (the oracle
  passes it and the gold reached the reader) and *unknown* (a step is missing). The buckets are listed in
  [TAXONOMY.md](failure-causes/TAXONOMY.md#attribution-buckets). Harness rows are left out of every denominator, and
  the recoverable points of each bucket are an upper bound: what the pass rate would gain if every row in it passed.
  `report --attribution attribution.json` adds the table beside the cause counts. The nightly report's harness column
  and the failure-cause `harness_error` count are the same number on the same rows.
- **The fix list.** [`eval/runner/sota/fixlist.ts`](../eval/runner/sota/fixlist.ts) turns the attribution into at most
  three fixes for gbrain's crew, ranked by recoverable points, each built from misses the oracle or the leader has shown
  can pass. Causes that aren't gbrain's to fix (harness errors, unsupported items, the reader's session budget, model
  error, unlabelled rows) never enter. Each item carries public example ids, its leader-solved count, a predicted gain and
  the shape of a keyless gbrain test. The list is marked changed only when the ranking moves or a fix lands, so a week
  that moved only the points refiles nothing.
- **The fix ledger.** `bun eval/runner/sota/ledger.ts dev --master <night dir> --stable <night dir> --fixes
  eval/data/nightly/fixes.json --out ledger.json` measures each fix on a night when master carries it and stable
  doesn't: the paired master-against-stable contrast on the fix's own items, beside the noise baseline (how often
  untouched outcomes flip between the two refs) and the collateral losses elsewhere. Every contrast is paired by
  question and reader, clustered by conversation on BEAM, by question on LongMemEval and by task on Cat 40, and states
  the smallest difference it can detect.
- **The scorecard and custody.** [The scorecard rules](sota/scorecard-rules.md) say when gbrain counts as ahead of,
  behind or at parity with each benchmark's leader, and what a fix can claim. Before a custody run on held-out data at a
  newer gbrain, `bun eval/runner/sota/custody.ts check-providers --gbrain <checkout>` refuses when that gbrain's
  embedding or rerank model names a provider the held-out set's preregistration didn't vet.

## Cat 40 world M is a dev set, never a Hard-freeze result

The nightly runs Cat 40 world M with the ladder's `--dev-set` flag. That runs it on the current harness code instead of
refusing because the code changed since Cat 40 Hard's freeze, and the cells receipt records which frozen files have
changed. Every such receipt carries the label "dev-set run on the current harness, not a Hard-freeze result: never
publish or compare it as one". The nightly report marks the suite "(dev set)" and lists the changed files under
"Dev-set runs". These numbers are never published or compared as Cat 40 Hard results.

## Run a night without keys

`--fake` runs every suite on its own keyless path: Cat 40's scripted agents on keyword-only slots, Part C's fake
provider and memory-qa's fake system. It makes no paid call and refuses `--paid`. You need a gbrain clone with its
release tags (`--gbrain-clone`, or `GBRAIN_REPO`, or `../gbrain` by default):

```bash
bun eval/runner/nightly/run.ts --ref master --tier matrix --fake --out eval/reports/nightly --gbrain-clone ../gbrain
```

The runner builds the commit into a verified copy of gbrain and runs each suite in its own child processes. The
Postgres trials need `--pg-admin <url>`; without it they are skipped and the suite is marked partial. The Postgres 15
smoke needs both `--pg-admin` and `--pg15-admin`; without them it records a harness failure. Use `--suites` to run
only what your machine supports.

A night that calls models runs only with `--paid` and a [budget ledger](budget-ledger.md) run. Without `--fake` or
`--paid`, a night that includes a model suite is refused before anything runs.

## Pay for a night

A paid night spends through one run in a durable budget ledger that carries from night to night. Each nightly run's
budget is the smaller of the night cap and what is left of the 30-night cap. An open nightly run holds its whole budget
against the 30-night cap (or what it committed, if that is more), whatever its age, because a resume or a bisect step
can still spend it. A closed run holds what it committed in the 30 days before. So two runs opened one after another
can't add up past the 30-night cap. Two opens at the same moment can, so open runs one at a time.

Only a run's opener closes it. A night gets its run in one of two ways:

- **The night opens it.** Pass `--paid --budget-ledger <path> --night-cap-usd <n> --month-cap-usd <n>`. The runner
  records in `night.json` that it opened the run, and closes it when the night, or a later resume of it, ends without a
  stop. A night that stops leaves its run open for the resume.
- **You open it and pass it in.** A matrix night opens one run for master and stable together. Run stable first:
  master's report reads tonight's stable night to compare with it, or to learn that stable's leg was skipped.

```bash
RUN=$(bun eval/runner/nightly/ledger.ts open --budget-ledger <path> --night <YYYY-MM-DD> --ref matrix --night-cap-usd <n> --month-cap-usd <n>)
bun eval/runner/nightly/run.ts --ref stable --tier matrix --paid --budget-ledger <path> --budget-run-id "$RUN" --out <dir> --gbrain-clone ../gbrain
bun eval/runner/nightly/run.ts --ref master --tier matrix --paid --budget-ledger <path> --budget-run-id "$RUN" --out <dir> --gbrain-clone ../gbrain
bun eval/runner/nightly/ledger.ts close --budget-ledger <path> --budget-run-id "$RUN"
```

Each `run.ts` line also needs the settings its suites need, as described under
[Run a night without keys](#run-a-night-without-keys): `--pg-admin` and `--pg15-admin` for the Postgres trials and
smoke, and `--cat40-slot-allowance-usd` for a paid Cat 40 run. `--resume` repeats the night's first arguments, so a
night started without them can't gain them on a resume.

The runner never closes a run passed in with `--budget-run-id`, on the night or on a resume. It refuses an id that
isn't a nightly run, and one that is already closed. If you won't resume a stopped night, close its run, so its unspent
budget stops counting against the 30-night cap.

## When a night stops

The runner exits with a code and prints the command that resumes the night:

| Exit | Name | Meaning |
|---|---|---|
| 3 | `NIGHTLY_CAP_STOP` | The night's ledger run has no budget left. Paid suites stopped where they were. |
| 4 | `NIGHTLY_VM_LOST` | The runner was signalled because the machine is going away. Running children were killed. |
| 5 | `NIGHTLY_HARNESS` | A suite failed to run, or recorded harness or provider failures other than cut-off answers. Those rows are counted apart. |

A refused paid run exits 2, and any other error exits 1.

The SOTA loop's commands have two stops of their own:

| Exit | Name | Meaning |
|---|---|---|
| 6 | `SOTA_CACHE_STALE` | `attribute` or `cache.ts check` found oracle or leader rows measured on other inputs. The message names the changed inputs, the re-buy command and its paid-window request, priced for oracle rows from their recorded tokens and for leader rows from the Q1 runner's estimate for the leader cell on those questions (leader rows record no cached input or judge tokens), plus a quarter. `attribute` still writes its file, marked stale, and the fix list files nothing that week. |
| 7 | `CUSTODY_PROVIDER_CHANGED` | `custody.ts check-providers` found an embedding or rerank provider the held-out set didn't vet, or `CUSTODY_PROVIDER_UNKNOWN` when it couldn't read them. The custody run doesn't start. |

```bash
bun eval/runner/nightly/run.ts --resume <night dir>
```

`--resume` reruns only what is missing or recorded as a harness failure, on the gbrain commit the night started on,
even if the ref has moved since. An answer cut off at its output limit stays as recorded, because memory-qa keeps it as
answered and the reader's cached reply would be cut off the same way, so it neither ends a night with exit 5 nor gets
rerun. The report still counts it as a harness row and flags a rise. A gbrain tool error isn't a harness failure
either, so a resume keeps it as recorded, and an item a provider's 429 or 5xx left unpaired stays unpaired in that
night's agreement check. A resume first settles the stopped run's open ledger reservations. Run it only after every
child process of the stopped run has exited. On a Ubicloud VM that holds by construction, because `ubi-runner.sh`
destroys the VM, and every child with it, on every exit path. A night can be resumed at most twice.

A fresh run into a night directory that already holds a `night.json` is refused and prints the `--resume` command
instead, so a second run never adds to a night's outcomes.

## Find the commit that broke something

When a flag fires, `bisect.ts` binary-searches the first-parent commits between the good night and the bad one,
rerunning only the firing items. A commit is bad when at least half of those items' trials fail there. For a pass-rate
or cost flag, which waits a night, the good night is the flag's baseline night, not the previous one: take `--good`
from the flag's own `commit_range.from` in `summary.json`, which the report prints under the flag.

```bash
bun eval/runner/nightly/bisect.ts --suite <id> --items <a,b> --good <sha> --bad <sha> --gbrain-clone ../gbrain --out <dir> --fake
```

Each step runs `run.ts` on one commit with only the firing items. Pass the settings the suite needs, and bisect hands
them to every step: `--cat40-slot-allowance-usd` for Cat 40, and `--pg-admin` (with `--pg-template`) and
`--pg15-admin` for the Postgres trials and smoke. Keyless suites cost only machine time. A paid bisect works like a
matrix night: it gets its own ledger run from `ledger.ts open` (or takes an open one its caller opened), passes it to
every step with `--paid --budget-ledger <path> --budget-run-id <id>`, and the run's opener closes it with
`ledger.ts close` when the bisect ends. No step closes it.

## Run it on a Ubicloud VM

A full night needs Postgres 15, a current Postgres and more cores than a laptop, so it runs on an ephemeral
Ubicloud VM:

1. `scripts/nightly-export.sh <dest>` writes the files a night needs: every tracked file outside `docs/`, plus the few
   `docs/benchmarks` inputs the runner reads. The rest of `docs/` is past results a night never reads.
2. From that export, `UBI_OWNER=<thread code> UBI_GC_HOURS=0 scripts/ubicloud/ubi-runner.sh run -s standard-16 --src . --setup scripts/nightly-vm.sh -- '<night command>'`
   boots the VM, runs the night and destroys the VM on every exit path. `ubi-runner.sh list --mine` printing nothing
   confirms it is gone. The runner refuses without `UBI_OWNER`, starts the VM only while the shared project stays at or
   under 464 vCPUs and your team (owner tags with your tag's leading letters) at or under 208, and names the VM with a
   12-hour lifetime (`UBI_TTL_HOURS` sets another), after which your next launch destroys it if it is still there.
3. [`scripts/nightly-vm.sh`](../scripts/nightly-vm.sh) mirrors CI: the Bun version CI pins, a frozen install, then
   Docker with pgvector images for Postgres 15 and Postgres 18 (pinned by digest, bound to 127.0.0.1) and a gbrain
   clone with every release tag. It prints the two Postgres admin URLs to pass as `--pg-admin` and `--pg15-admin`.
   It never reads or forwards a provider key.

## Disclosures

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. The full list is in
[disclosures](disclosures.md).

## Changelog

### 2026-12-06: Nightly and SOTA tiers replace GPT-6.2 Sol with Gemini 4 Neon

The matrix, smoke and nightly tiers now read with `gemini-4-neon` in place of `gpt-6.2-sol` beside `claude-opus-5-5`,
and Cat 40 world M's cross-family claims judge for non-OpenAI readers (`claude-opus-5-5`, `gemini-4-neon`, `particle-1`)
is now `gpt-6.2-astra` (matching the QA judge; `claude-opus-5-5` still judges OpenAI readers). Write-agent workers
accept `gemini:` models behind `keyedFetch` while keeping gbrain keyless. Nights before this change aren't comparable
with nights after it.

### 2026-12-04: Nightly VM command sets UBI_GC_HOURS=0

Adds `UBI_GC_HOURS=0` to the documented nightly `ubi-runner.sh` launch command so a second launch by the same owner does not sweep a long-running nightly VM after `ubi-runner.sh`'s 4-hour default owner-age GC window.

### 2026-11-30: Facts stored without a page count as saved, and write-agent rows keep the report and call arguments

The write-agent scorer read only pages and Git, so a fact `remember` stored in gbrain's facts table with no entity page
to write through to scored as lost, although recall finds it. It now counts as saved once. Write-agent rows also keep
each tool call's arguments and the report's raw text and parse reason, which the 2026-11-30 rows dropped.

### 2026-11-30: Write-agent suites run weekly, a close stable leg is skipped, and refusals need three more per 90 trials

The nightly tier dropped `refresh-barrier-agents` and `refused-write-agents`, which now run only on the weekly matrix.
A matrix night skips its stable leg when stable is within two releases of master and compares master with last week's
matrix master night instead, recording why. Refused tool calls flag only at 3 more per 90 trials, since one extra
refusal was run-to-run noise.

### 2026-11-23: SOTA leader and dev-test answers skip the canonical judge

q1 also graded every leader and dev-test answer with the benchmark's canonical judge: GPT-4o on LongMemEval and GPT-4.1
mini on BEAM-1M. Those cells now give each answer its per-reader judge alone, so a leader re-buy calls no GPT-4o, and
their cost estimates drop the canonical judge's line.

### 2026-11-23: The SOTA dev test shares the leader judges, and the oracle plan drops GPT-6.1 Sol's buy file

The SOTA dev test's whole-agent cells judged Claude answers with GPT-6.1 Sol, so `leader.ts import` could never reuse
them. They now use each reader's leader judge (GPT-6.2 Astra for Claude, Claude Opus 5.5 for GPT). The oracle's `plan`
no longer writes a LongMemEval buy file for GPT-6.1 Sol, whose rows are never bought, and the monthly scorecard's GPT
reader is GPT-6.2 Sol (RS1's frozen rows still count with GPT-6.1 Sol). A cell's cost estimate now prices each reader's
own judge, so the dev test's estimate covers GPT-6.2 Astra.

### 2026-11-23: The SOTA oracle buys GPT-6.2 Sol rows, and the dev test's answers are re-bought

The oracle's `plan` listed GPT-6.1 Sol, a reader the nightly no longer uses, so it never asked for the GPT-6.2 Sol
oracle rows the nightly's GPT rows are compared with. It now lists the nightly's readers, and keeps GPT-6.1 Sol only for
the frozen answerability files, and the oracle and leader paid windows on the VM buy GPT-6.2 Sol rows. The leader cache no
longer counts on the 2026-11-12 dev test's grep-agent answers: their judge differs from the leader judge, so
`leader.ts import` names the judge each scored one had and the leader run buys the rest of the BEAM-1M pool.

### 2026-11-23: SOTA cache answers share the nightly's QA judge, and leader re-buys are priced from the cell estimate

Oracle and leader answers in the SOTA outcome cache were judged by GPT-6 Astra (oracle, Claude answers), GPT-6.1 Sol
(leader, Claude answers) and Claude Opus 5.5 (oracle, particle-1 answers). Both now take the nightly's QA judge for the
reader, so Claude and particle-1 answers are graded by GPT-6.2 Astra and GPT answers by Claude Opus 5.5; the judge is
part of each row's inputs, so older rows read as stale until re-bought. A stale leader row's paid-window request now
comes from the Q1 runner's estimate for the leader cell on those questions, because leader rows record only uncached
reader input.

### 2026-11-21: The nightly reads with GPT-6.2 Sol, and no Sol row is judged by Sol

The nightly, matrix and smoke tiers read with `gpt-6.2-sol` in place of `gpt-6.1-sol`. GPT-6.2 Astra replaces GPT-6
Astra as the QA judge of every family but OpenAI's. Cat 40 world M runs one cells run per reader so its Sol rows get
a Claude Opus 5.5 claims judge instead of Sol. Nights before this change aren't comparable with nights after it.

### 2026-11-17: `--ref stable` reads gbrain's stable tag when a night starts

The stable leg ran a commit written into `run.ts`, v0.60.717.0 (`5dc712b9`), which had to be bumped by hand each time
gbrain's `stable` tag moved; on 2026-11-17 the tag pointed to v0.60.733.0 (`6ce7195b`). The runner now reads the tag
from the gbrain clone's remote at launch, records where the commit came from in `night.json` and the report, and
refuses to start when it can't read the tag.

### 2026-11-17: The Ubicloud runner needs an owner and keeps the vCPU lines

Running a night on a Ubicloud VM now names `UBI_OWNER`, which the runner requires, and says that the runner starts the
VM only under the project's 464-vCPU and the team's 208-vCPU lines and gives it a 12-hour lifetime.

### 2026-11-16: Deterministic signals compare per trial run

Refusals, tool errors, harness errors, lost writes and failed smokes compare per trial run, harness rows included,
instead of as raw counts, and each flag gives both nights' counts, trials and rates. Cat 40 world M's stable leg has run
one trial against master's three since 2026-11-12, so on 2026-11-16 the report flagged claude-opus-5-5's refusals as
rising from 2 to 5 against stable, when per trial they fell from 0.08 (2 in 25) to 0.0667 (5 in 75). gpt-6.1-sol's
rise from 1 in 25 to 11 in 75 (0.04 to 0.147) still flags. Nights that ran the same number of trials flag as before.

### 2026-11-12: The weekly SOTA loop, dev set v2 and one stable trial for Cat 40

Added the SOTA loop section: the answerability classes, the outcome cache and how its rows are bought, attribution
buckets, the fix list, the fix ledger, the scorecard rules and the custody provider check, with the `SOTA_CACHE_STALE`
and `CUSTODY_PROVIDER_CHANGED` stops beside the exit codes. The dev set is now `devset-v2.json`: `beam-1m-hard` holds
every answerable question of eight public BEAM-1M dev conversations (126, was 60 from three), and Cat 40 world M's
stable leg runs one trial while master keeps three. Both suites get new digests and start new baselines; the other
suites keep theirs.

### 2026-11-11: A replay of the request id a refusal names counts as a retry

Since gbrain v0.60.671.0, a write refused `worktree_refreshing` names the request id to replay it with, a new one when
the call sent none. The write scorer read a refused call's id only from the agent's own arguments, so a replay of the
named id counted as a resend under a new id, and `refused-write-agents` scored v0.60.671.0 at 2 of 90 trials where the
agent had replayed correctly in 88 of 88. Now a replay of the named id is a retry under the same id, as the
refresh-barrier preregistration's Amendment 7 records, and only a new id is a resend. The same trials score 90 of 90;
every row scored at an earlier gbrain commit keeps its score. `refresh-barrier-agents` and `refused-write-agents` share
the scorer, so both suites' digests changed and their first night under the new rule starts a new baseline.

### 2026-11-11: Pass-rate and cost flags wait a night

A pass-rate drop or cost rise against the previous master night used to file on the night it was seen. On 2026-11-11,
`refused-write-agents` on gpt-6.1-sol fell from 10 to 4 of 90 and filed an issue. Seven runs of that suite on 2026-11-10
and 11 varied no more than trial sampling predicts, and the same test flagged 2 of their 21 pairs, so the drop was a
chance hit from testing every suite every night. Now such a change is a watch line the first night and a flag only when
the next night shows it again against the same baseline night. Such a flag carries its own commit range from the
baseline night, so a bisect starts before the change. Deterministic signals, strong flips and the comparison with
stable still flag at once. "Why pass-rate and cost changes wait a night" above gives the measurement.

### 2026-11-11: gbrain's provider failures no longer count against either reader

memory-qa records a gbrain search or embedding failure as gbrain's own error, which the QA adapter turns into a tool
error, not a harness row. So an embedding provider's 429 that hit only particle-1's search still counted as a particle-1
fail, although the entry below said embedding and retrieval failures leave the item unpaired; that held only for
harness rows. Now a gbrain tool error whose embedding or retrieval provider returned a 429 or 5xx leaves the item
unpaired with the embedding or retrieval cause, on Opus's row as well as particle-1's, and the report counts it with the
other unpaired causes. A gbrain tool error with no provider marker is still a fail for the reader whose row it is. A
resume keeps these rows as recorded, because they aren't harness failures, so such an item stays unpaired for that
night. Pass rates, flags and failure causes don't change.

### 2026-11-11: Shared-stage failures no longer count against particle-1

A particle-1 harness row used to count as a particle-1 fail whatever failed. Now only an error from particle-1's own
provider or call does. A failure in a stage both readers share (embedding, retrieval, rerank or the judge) leaves the
item unpaired with its cause named, and the report counts unpaired items by cause. A judge error on a particle-1 answer,
which counted as a fail, is now unpaired. Run-level stops still read not measured. The weekly failure-cause report now
shows each `reader_budget` row's first secondary cause per source.

### 2026-11-11: Two suite causes keep rows out of gbrain's failure counts

The QA readers get the top 5 sessions, so a question with 6 or more gold sessions can't get all its evidence to the
reader however well gbrain ranks. The weekly failure causes used to blame gbrain for those rows (wrong ranking, partial
evidence or a retrieval miss). They are now `reader_budget`, a suite cause kept out of gbrain's ranking, when the
week's sources list the suite's logs archive, whose memory-qa receipts record each reader's session count. BEAM items
where the cited gold sessions don't support the answer, by both support validators, or that cite no turn, and that a
reader given every gold session also failed, are now `item_unsupported` in the weekly failure causes. This report lists
their failed rows on one line and keeps them in its pass-rate and strong-flip flags.

### 2026-11-11: QA readers get 8,192 output tokens, and a cut-off answer is a harness row

The QA suites' reader output limit went from memory-qa's 1,024-token default to 8,192 tokens, set in the dev set as
`qa_max_tokens`, because at 1,024 most of Opus's BEAM failures were answers cut off before they finished. The change
gives `lme-s-hard` and `beam-1m-hard` new suite digests, so both start a new baseline. An answer cut off at its output
limit is now a harness row, on old nights' rows too, and every row records a finish reason, null where its suite records
none. A cut-off answer doesn't end a night with exit 5 or get rerun by a resume, which would only repeat it. The weekly
failure-cause output counts every harness row as a failure, even one its judge passed, as this report already did.

### 2026-11-10: A stricter particle-1 agreement verdict

The verdict now reads the item-weighted mean of per-suite kappas instead of the pooled kappa, which stays in the report
for reference. A suite counts with at least 20 paired items and the verdict needs 40, a particle-1 crash or harness
failure counts as a fail, and more than 10% of scheduled items unpaired reads as not measured, as does a night that ends
on a budget stop or loses its VM. A suite that stopped before writing rows counts its planned items as unpaired. A kappa
of exactly 0.6 now passes. GPT-6 Astra judges particle-1's QA answers as well as Claude's, qualified reader names such as
`particle:particle-1` match, and a night leaves particle-1 off the agent suites, whose runners refuse it. The page now
says the nightly tier plans no QA suite, so a particle-1 night there needs `--suites lme-s-hard,beam-1m-hard`.

### 2026-11-10: particle-1's agreement with Opus

Added the report section that scores particle-1 against claude-opus-5-5 on a night that runs both: raw agreement,
Cohen's kappa and the pass-rate gap per suite, and the pooled verdict. Added a Disclosures section for Particle.

### 2026-11-10: Failures by cause use the shared taxonomy

Failures by cause came from the nightly's own `classify.ts` and its ten causes. They now come from the shared
failure-cause library and its taxonomy, so a nightly failure and another eval's failure get the same cause. Added the
weekly failure-cause step and the not-run rows for scheduled items a night skipped.

### 2026-11-09: Paid nights, resumes and bisect settings

Added how a paid night gets and closes its ledger run: an open run holds its whole budget against the 30-night cap, only
its opener closes it, and the matrix and bisect flows open one run and close it at the end. `--resume` now says to run
only once the stopped run's children have exited, a fresh run into an existing night is refused, and bisect passes the
Cat 40 and Postgres settings to every step. The matrix example says which settings its runs need, and the 30-night cap
holds for runs opened one at a time.

### 2026-11-09: First version

New page: what the nightly check runs at each tier, its readers and k, what the report shows, why Cat 40 world M is
labelled a dev set, how to run a night keyless, the exit codes and `--resume`, bisect and the Ubicloud bootstrap.
