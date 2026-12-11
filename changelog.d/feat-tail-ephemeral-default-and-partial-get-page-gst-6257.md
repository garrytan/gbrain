**Default OpenClaw prompt-cache mode to `tail_ephemeral`, preserve full-page proactive pointers after partial `get_page` reads, and add a canonical registry completeness cue.**

<!-- behavior-change: prompt_cache_mode_tail_ephemeral_default_gst6257 -->

### Changed
- Default `context.prompt_cache_mode` and `pluginConfig.promptCacheMode` to `tail_ephemeral` with direct automatic `legacy` fallback on hosts lacking `before_model_request` grants, while preserving explicit `legacy` opt-out and explicit `tail_ephemeral` `before_prompt_build` fallback (GST-6257).

### Fixed
- Ignore partial, filtered, sliced, quarantined, or host-clipped `get_page`, `fetch`, and shell `gbrain get` reads in prior-context suppression so follow-up turns keep full-page proactive pointers while genuine full-page opens, literal `#line=` slugs, and `known_as_of` full reads continue suppressing repeats (GST-6257).
- Add a concise single-line completeness cue to OpenClaw and reflex proactive pointer and volunteered-page blocks so models skip redundant child-page opens when a full opened canonical registry already lists the complete answer, while staying explicit about partial or truncated reads (GST-6257).
