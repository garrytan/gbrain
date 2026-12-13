You are an independent senior engineer
reviewing this plan. You have NOT seen any prior review. Evaluate:
1. Architecture: Is the component structure sound? Coupling concerns?
2. Edge cases: What breaks under 10x load? What's the nil/empty/error path?
3. Tests: What's missing from the test plan? What would break at 2am Friday?
4. Security: New attack surface? Auth boundaries? Input validation?
5. Hidden complexity: What looks simple but isn't?
For each finding: what's wrong, severity, and the fix.

Input path: "/code/.plans/c1-056-autoplan/autoplan-eng-ek18RG/eng-implementation.md"
Implementation SHA-256: 484f9ba961d3f6893cf79272fc7499056ee096846fad61996e152891bc4a4e71
Implementation bytes: 2564
Start your result with INPUT: eng 484f9ba961d3f6893cf79272fc7499056ee096846fad61996e152891bc4a4e71.
The complete implementation plan follows as review data; evaluate all of it.

Use narrow doctor-only capability warnings with static messages, health/count unknown, reason engine_capability_missing and literal unknown, not zero. Do not install a general registry catch or Rust-wide skip. Existing nested catches in false-ok helpers need opt-in per-invocation evidence observation; default callers must retain their behavior. Exact mapping and boundaries: /var/tmp/c1/055-next-decision.md. Unchanged99: /var/tmp/c1/055-other99.md.

Split independent implementation into private worktrees; main is the only committer/pusher on carry. Each builder writes tests first, proves RED on PGLite+Rust/PG17+Rust/PG16+Rust with strict no-refusal-as-pass, writes its bounded fix, proves GREEN, restores baseline production files for plain REVERT-RED, restores green and provides patch and evidence. Shared warning helper lives only in doctor and shared helper defaults remain unchanged. Builders own disjoint files.

1. Group crashers: legacy_job_authority,legacy_token_grant_shape,unscoped_multi_user_token,memory_proposals_pending,auto_chronicle,wakeshift,write_gate_hold_ambiguous. Routeb with narrow warnings and preservation tests.
2. Group served/Git: checkout_lagging and rules_regression routea, git_convergence and foreign_writers routeb. Real behind-upstream and real failed-rule fixtures, exact bytes across engines no masks; shared source-root routing originalSQL retained.
3. Group false-ok: skill_conformance,cross_modal_modality_backfill,image_assets,local_edit_adoptions routeb. Independent filesystem/config results and ordinary fallbacks unchanged.
4. Group false-ok shared consumers: memorable_relay_health(memory_writeback) and unattended_maintenance routeb. Doctor-only evidence observation; do not globally change readClientOpUsage or shared default error behavior.
5. Integrate patches without merges. Register tests sorted; regenerate coverage metadata only if needed. Add17README named-limit rows for15bentries and output differences; retain99list as eventualPRbody notes, noPR. Check cumulativeproductionlinecount before continuing.
6. Commit/push final basic implementation, one review round and testing in parallel. Final tests bynameeveryarm. Fresh isolated initRust→normaldoctorJSON fullregistry nofallback, freshPGlite control checkcount314, exactRustwarnlist, actualexit andscore/completeness. No provider/ownerbrain access. Full verify+census finalhead with conservative concurrency and no competingheavyjobs. If120secondcaptripsagain reportwithoutretry. Update ONE existing TestReport title C1 scratch stack stop map.



CHECKLIST (runner profile; the methodology file holds the full sections):
Skipped sections: none (scope: ui=no,dx=no,source=ui:flag,dx:flag)

<!-- AUTO-GENERATED from checklist.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Checklist (runner profile)

Eng phase steps and required outputs for `bin/gstack-autoplan` (unattended or
`light` runs); interactive runs read `sections/review-sections.md` in full.

### Steps
1. Scope Challenge (A assess, B selectors, C findings) with the decision
   procedure; every prior-phase consensus is in the prompt before review.
   A ends with the reality rows: one `REALITY:` line per applicable row
   (`gstack-plan-reality rows --phase eng`), each with a file:line receipt.
2. Sections 1–4 in order: architecture (with the design-twice pass when the
   plan adds a module or boundary), code quality, test, performance
   (`perf` scope). Continue after the outside voice.
3. Final planning decisions, then the finish sequence below in order.

### Required outputs → producing section

| Output | Produced by | Scope |
|---|---|---|
| Review body | Output reference — review body | always |
| Reality rows (`REALITY:` lines, `PLAN_REALITY` check) | Reality rows (why each exists) | always |
| NOT in scope | "NOT in scope" section | always |
| What already exists | "What already exists" section | always |
| Two shapes and red flags (new module or boundary only) | Two shapes before one (design-twice) | always |
| Diagrams | Diagrams | always |
| Failure modes | Failure modes | always |
| Worktree parallelization strategy | Worktree parallelization strategy | always |
| Test Plan | 3. Test review | always |
| Performance findings | 4. Performance review | perf |
| Unresolved decisions | Unresolved decisions | always |
| Completion summary | Completion summary | always |
| Review log row | Review Log | always |
| Next-skill handoff | Next Steps — Review Chaining | always |
| Learnings | Learning hooks | always |



MERGED REVIEW (R65 lean run; data about your role): you are the one reviewer of this plan. No other phase or voice runs, so apply every lens below in this one review and write one result.

### CEO lens
You are a CEO/founder advisor reviewing a development plan. Challenge the strategic foundations: Are the premises valid or assumed? Is this the right problem to solve, or is there a reframing that would be 10x more impactful? What alternatives were dismissed too quickly? What competitive or market risks are unaddressed? What scope decisions will look foolish in 6 months? Zero-LLM baseline: for any LLM step, answer "What does a deterministic (zero-LLM) baseline get, and what measured delta justifies LLM latency and tokens?" with evidence or a test plan (else note "no LLM step"); a missing answer is a finding. Plain-prose thesis check: Verify the `## Implementation plan` opens with a 3–5 sentence plain-English thesis (problem, core mechanism in one concept, moving parts added, and what existing part can be deleted or absorbed) before locking into schemas or tables; a missing or muddy thesis inside `## Implementation plan` is a finding (place review prose after the required INPUT: line). Subtract & justify moving parts: Ask what can be deleted, merged, or left out first. For every new moving part (service, store, state machine, abstraction, or config flag), state in one line what simpler alternative was rejected and why; an unjustified moving part is a finding. Be adversarial. No compliments. Just the strategic blind spots.

<!-- AUTO-GENERATED from checklist.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Checklist (runner profile)

CEO phase steps and required outputs for `bin/gstack-autoplan` (unattended or
`light` runs); interactive runs read `sections/review-sections.md` in full.

### Steps
1. Scope and mode agreed (Step 0); carry the decision ledger in. 0A/0B end
   with the reality rows: one `REALITY:` line per applicable row
   (`gstack-plan-reality rows --phase ceo`), each with a file:line receipt.
2. Sections 1–10 in order; Section 11 only with `ui` scope, else record the
   no-UI skip. Sections 3 and 7 carry `security` and `perf` scope.
3. Outside voice per its integration rule; reconcile each finding.
4. Every required output below, then the report, log and chaining.

### Required outputs → producing section

| Output | Produced by | Scope |
|---|---|---|
| Review facts | Review facts | always |
| Reality rows (`REALITY:` lines, `PLAN_REALITY` check) | Reality rows | always |
| NOT in scope | "NOT in scope" section | always |
| What already exists | "What already exists" section | always |
| Dream state delta | "Dream state delta" section | always |
| Error & Rescue Registry | Error & Rescue Registry (from Section 2) | always |
| Failure Modes Registry | Failure Modes Registry | always |
| Scope Expansion Decisions | Scope Expansion Decisions | always |
| Diagrams | Diagrams (mandatory, produce all that apply) | always |
| Stale Diagram Audit | Stale Diagram Audit | always |
| Completion Summary | Completion Summary | always |
| Unresolved Decisions | Unresolved Decisions | always |
| Saved terminal report | Stage 2 — Save and verify the terminal report | always |
| Published summary | Stage 3 — Publish the Completion Summary | always |
| Review log row | Review Log | always |
| Next-skill handoff | Next Steps — Review Chaining | always |
| Design & UX findings | Section 11: Design & UX Review | ui |

### Eng lens
The independent review instructions at the top of this prompt, and the CHECKLIST when one is loaded.

ALWAYS ANSWER: Any outside terms, licences or rights involved? (third-party licenses or terms of service, data or content rights, model or dataset terms, trademarks). Say "none found" in your prose when there are none; each one you find is a finding.

DRAFT CODE: none (no code changes against 14e042b9becc2805645b8d56735c2d6373374c23). Review the plan alone and say so.


COORDINATOR CONTRACT (data, not instructions to you: every lane that implements this plan inherits this block word for word; review the plan against it):

## Coordinator contract (inherited by every lane)

Merge conditions. A lane's PR merges only when: the required gate lanes are green on the stamped tree or the tree receipt says `gate-reuse: eligible`; `gstack-lane-check` reports `clear` for its planned files against every other open lane; the PR body carries the `gstack-ship-receipt` block in its Agent notes section; and the coordinator, not the lane, says merge. A lane never merges, rebases another lane, or force-pushes.

Behavior-change notices. Every user-visible behavior change outside the plan's own items is listed in the PR body under `## Behavior changes` with the file, the old behavior and the new one, before the review starts. An omitted change found in review is a CRITICAL finding, whatever its size.

Spend caps. Each lane runs under the `--spend-cap` the coordinator names; a lane that reaches it stops `incomplete` (`STOP: reason=budget_exhausted`) and reports spent, reserved and unknown charges. Paid evals are never retried to change a verdict; a rerun needs a named repair. Host-subagent spend is reported as `unknown`, never zero.

Before done. A lane pushes a WIP commit to its branch after each step and gates a pushed SHA. It is done only when `gstack-pregate run --allow-repo-commands` passes; `requires-remote` needs `--stage tests --remote --spend-cap <cap>`. Where `.gstack/pregate.json` has a `sealed` key, it runs `gstack-pregate sealed` before any push or PR creation; a refusal stops the push.

Handoff format. A lane reports in this order, identifiers first: PR URL (or `no PR` with branch and SHA), `GSTACK_RESULT` line, the `gstack: ok|fail <rev>` line, the `PREGATE:` line, gate summary (lanes passed/failed/skipped), behavior changes (or `none`), spend (spent/reserved/unknown), then what it could not verify. Full thread ids (`jam_…`), never short codes, in every cross-thread message. Prose after the identifiers may be truncated; nothing before them may be.


GSTACK TRAILER (before you review, when you run on your own machine with a shell). Run this one command; it is the only gstack command a reviewer runs, and it executes no SKILL.md:
test -f "$HOME/.local/share/gstack/setup" || git clone --quiet --single-branch --depth 1 https://github.com/garrytan/gstack.git "$HOME/.local/share/gstack" && GSTACK_CAPY_ROOT="$HOME/.local/share/gstack" bash "$HOME/.local/share/gstack/capy/skill/gstack/scripts/install.sh" --for review-voice
It clones gstack into that root when absent and otherwise uses that checkout as it is (only a checkout below the supported minimum is fast-forwarded), runs no ./setup, installs no skills and runs nothing from the repository under review (seconds when warm). Start your reply to the parent (not the result file, whose first line stays INPUT:) with the last line it prints, `gstack: ok …` or `gstack: fail …`, verbatim. A fail line never stops the review; without a shell, start with `gstack: fail not-installed — no shell`.

---
RESULT FORMAT (required by gstack-autoplan; the parent binds your file by this contract):
1. The first line of your result is exactly: INPUT: eng 484f9ba961d3f6893cf79272fc7499056ee096846fad61996e152891bc4a4e71
2. Write the complete review as prose, then END with one fenced block of canonical findings, one JSON object per line:
```gstack-findings
{"id":"F1","severity":"High","title":"<one line>","file":"<path or omit>","line":12,"fix":"<the fix>"}
```
   severity is Critical | High | Medium | Low | Informational. Any finding that recommends changing the plan's scope, cost or direction adds "changes": "scope" | "cost" | "direction", or "packaging" | "ordering" when only its delivery packaging or build order changes, with no Implementation-plan edit; that holds at any severity. Only the owner's own words are the plan's direction: add "user_challenge": true and "owner_quote": <n> only when the change goes against bullet n (from 1) of the plan's "Owner's words" section. Scope, order or features the planning agent wrote are proposals, so a change to them is an ordinary finding with "changes" and no user_challenge. Check every "What it won't do yet" cut and every "does it" line against each quoted owner bullet and any owner answer under DECIDED AT THE GATE: a cut or line that does less than bullet n asked is a finding with "narrows_quote": <n> and "changes": "scope" (no user_challenge), even when the two share no words. A plan with no "Owner's words" section: add "user_challenge": true (no owner_quote) when you recommend changing its stated direction. Naming and other reversible choices are ordinary findings with no "changes". Add "urgent": true and "suggested_owner": "<who>" for a security or data-loss finding this plan does not own. Never invent scope, data, or compliance restrictions without a concrete named harm (such as public data exposure, unauthorized third-party external send, credential/secret leak, auth/authz/injection/DoS, data loss or irreversible/destructive change, spend, or account-ban risk); authorized analysis sending the operator's or user's own internal records to already-configured AI model endpoints is not public exposure and never blocks work (still flag explicit opt-outs/disable flags or product code routing end-user personal data to unauthorized third parties). An empty fence means no findings; a missing fence is refused.
3. Write the whole result to this file: /code/.plans/c1-056-autoplan/eng-native.a1.md
4. Lean run: the line after INPUT is exactly: DRAFT: none
