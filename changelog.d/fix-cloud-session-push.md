---
important: data-loss
---
**New cloud sandbox sessions push your agent workspace again, and a session that does not push says so.**

### Fixed
- In a cloud sandbox, the push after every turn never started in a new session, and nothing said so. `gbrain bootstrap attach` now prints one line for your cloud environment's setup script. With it, new sessions push on their own. It allows one repository, and only sessions that GitHub says are yours. (#13412)
- A cloud session whose work is not being pushed now says so at session start and with the next prompt, and gives the command to run. (#13412)
- The background push no longer needs a brain on the machine. Before, it failed without a message in a sandbox that had none, even after `gbrain bootstrap attach`. (#13412)

Contributed by @DaCal90
