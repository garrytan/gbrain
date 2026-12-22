---
important: security
---
**A lower spending limit now ends the higher one, and setting a rule for one merchant no longer deletes a deny for another.**

<!-- behavior-change: policy_rule_replaces_13485 -->

### Fixed
- `gbrain policy allow spend --amount 50 --currency USD` after a 200 USD rule left both in the policy, and 150 USD was still allowed while the reply said the new rule was in force. A new rule now replaces the one with the same verb, merchant, recipient, currency and window, and the reply and the terminal prompt name what it replaced. (#13485)
- Two merchants whose names shorten to the same rule id, such as names without Latin letters, no longer overwrite each other's rule.
- The reply and the prompt list every rule that still answers beside the new one, such as `allow send --to known` after `deny send`, a rule that allows more than a new limit, or one that goes on allowing when a budget is used up. Before, the reply only said the new rule was in force.
- **Not repaired for you:** a policy that already holds two limits keeps both, and the higher one keeps answering. `gbrain policy show` and `gbrain doctor` point it out; set the rule you want again and it replaces the other.
- `gbrain policy allow`, `ask` and `deny` refuse while the policy's approval no longer verifies. Before, the change dropped every rule already in the policy.
