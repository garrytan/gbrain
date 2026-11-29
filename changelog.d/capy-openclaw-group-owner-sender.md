**In an OpenClaw group chat, a verified owner sender's own turns can now get owner-only skill suggestions, and every skill-resolver turn line says whether the sender was a verified owner sender.**

<!-- behavior-change: openclaw_group_owner_sender_v10 -->

### Changed
- With `--owner-sender` set, a turn in a group session whose sender passes every owner-sender check (a user turn OpenClaw does not mark as relayed or internal, a sender id in `--owner-sender` that the channel context does not contradict, and no `senderIsOwner: false` from OpenClaw) may get owner-only skill suggestions, such as mail or calendar skills. The group never gets the owner's operator rule, pins or session-start brief, and a missing, unmatched or contradicted sender fails closed. Channels, other people's DMs and sessions gbrain cannot place are unchanged.
- Every other turn in that group gets no owner-only skill and, while live, the `<owner_context_withdrawn>` block, whether it resolves, matches nothing, is skipped or times out, because the owner's earlier suggestions stay in the shared transcript.
- The owner's group turns rank against their own session dedupe and token budget, so they never suppress or spend anything for the group's other turns, and a retried attempt never hands one sender's remembered suggestions to another.

### Added
- Each turn line in `skill-index/logs/openclaw-<date>.jsonl` carries `owner_sender: true|false`, never the sender's id. `gbrain doctor --only skill_resolver` counts turns by it (lines from older plugin code count as `unrecorded`), the group turns from a verified owner sender, and `owner_skills_outside_owner`, the owner-only suggestions on any other non-owner turn, which should stay 0; anything else warns `skill_resolver_owner_skill_outside_owner` (an agent anyone can reach through its main session still reports `skill_resolver_owner_unverified` first).
- The plugin code is version 10: rerun the `gbrain setup openclaw` command you installed with and restart the gateway (`skill_resolver_plugin_outdated` until then).
