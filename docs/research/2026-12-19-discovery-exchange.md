# Can one agent help another catch a bug before it edits code?

> **Status:** Hypothesis / proposed test (not a shipped feature) · **Date:** 2026-12-19

**Current hypothesis:** GBrain could give an agent one verified observation from another task when the agent chooses its first test. If that observation helps it catch a bug it would otherwise miss, the team can reuse what it learned without asking every agent to read every conversation.

## Question

A calendar app shows the right meeting time on an ordinary Tuesday. Its recurring events drift an hour after the clocks change. Would an agent working on a weekly delivery schedule think to check the same boundary? And would it leave a timer that fires every 168 hours alone?

## Prior belief and confidence

Low confidence. The two calendars share a failure mode, but a short checklist might work just as well. A suggestion can also persuade an agent to change code that was already correct.

## What would disprove it

A checklist or ordinary search matches the suggested observation on new tasks, or suggestions cause unnecessary edits. Finding a relevant document alone earns no credit.

## Tested revision, method, and strongest baseline

- **Tested revision:** Not yet tested. Design anchored to [GBrain at ad1ff75](https://github.com/garrytan/gbrain/tree/ad1ff753cfa9a01ced4e161ab9632b4cc759d2b2).
- **Strongest baseline:** Compare ordinary GBrain search and a fixed checklist. Give every condition the same model, time and total token budget.
- **Method:** Record the intended first check before the intervention. In the third condition, offer at most one observation: input, expected behavior, actual behavior and a way to reproduce it. Withhold the earlier patch and diagnosis. Use only evidence the recipient can access at that moment. Abstain if the evidence is stale, superseded or unauthorized.
- **Controls:** Pair runs by task, randomize order and isolate sessions. Hold out whole product families. Include correct code, misleading vocabulary matches and revoked access. An independent grader checks whether the first test fails on the defect and passes on the known fix. Count missed defects, needless edits, cost and review time.

## Observed result

Not yet measured. The calendar example is illustrative.

## Limitations

A stronger first test may still lead to a worse repair. Measure the final patch separately, including cases where the right action was to leave the code alone.

## Resulting product decision

Keep proactive suggestions off the release plan. First test whether a lesson transfers. Then test whether GBrain can select it. Only then consider when to interrupt another agent.

## Evidence that would reverse that decision

Before scoring, publish the sample size, minimum useful gain and review budget. Advance only if the lower bound of the paired 95% confidence interval clears that gain against both baselines without more unnecessary edits or review time. Stop on any unauthorized disclosure. Publish ties and losses alongside wins.

## Reproducer

Use a synthetic weekly appointment at 09:00 local time across a daylight saving transition. Compare a calendar-week increment with a fixed 168-hour interval. Reverse the requirement for the elapsed-time control. Reserve fresh cases for scoring.

## Supersedes and next test

Supersedes no prior entry. First give an agent a manually selected observation and compare it with the checklist. If even a well-chosen observation cannot help, stop before building a matcher.
