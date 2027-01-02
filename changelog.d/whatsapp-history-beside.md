**WhatsApp messages keep arriving while a part of your phone's older history can't be fetched.**

### Fixed
- After a restart, one address for older history that took the connection and never answered kept gbrain from connecting to WhatsApp, so no new message came in. Now it connects first and fetches the rest beside that, each time with more patience. `gbrain doctor` and `/admin/api/v1/message-connections` say that a part is missing until it is there. Found and reported by @DaCal90.
- The guide says what to do when you restore a backup from before you linked WhatsApp. Reported by @DaCal90.
- A folder with the chat apps' files that gbrain can't look into is a warning in `gbrain doctor` instead of ending it. Reported by @DaCal90.
