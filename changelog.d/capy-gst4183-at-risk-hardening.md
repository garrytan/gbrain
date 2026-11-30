**The "Needs you this week" block marks adults-only and team lines [DM only] for group chats, never shows guest or external records, and stops reading incomplete because of deleted or other teams' records.**

### Fixed
- Each line of the at_risk session block (and of OpenClaw's copy and `context_pack` `at_risk` text) that a family chat cannot read ends in `[DM only]`: bills, renewals, returns, credits, records about a child, team records, and records whose readers leave out the family chats group. The first line tells the agent to use those lines for the work, never volunteer them in a group chat, and offer them in a private chat. The owner still gets every line.
- The block's trust check uses each page's effective tier (the canonical page verdict proactive surfaces use, which caps a guest source's pages), not the stored tier, and leaves out any record whose tier would need a data envelope, since the block renders no trust label. `at_risk` itself still returns such records, labelled.
- Deleted records are no longer kept in the candidate list, and other teams', private and quarantined records are filtered out before the 2,000-record limit; private, quarantined and below-floor records are filtered out before the 50-item check. Before, more than 2,000 tombstones or another team's records could make every reader's block read `household_scale`, and a caller could learn a count it cannot read.

<!-- behavior-change: at_risk_dm_only_marks_gst4183 -->
