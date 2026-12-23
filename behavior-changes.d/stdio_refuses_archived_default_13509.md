---
kind: action
---
If the source your brain uses by default was archived, agents connected over stdio MCP now get the error unknown_source instead of empty search results, and their saves are refused. Before, they went on in the source default without saying so, so pages and memories saved since then are there: see them with gbrain list --source default. To end the error, bring the source back with gbrain sources restore <id>, choose another with gbrain sources default <id>, or clear the setting with gbrain config unset sources.default. If a .gbrain-source file names the archived source, change or delete that file. Once the source is back or the setting is changed, agents go on without a restart.
