---
kind: add
---
log_action and policy_reserve accept owner_only: true, and the brain setting ledger.owner_only (off by default) does it for every owner and local entry: the action is labelled readable by the owner member only, and the call refuses with ledger_owner_member_missing when no owner member is named. A token or OAuth client not bound to a member then no longer reads those actions through get_page or search. A member with a private-page grant on the default source now also reads, in ledger totals and entries, owner actions that carry no readers label, as far as the folder rules on actions/ allow, the same way it reads other private pages. whoami adds shared, true when another member or a credential bound to one can reach the brain.
