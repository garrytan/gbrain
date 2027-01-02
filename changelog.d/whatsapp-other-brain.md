**A WhatsApp day you deleted stays deleted after a restore, and another brain begins with new messages.**

### Fixed
- When you move WhatsApp to another brain on the same machine, that brain gets what arrives from then on. Older messages stay on the machine, `gbrain doctor` counts them and names the command that adds them. Found and reported by @DaCal90.
- gbrain remembers which days you deleted, in the brain and beside the received messages. They stay off the pages when an older copy of either is put back. If it can't tell whether a message was on such a page, the message stays off and `possible_gap` names its time. Found and reported by @DaCal90.
- The nightly search for opinions no longer sends chats and posts that a collector saved (WhatsApp, Slack as yourself) to your model. To have them read, name their page types in `cycle.propose_takes.types`.
