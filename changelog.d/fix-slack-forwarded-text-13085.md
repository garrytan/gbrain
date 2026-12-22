**Messages forwarded in Slack are kept, under the name of the person who wrote them.**

### Fixed
- The Slack source stores the words of a forwarded message as its original author's own message, marked with who forwarded it and when it was written. Before, the day page showed only the forwarder's name and any note they added, and the sync still reported the day as synced. Contributed by @DaCal90 (#13085).
- On the first sync after the upgrade, days inside the lookback window (7 days by default) that hold a forward are rebuilt and their facts extracted again. Days without one are not. For older days, and for forwards posted as thread replies, run `gbrain sync --source <id> --full`.
- A pasted transcript line after a carriage return or a Unicode line separator no longer reads as a message from another speaker.
