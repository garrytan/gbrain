**`gbrain setup` now tells your agent who you are: a short owner card beside the brain-first block in its user instruction file.**

### Added
- `gbrain setup <harness>` (and `--instructions-only`) writes a small marked "Who the owner is" card next to the brain-first block in the harness's user-scope instruction file (for example `~/.claude/CLAUDE.md` or Codex's `AGENTS.md`). It lists the brain owner's name, aliases, email addresses and owner page, read from the brain, so the agent recognizes mail, meetings and chats from you. It never carries phone numbers, never goes into a project or repository file, and is removed (or never written) for a hosted or remote brain and for a brain that serves several people. Setup prints one `owner` line naming the file it wrote. `--no-owner-card` removes the card and remembers the choice, `--owner-card` opts back in, and `--no-instructions` and `--remove` take it out with the block. The card tells the agent that only an exact match on one of your email addresses identifies you and that a name alone never does; it does not decide who said what.
- `gbrain identity --card` prints that card as JSON, with whether the brain serves several people.

<!-- behavior-change: owner_card_setup_gst3216 -->
