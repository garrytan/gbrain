**Agents can change data in a connected service with the tools you name, and a lost answer never leads to a second change. Logging in to a service isn't switched on yet.**

<!-- public-surface: no-behavior-change: adds the option --writes, two subcommands and three error codes to gbrain services, which can't be used before login is switched on -->

### Added
- `gbrain services allow --writes <tools>` names the tools an agent may use to change data. Every other tool that isn't read-only stays refused. Your agent sees these tools marked as changing data, so its own approval still asks.
- GBrain saves a note on disk before it sends a change, and changes with one tool go one at a time. If the answer is lost, that tool stops on that account for every agent until you have checked the service and run `gbrain services clear-write <id>`. `gbrain services writes` shows what is open. Notes never hold the content of a change.
- When a service that was down answers again, an agent can get its tools back without a restart.
