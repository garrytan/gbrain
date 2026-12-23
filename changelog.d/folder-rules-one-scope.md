---
important: security
---
**Folder rules and enforced member mode apply one set of access rules on every path.**

### Fixed
- Folder rules are applied, approved and resumed by one rule, and enforced member mode uses the same source rules as other reads. Folders without a rule read as before, and there is no new approval step.
- `gbrain doctor` names folder restrictions that are recorded but not in force (`access_policy_pending`), and `gbrain access resume --source <id>` applies them.
<!-- behavior-change: access_rules_one_scope -->
