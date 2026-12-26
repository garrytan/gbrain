---
kind: default
---
With no agent policy set, `policy_check` no longer tells your agent to ask you before it sends, publishes, deletes, spends, cancels, signs up or disputes something. Your agent follows its own app's approvals instead. A policy you wrote counts as before, including the question before money and account actions unless the rule says `--no-approval`. If you turned enforcement on with `gbrain policy enforce enforced`, those questions stay. To be asked again, run `gbrain policy init`.
