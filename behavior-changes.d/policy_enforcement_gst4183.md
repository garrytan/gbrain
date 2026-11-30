---
kind: add
---
The agent policy has an enforcement mode, advisory by default, so nothing changes until you set it. gbrain policy enforce enforced makes gbrain refuse its own outside actions the policy denies, asks about or has no budget left for: a page purge run from an agent session (gbrain delete --purge, or gbrain pages purge-deleted inside the 72-hour restore window) answers policy_approval_required until you approve that one call with gbrain policy approve <id> (single use, valid 10 minutes), and policy_reserve answers policy_budget_exhausted and holds nothing when a day, week or month budget has no room. gbrain policy enforce host leaves every decision to your host. Only you change the mode or approve an action, at your own terminal or in the owner session.
