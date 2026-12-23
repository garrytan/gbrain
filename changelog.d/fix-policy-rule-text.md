---
important: security
---
**Agent policy rules can no longer hold unprintable characters, and `gbrain policy` prints them as text.**

<!-- behavior-change: policy_rule_text -->

If you use an agent policy, upgrade to this release: the problem it fixes is serious.

### Fixed
- `gbrain policy allow`, `ask`, `deny`, `edit` and `accept` refuse a rule that holds an unprintable character and name the line. Tabs, line breaks, emoji and other languages still work.
- Every prompt that asks you to type a code, and the output of `gbrain policy`, print characters without a shape of their own as text, such as `\u{200b}`.
- **What happens to a policy you already approved:** if one of its rules holds an unprintable character, its deny and ask rules and its budgets stay in force, and everything it allowed asks you first. `gbrain policy show` and `gbrain doctor` say so. Run `gbrain policy edit`, check the rules, remove the character and approve them again. Other policies don't change. A rule that prints something like `\u{200b}` in `gbrain policy show` holds a character you couldn't see before, so check that it says what you meant. Restart `gbrain serve` after upgrading, because a running one still uses the version it started with.
