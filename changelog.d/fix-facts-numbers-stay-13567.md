---
important: data-loss
---
**Saving one fact or take no longer changes the numbers in the other rows of its table.**

### Fixed
- When gbrain saved a fact or a take, it also rewrote the other rows of a `## Facts` or takes table, so `€1,200` became `1200`, `73.4%` became `0.73` and `0.734` became `0.73`. The cells now stay as you wrote them until their value changes. Numbers an earlier version already changed are not brought back; an earlier commit in your brain folder's Git history has the original. (#13567)
- A fact that is replaced by a newer one keeps what its `context` cell said, behind `superseded by #N`. Before, that text was removed. (#13567)
