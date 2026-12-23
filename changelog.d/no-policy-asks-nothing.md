**Your agent no longer asks for permission when you never wrote an agent policy.**

### Changed
<!-- behavior-change: no_policy_asks_nothing -->
- Without an agent policy, `policy_check` answers `none` and leaves the decision to your agent's own app. Until now it told the agent to ask you before every message, purchase, deletion and sign-up. A policy you wrote works as before, and so does enforcement if you turned it on. `gbrain policy init` brings the questions back.
