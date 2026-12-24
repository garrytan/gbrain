**Local execution history now turns on for a personal brain that also has group chats or shared assistants as members.**

### Fixed
- An audience member with no token or OAuth client of its own no longer counts as another person, so failed commands and corrections are recorded by default on such a brain. A second person, a credential bound to an audience member, or `access.serves=several` still keeps it off. Only the owner can read the history.

<!-- behavior-change: personal_episodes_audience_members -->
