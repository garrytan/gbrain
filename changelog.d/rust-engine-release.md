**The opt-in Rust engine comes with the release: switch a brain over with one command on Mac or Linux, and back with another.**

<!-- readme-edit: says where the opt-in Rust engine is described -->

### Added

- Each release has the Rust engine's program for Mac and Linux, on Intel and ARM, about 3 MB. GBrain fetches it only for a brain that you switch over, so the download of GBrain itself stays as it was. Before a release is published, each program makes a brain on its own platform, saves and finds a note, and moves the brain over and back.
- [Use the Rust engine](docs/guides/rust-engine.md) says who it's for, what doesn't work yet, and how to switch and go back. PGLite and Postgres stay the default.
- If you go back to an earlier GBrain after a later one wrote something in your brain on the Rust engine that the earlier engine can't read, GBrain opens it with the later engine that is still on your machine. Only `gbrain engine back` needs the later GBrain then. Reported by @DaCal90.
- On the Rust engine, `gbrain transcripts archive status` says "on" only if `gbrain autopilot` really saves new chats, and `gbrain engine move` says how to turn that on. Reported by @DaCal90.
