### Added

- **What needs you this week, at home and on your teams.** Your agent now starts each session with a short block of the household and team records that are overdue or at risk (at most 5 lines, only when something is), and `gbrain at-risk` (the `at_risk` tool, now on the starter tool list) gives the full ranked list. Turn the block off with `gbrain config set context.at_risk off`. Each reader sees only the records it may read, so a team member never sees another team's titles or counts.
- **Renewals.** `gbrain household add renewal --cancel-by <date>` tracks a subscription you keep or cancel by a date; it turns at risk a week before and proposes "keep or cancel", which needs your yes.
- **Team records.** On a brain that serves several people, `gbrain household add <kind> --team <group>` writes a team deadline, renewal or invoice under `team/<group>/due/`, read by the owner and that access group. A one-person brain refuses with a fix that names the right step for why it serves one person.

<!-- behavior-change: at_risk_session_section_gst4183 -->
