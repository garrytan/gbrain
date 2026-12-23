---
kind: breaking
exception: data-loss
---
gbrain now changes your crontab, OpenClaw's bootstrap script, the skill resolver and AGENTS.md only when it can read them exactly. If crontab -l fails, if one of them is not saved as UTF-8, or if you saved it while the command was running, gbrain autopilot --install and --uninstall, gbrain sources harden, gbrain maintain --schedule, gbrain skillpack migrate-fence, gbrain skillpack scrub-legacy-fence-rows and gbrain skillify scaffold leave it unchanged and say so, where they used to write damaged text back or replace your whole crontab. Save the file as UTF-8 (crontab -e for the crontab) and run the command again. gbrain compile-context with --target claude-code, openclaw or hermes now refuses to replace a file it did not write, such as a CLAUDE.md you wrote yourself, or its own file when you added text at the end. Move your text to another file, pass another path with --out, or use --target codex, which only keeps its own block in the file.
