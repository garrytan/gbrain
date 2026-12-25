---
kind: fix
---
An agent's guess no longer replaces what you said. When an agent saves its own conclusion (content_origin inferred), a tool's text (tool_output), or a fact that doesn't say where it came from, and it contradicts a note that is user_said or has no origin, both notes now stay current and are marked as disagreeing; the reply tells the agent. Before, the newer save ended the older note. Your own correction (user_said) still replaces the old value at once, and so does an unmarked save that names the note with replaces. An agent that updates facts without either will now see two current facts: it should pass content_origin user_said for what you said, or replaces with the old fact's id. Notes that were replaced before this version stay as they are.
