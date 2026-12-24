**An agent you run through Agent Relay is no longer cancelled ten minutes into a long task.** The ACP, Claude and Codex drivers counted ten minutes from the start of every turn and then interrupted the agent, also while it was working and reporting progress. The answer was cut off, and a real Claude Code session ended there and read as `completed`.

### Fixed
- A turn has no limit on its total length anymore. It is cancelled only after 30 minutes in which the agent writes nothing at all, so a long build or an approval you answer late doesn't end it either (#13496, part 2). To stop an agent that keeps going, use `gbrain relay session stop <session_id> --mode interrupt_turn`.

Contributed by @DaCal90, who found and reproduced this.

<!-- behavior-change: relay_turn_silence_limit_13496 -->
