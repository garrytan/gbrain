**Seven community-reported fixes across iMessage sync, signed storage links, port validation, DeepSeek defaults, atom auto-drain, skillpack scaffold, and managed Gmail loops.**

### Fixed
- **iMessage sync on large histories (#10780).** `gbrain sync` now passes `include_last_message=false` and `active_since` when listing iMessage chats so updated Apple helpers skip unused preview lookups, paginate every active chat by message time without hitting the 200-chat cap or response-size ceiling, and seek detail reads from `first_active_rowid` inclusively.
- **Signed storage link redaction (#11158).** Redacting an encoded credential value after `%3D` now stops before a following encoded `%26` or `%3F` separator in both whole-string and streaming modes, including HTML-escaped percent-encoded separators (`%26amp%3B`) and chunk-split boundaries.
- **Serve port validation (#10860).** `gbrain serve` now refuses any `--port` outside 1 to 65535 with `invalid_params` and exit 2 before opening the brain, both on the CLI (HTTP and stdio) and in direct server callers. Curated help number flags can now declare `min` and `max` integer bounds.
- **DeepSeek key-aware defaults (#10686).** Installs with only `DEEPSEEK_API_KEY` set now resolve DeepSeek tier defaults (`deepseek:deepseek-flash` and `deepseek:deepseek-v4-pro`) and report extraction ready without needing an explicit `chat_model` pin, while still honoring explicit file-plane pins and Anthropic or OpenAI precedence.
- **Atom auto-drain window continuations (#10674).** Autopilot now queues a same-day continuation when an automatic atom drain finishes cleanly at its window stop with zero failures and remaining backlog above threshold, using an indexed idempotency lookup bounded by the daily spend cap.
- **Skillpack scaffold audience check (#10306).** `gbrain skillpack scaffold` now passes the local brain's `serves` status (with a bounded probe timeout) to the shared-token notice on both the `--harness` and workspace routes so one-person brains stay silent.
- **Gmail loops before publication (#9011).** Managed Gmail sync now defers open-loop detection, grace holds, and extraction candidates for pending page writes until their publication commits while keeping historical backfill pipelined and flushing pending derivations before any staged checkpoint publishes.

<!-- behavior-change: serve_port_refuses_invalid -->
<!-- behavior-change: deepseek_key_tier_default -->
