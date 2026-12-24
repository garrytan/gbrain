**An agent you run through Agent Relay is no longer stopped ten minutes into a long task and reported as finished.** The ACP, Claude and Codex drivers counted ten minutes from the start of every turn and then interrupted the agent, also while it was working and reporting progress. With Claude Code the session ended there and read as `completed` with exit code 0, so an unfinished job looked done. If you gave a Relay session a task that ran longer than ten minutes, check what it finished: `gbrain relay session tail <session_id>` shows a `turn_timeout` or `prompt_timeout` error where it was cut off. The command prints 200 events at a time; `--from min_retained` starts at the oldest one that is still kept.

### Fixed
- A turn has no limit on its total length anymore. It is cancelled only after 30 minutes without a line of output from the agent; what it prints as errors (stderr) doesn't count. How long an approval stays open hasn't changed (#13496, part 2). To stop an agent that keeps going, use `gbrain relay session stop <session_id>`.

Contributed by @DaCal90, who found and reproduced this.

<!-- behavior-change: relay_turn_silence_limit_13496 -->
