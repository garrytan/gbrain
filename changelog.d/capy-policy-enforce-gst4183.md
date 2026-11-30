**Your agent policy can now be enforced: turn it on and gbrain refuses its own outside actions the policy denies, asks about or has no budget left for, until you approve that one action.**

### Added
- `gbrain policy enforce advisory|enforced|host` sets how the policy applies. `advisory` (the default) changes nothing. `enforced` makes a page purge run from an agent session (`gbrain delete --purge`, or `gbrain pages purge-deleted` inside the 72-hour restore window) answer `policy_approval_required`, and `policy_reserve` answer `policy_budget_exhausted` and hold nothing when a day, week or month budget has no room, even when another rule would allow the spend. `host` leaves every decision to your host.
- `gbrain policy approve <approval_id>` (or the owner session's `POST /admin/api/policy/approve`) approves one held action. The approval covers that exact call once, within 10 minutes, and only you can give it. A purge approval lists and covers the pages that were soft-deleted when the agent asked; pages deleted later wait for a new one. An agent's call that a running `gbrain serve` carries out is checked as the agent's; a serve started by an older gbrain refuses an agent's purge with `owner_unavailable` until it is restarted, and still runs a plain soft delete.
- `gbrain policy allow ... --no-approval` lets an allowed spend, cancel, sign-up or dispute go ahead without asking you first.
- `policy_check` and `log_action` are on the starter tool list, so every harness reaches them without asking for more tools. `policy_check` answers with the mode in effect and, when a budget has no room left, which budget and when it resets.
- `log_action` and `policy_reserve` take `owner_only: true`, and `gbrain config set ledger.owner_only true` does it for every owner entry, to keep an action to the owner's member.
- `whoami` says whether the brain is shared with another member.

### Changed
- With no policy set, `policy_check` now asks you first before an outside send, publish or delete too, not only before money and account actions (not in host mode).
- `gbrain policy init --preset` adds the preset under your own rules instead of replacing them, and a preset that only tightens your policy applies without a code.
- A member with a private-page grant on the `default` source reads the owner's unlabelled actions in ledger totals and entries, as far as folder rules allow.

### Fixed
- An agent policy approval that no longer verifies after an upgrade or rollback now says so (`policy_upgrade_reapproval`) and names the `gbrain policy accept` line to run.

<!-- behavior-change: policy_no_policy_asks_first_gst4183 -->
<!-- behavior-change: policy_enforcement_gst4183 -->
<!-- behavior-change: policy_preset_layers_gst4183 -->
<!-- behavior-change: policy_upgrade_reapproval_gst4183 -->
<!-- behavior-change: ledger_owner_only_gst4183 -->
