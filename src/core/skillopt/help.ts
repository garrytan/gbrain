/**
 * gbrain skillopt --help text.
 */

export const SKILLOPT_HELP_TEXT = `gbrain skillopt <skill-name> [flags]

Goes away on or after 2027-01-12; works as before until then. Your skill files
stay. docs/guides/skill-development.md says how your agent does this instead.

Self-evolving skill optimization. Treats SKILL.md as the trainable parameters
of a frozen agent. Validation-gated, budget-capped, atomic-versioned.

By default it runs ONE gated rewrite: a forward pass on one train batch, one
whole-body rewrite, then the selection gate. --loop runs the iterative edit
loop instead. The loop is deprecated and will be removed on or after
2026-12-03: on gbrain's benchmarks it tied the one-shot rewrite (same held-out
score at ~1.8x the cost). Nothing replaces it; edit the skill directly.

Based on SkillOpt (arXiv 2605.23904, MSR May 2026).

Required (one of):
  --benchmark <path>            JSONL benchmark file
  --bootstrap-from-skill        Auto-build a starter benchmark from SKILL.md
                                itself (no routing-eval needed). Emits ~15 tasks
                                + rule judges, writes the review sentinel. The
                                recommended way to start a brand-new benchmark.
  --bootstrap-tasks N           How many starter tasks --bootstrap-from-skill
                                generates. Default 15, max 50.
  --bootstrap-from-routing      Auto-build benchmark from routing-eval.jsonl
                                (writes sentinel; requires --bootstrap-reviewed
                                after human review)
  --bootstrap-reviewed          Confirm bootstrap benchmark was hand-reviewed

Training knobs (--epochs, --lr, --lr-schedule apply to --loop only;
--batch-size is also the one-shot forward-pass size):
  --epochs N                    Default 4
  --batch-size N                Default 8
  --lr N                        Max edits per step. Default 4
  --lr-schedule cosine|linear|constant
                                Default cosine
  --split TRAIN:SEL:TEST        Default "4:1:5"; refuses if D_sel < 5

Models:
  --optimizer-model MODEL       Reflects + proposes. Default models.tier.deep
  --target-model MODEL          Executes the skill. Default models.tier.subagent
  --judge-model MODEL           Scores rollouts. Default models.tier.reasoning
  --reflect-max-tokens N        Output cap for every optimizer call (patch and
                                rewrite reflect). Beats the
                                skillopt.reflect_max_tokens config; default
                                32000 for thinking optimizers, 4096 otherwise.
                                Raise it when the receipt reports
                                reflect_*_truncated. Judge/bootstrap caps are
                                separate.
  --models-strict               Abort before any spend unless every active
                                model (optimizer, target, judge, expansion,
                                chat, embedding, reranker when enabled) was
                                chosen by touchpoint-specific configuration,
                                not models.default or a built-in default.
                                Same as skillopt.models_strict=true.

Modes:
  --loop                        Iterative reflect loop (edit ops, epochs).
                                Deprecated: removed on or after 2026-12-03.
                                Default is one gated one-shot rewrite.
  --dry-run                     Models plan, strict verdict + cost estimate,
                                no LLM calls (exit 1 only on a strict failure)
  --no-mutate                   Write proposed.md without replacing SKILL.md
  --allow-mutate-bundled        Required to mutate a bundled skill in place.
                                ALSO requires --held-out (>=5 rows); without it
                                the run hard-refuses (exit 2). Drop this flag to
                                get proposed.md for review instead.
  --json                        Machine-readable stdout

Safety:
  --max-usd N|off               Hard cap. Default 5.00. Preflight refuses
                                if estimate exceeds. A model with no price
                                runs under the default with a warning; an
                                explicit cap refuses it before any spend
                                until you register its rate (gbrain pricing
                                set). off runs uncapped (spend still ledgered).
  --max-cost-usd N              Legacy spelling of --max-usd; 0 still means
                                uncapped (deprecated: write --max-usd off).
  --no-max-cost                 Shorthand for --max-usd off.
  --max-runtime-min N           Wall-clock cap. Default 30
  --force                       Bypass dirty-working-tree refusal (rare)
  --resume <run-id>             Resume a prior interrupted run

Batch + fleet + background:
  --all                         Optimize every skill with a benchmark
                                (per-skill cap = --max-usd; brain-wide
                                cap = --brain-wide-max-cost-usd, default $10)
  --brain-wide-max-cost-usd N   Cumulative ceiling for --all (default 10.00)
  --target-models a,b,c         Fleet mode: optimize ONCE per model. Always
                                runs no-mutate; per-model receipts under
                                skills/<name>/skillopt/fleet/<slug>/
  --background                  Submit as a Minion job + print job_id; exits.
                                Combine with --follow to attach.
  --held-out <path>             Independent held-out test set (JSONL, same shape
                                as the benchmark). The held-out gate refuses to
                                promote a candidate whose held-out score is below
                                baseline (benchmark-gaming defense). REQUIRED
                                (>=5 rows) to mutate a bundled skill in place.

Exit codes:
  0 = improved + accepted (or --no-mutate proposed.md written)
  1 = no improvement (the optimizer replied usably; best skill unchanged)
  2 = aborted (dirty tree / over budget / bench validation / etc.) or errored,
      including a run whose optimizer never produced a usable reply
      (optimizer_output_unusable). Errored and aborted runs keep their
      checkpoint and print the exact resume command.

Diagnostics:
  Every run prints a models banner (each touchpoint, its model and the flag or
  key that chose it) before any spend, and a "Models called" table (including
  engine-internal query expansion and embeddings) at the end. Each error code
  in the summary links to its fix in docs/guides/skillopt.md#<code>.

Examples:
  # Generate a starter benchmark from the skill itself (recommended):
  gbrain skillopt meeting-prep --bootstrap-from-skill
  # ...then review + strengthen the judges, delete the sentinel line, and run:
  gbrain skillopt meeting-prep --bootstrap-reviewed --split 1:1:1

  # Bootstrap benchmark from existing routing-eval, then review:
  gbrain skillopt meeting-prep --bootstrap-from-routing

  # After review (sentinel deleted), run the optimizer:
  gbrain skillopt meeting-prep --bootstrap-reviewed

  # Dry-run cost preview:
  gbrain skillopt meeting-prep --dry-run

  # Optimize a bundled skill in place (requires an independent held-out set):
  gbrain skillopt brain-ops --allow-mutate-bundled --held-out skills/brain-ops/held-out.jsonl
  # ...or omit --allow-mutate-bundled to get proposed.md for manual review (no held-out needed).

  # Resume after interruption:
  gbrain skillopt meeting-prep --resume <run-id>

See: docs/guides/skillopt.md
`;
