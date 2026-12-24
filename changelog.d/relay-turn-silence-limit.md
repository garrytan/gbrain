**An agent you run through Agent Relay is no longer stopped ten minutes into a long task, and a cancelled task no longer reads as finished.** The ACP, Claude and Codex drivers counted ten minutes from the start of every turn and then interrupted the agent, also while it was working and reporting progress. With Claude Code the session ended there and read as `completed` with exit code 0, so an unfinished job looked done. If you gave a Relay session a task that ran longer than ten minutes, check what it finished: `gbrain relay session tail <session_id>` shows a `turn_timeout` or `prompt_timeout` error where it was cut off. The command prints 200 events at a time; `--from min_retained` starts at the oldest one that is still kept.

### Fixed
- A turn has no limit on its total length anymore. It is cancelled only after 30 minutes without a line of output from the agent; what it prints as errors (stderr) doesn't count. How long an approval stays open hasn't changed (#13496, part 2). To stop an agent that keeps going, use `gbrain relay session stop <session_id>`.
- A Claude Code, Codex or ACP session ends as `completed` only if its last turn finished. If that turn was cancelled, interrupted or cut off, for whatever reason, the session ends as `failed` with `error_code: turn_unfinished` and an exit code other than 0. The agent's own exit code is in `agent_exit_code`. A session you stop still ends as `cancelled`.
- Interrupting Claude Code with `gbrain relay session stop <session_id> --mode interrupt_turn` or `gbrain relay session steer <session_id> --mode interrupt_and_steer` stops only the current turn. Before, it ended the whole session without an error, and the next message was refused or never answered. Now the session keeps everything said so far and answers the next message.
- An ACP agent that answers after Relay gave up on its silent turn no longer loses that answer: it's saved in the session like any other.

Contributed by @DaCal90, who found and reproduced this.

<!-- behavior-change: relay_turn_silence_limit_13496 -->
