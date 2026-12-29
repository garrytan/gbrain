---
kind: fix
---
A GBrain plugin that Codex installed from garrytan/gbrain@codex-plugin could never update, because Codex stops the download after 30 seconds. gbrain post-upgrade now changes the source of that one marketplace in Codex's config.toml to a small copy of the plugin, published with each release, and Codex gets the newest plugin the next time it starts. A marketplace added in any other way stays as it is.
