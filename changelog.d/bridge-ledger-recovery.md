**A lost reply no longer prompts agents to record a spend or reserve a budget twice.**

### Fixed
- The remote stdio bridge now tells the agent to check the ledger before retrying `log_action` or `policy_reserve`. With no original `request_id`, it says not to resend. Contributed by @DaCal90 (#11740, #11741).

<!-- behavior-change: bridge_ledger_recovery_11740 -->
