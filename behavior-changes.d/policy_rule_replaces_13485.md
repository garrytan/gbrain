---
kind: action
---
Run gbrain policy show once if you ever lowered a spending limit with gbrain policy allow. Until now a lower limit was added beside the higher one, and the higher one kept answering, so agents could still be allowed the larger amount. gbrain policy show now prints a Check line for each such pair, and gbrain doctor warns. Nothing is changed for you: set the rule you want again in your own terminal and it replaces the other. Also check that a deny you set for one merchant is still listed: a rule for another merchant whose name shortened to the same rule id could have replaced it. From this version a new rule replaces only the rule with the same verb, merchant, recipient, currency and window, and the reply names what it replaced.
