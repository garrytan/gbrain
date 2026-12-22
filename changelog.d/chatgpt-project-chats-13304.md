**`gbrain connectors sync chatgpt` now brings the chats of pinned ChatGPT Projects, which it left out without saying so.**

### Fixed

- ChatGPT leaves the chats of a pinned Project out of its main conversation list. The ChatGPT connector read only that list and the archived one, so whole Projects were missing while the sync reported success. It now asks every Project for its chats. The first sync after the upgrade also brings their older chats, without `--full`. That sync can take longer, because it downloads each Project chat once. (#13304)
- When ChatGPT refuses or changes the list of Projects, the sync ends as `partial`, says that some chats could not be listed, and still imports the rest. The next sync tries again. (#13304)

Contributed by @DaCal90.
