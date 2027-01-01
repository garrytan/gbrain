# GBrain research beliefs and experiment log

- **We keep a public, append-only record of what we have measured, what failed, and what remains an open hypothesis.** Read relevant entries here before starting retrieval, evaluation, or storage-architecture work so we do not repeat dead ends or confuse an unmeasured design bet with a shipped guarantee.
- **Measured beliefs stay separate from hypotheses.** Every measured claim cites a public commit, pull request, or [garrytan/gbrain-evals](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks) report; anything without a public measurement is explicitly labeled as a **hypothesis / proposed test**, never as a shipped feature.
- **No bureaucratic entry is required for routine engineering work.** Only add or supersede an entry for material discoveries, evaluation outcomes, negative or null results, architectural hypotheses, or belief reversals alongside the related PR.

## Current beliefs and active hypotheses

| Date | Entry | Status | Summary |
|---|---|---|---|
| 2026-12-28 | [The right page is not enough: show the lines that answer](2026-12-28-show-the-lines-that-answer.md) | **Measured belief** | On 293 questions over long chats the delivered text held the answer in 238 `recall` answers instead of 176, in half the characters, once rows showed the paragraphs that match the question ([#14745](https://github.com/garrytan/gbrain/pull/14745)). Replaces section delivery as the default; a group of short pages that got worse in `recall` was fixed by also searching the subject's other names (23, then 67 of 103), and no agent benchmark has measured it yet |
| 2026-12-23 | [Opt-in feature usefulness review (17 features kept off) and the live-trial rule](2026-12-23-opt-in-feature-review-and-trial-rule.md) | **Measured belief + negative / null findings** | Records 17 opt-in toggles kept off across three groups (4 caused harm in tests, 7 tested without clear benefit, 6 never properly measured); notes that 6 search toggles wait for one isolated fair retest each while staying on the `rust-next/` "do not port" list until one passes and the owner agrees (11 stay off without a retest); and sets the live-trial rule requiring an owner, end date, and server-recorded measure before starting. |
| 2026-12-19 | [Can one agent help another catch a bug before it edits code?](2026-12-19-discovery-exchange.md) | **Hypothesis / proposed test (not shipped)** | Tests whether offering one verified, access-checked observation from another task helps an agent choose a stronger first test than ordinary GBrain search or a fixed checklist without causing unnecessary edits. Anchored to [ad1ff75](https://github.com/garrytan/gbrain/tree/ad1ff753cfa9a01ced4e161ab9632b4cc759d2b2); keeps proactive suggestions off the release plan until paired held-out results clear the falsification bar. |
| 2026-12-18 | [Can a single Rust process keep memory searchable while it changes?](2026-12-18-single-host-rust-memory.md) | **Active architectural hypothesis (not shipped)** | Evaluates whether one SSD-backed Rust process (`rust-next/`) can sustain 1M pages and 100 active agents while keeping PostgreSQL and PGLite supported. Anchored to [#12087](https://github.com/garrytan/gbrain/pull/12087) (`501927be95`), separates public code and ledger checks from unpublished exploratory synthetic probes, documents the planned matched PostgreSQL 16 + `pgvector` comparator, and sets falsification targets without reopening the shelved PostgreSQL accelerator. |
| 2026-12-15 | [What does "every" mean?](2026-12-15-what-does-every-mean.md) | **Hypothesis / proposed test (not shipped)** | Ranked retrieval finds candidates; an exact count requires a defined authorized snapshot, stable identity, complete coverage, four-valued evidence, and per-item proof. Unknown is not zero. Maps what merged [#6271](https://github.com/garrytan/gbrain/pull/6271), [#6738](https://github.com/garrytan/gbrain/pull/6738), and [#7230](https://github.com/garrytan/gbrain/pull/7230) solved vs what remains open. |
| 2026-12-15 | [Finding the right document can still yield a wrong answer](2026-12-15-finding-right-doc-wrong-answer.md) | **Measured belief + negative findings** | Delivering matching sections of long governing documents (>=20k chars) recovered +9.58 to +10.0 pp on conflicting-source tasks and shipped on by default in [#10505](https://github.com/garrytan/gbrain/pull/10505). Preserves the failed October `F5` generalization on independent prose and separates external self-reported numbers from matched current baselines. |
| 2026-12-15 | [Agent-native Rust design: recover guarantees from Postgres before choosing mechanisms](2026-12-15-agent-native-rust-design.md) | **Superseded (2026-12-17) — see [Rust engine roadmap](../architecture/rust-roadmap.md)** | Historical two-direction review preserved intact beneath a 2026-12-17 status banner: the PostgreSQL Rust accelerator (Direction A) was permanently shelved after native PostgreSQL 16 + `pgvector` and SQL lexical tuning won on complexity vs end-to-end benefit; the native engine in [`rust-next/stage1-integrated/`](../../rust-next/stage1-integrated/) (Direction B) is the active Rust track while PostgreSQL and PGLite remain supported. |

## Related documentation

- **Current verified wins and honest losses:** [docs/proof.md](../proof.md) and [docs/eval-bench.md](../eval-bench.md).
- **Full benchmark reports and preregistrations:** [garrytan/gbrain-evals](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks) — link reports there instead of duplicating result tables here.
- **Earlier internal experiment archive (Nov 2026 and prior):** [internal/docs/research/README.md](../../internal/docs/research/README.md).

## Operating rules

1. **Keep original evidence when beliefs change.** Do not erase or overwrite a failed or superseded belief. Add a new dated file that names what it supersedes and why.
2. **Preserve negative findings alongside successes.** Record ordinary-search sufficiency, inconclusive runs, failed transfer to independent prose or new schemas, and superseded architectural assumptions.
3. **Link public `garrytan/gbrain-evals` reports rather than duplicating results.** Summarize the key numbers with uncertainty bounds and link the primary report and commit/PR.
4. **One file per experiment (`YYYY-MM-DD-<short-slug>.md`).** Separate files avoid merge contention across concurrent PRs; update the index table above only when current beliefs or active hypotheses change. Because dated entries are append-only, place `<!-- repo-paths: historical -->` above a section naming retired `scripts/` or `test/` paths and `<!-- gbrain-cli: historical -->` on or above a code fence or inline snippet naming retired CLI commands so CI doc guards stay green without rewriting history.
5. **Never require entries for routine work.** Bug fixes, refactors, and ordinary maintenance ship without a research entry unless they uncover a material empirical or architectural finding.
6. **Public-safety and source discipline.** Cite verified public sources (commits, PRs, public eval reports) for every measured claim. Label unmeasured designs as hypotheses or proposed tests. Use generic synthetic placeholders (`alice-example`, `acme-example`) and never commit private data, personal or private agent names, internal tracker IDs, or sealed evaluation material.

## Entry template

Create `docs/research/YYYY-MM-DD-<short-slug>.md` with the sections below:

```markdown
# <Short, concrete title>

> **Status:** <Measured belief | Hypothesis / proposed test (not a shipped feature) | Active architectural hypothesis | Negative / null finding | Superseded by YYYY-MM-DD-...> · **Date:** YYYY-MM-DD

- **We learned / Current hypothesis:** 2–3 plain sentences leading with the takeaway, stating failures or unmeasured scope plainly, and naming what to do.

## Question

What specific question this investigates and why it matters for GBrain users or agents.

## Prior belief and confidence

What we believed before testing (or currently believe) and how confident we are.

## What would disprove it

Concrete evidence or outcome that would falsify the hypothesis or overturn the prior belief.

## Tested revision, method, and strongest baseline

- **Tested revision:** Release version and commit SHA (or `Not yet tested — design hypothesis anchored to <version>`).
- **Strongest baseline:** The strongest existing GBrain path, plain-file agent, SQL/zero-LLM baseline, or simpler alternative compared against.
- **Method and controls:** Corpus, ablations, holdout/transfer checks, and negative controls.

## Observed result

Measured numbers with confidence intervals, sample sizes, and public cost where measured, linking the primary report — or explicitly `Not yet measured — hypothesis / proposed test`.

## Limitations

Scope bounds, counterevidence, negative findings (ordinary-search sufficiency, inconclusive cells, failed transfer), and what this does not prove.

## Resulting product decision

Shipped, kept, reverted, not built, or held as an unshipped hypothesis — and the current belief going forward.

## Evidence that would reverse that decision

The exact measured outcome or failing test that would flip the product decision.

## Reproducer

Public PR/commit links, benchmark report URLs, commands, or proposed test contract needed to verify or rerun the check.

## Supersedes and next test

Which prior entry (if any) this supersedes, and the single sharpest next test.
```
