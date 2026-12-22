**WhatsApp exports from any iPhone or Android phone are now read, and each message keeps the day it was sent.**

### Fixed
- `gbrain extract-conversation-facts` now reads WhatsApp exports with `/`, `.` or `-` dates and a 12-hour or 24-hour clock. Before, exports from US iPhones and from Android phones outside the US gave no facts (#13249).
- Day and month are now read in one order for the whole chat, chosen from its own dates. Before, a US iPhone with a 24-hour clock had `3/5/24` read as 3 May and lost every message sent after the 12th of a month. Discord and Teams exports with the day first are read the same way.
- A chat whose dates fit both orders is named with both days, and `gbrain config set brain.date_order day_first` or `month_first` decides it.
- A WhatsApp photo or file is credited to the person who sent it, not to the person who wrote before them.

### Upgrading
- Chats that gave no facts before are read on the next run.
- A chat that was read with the wrong month keeps those facts until you run `gbrain extract-conversation-facts --source-id <source> --slug <slug> --force`. This calls the extraction model again and replaces the facts it took from that chat, so facts you confirmed there lose their confirmation (#13276).
