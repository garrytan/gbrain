---
important: data-loss
---
**Setting a transcript folder no longer stops gbrain from learning from your Claude Code and Codex sessions.**

### Fixed
- After `gbrain config set dream.synthesize.session_corpus_dir <folder>`, which `gbrain dream --help` tells you to run, the session hooks kept writing to `~/.gbrain/transcripts/corpus` and gbrain read only the new folder. Your sessions were never turned into facts, nothing said so, and after 90 days the unread files were deleted. The sweep, its `--retry-failed` and `--assign-corpus` repairs, `gbrain doctor` and `gbrain serve` now read both folders. Contributed by @DaCal90 (#13376).
- Captured sessions are read before loose transcripts, the oldest first. Files whose source gbrain can't tell no longer use up the 20 files a sweep takes.
- A mounted brain no longer reads your own sessions. Until now, a mounted brain that named no session folder of its own read the host's, and facts from your private sessions could end up in a brain you share. It now learns only from the folder its own settings name, so **a mounted brain that names none reads no session files at all.** To give it one, run `gbrain --brain <id> config set dream.synthesize.session_corpus_dir <folder>`.
- `gbrain doctor` names captured sessions that have waited unread for more than 60 days.

**If you set this key,** you have nothing to do. Sessions that are still on disk are read by the next sweeps, 20 files at a time. Sessions the hooks already deleted can't be recovered from that folder. If the conversation archive was on, its copy of the conversation is still where it was.
