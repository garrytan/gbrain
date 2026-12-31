---
kind: fix
---
GBrain's OpenClaw plugins no longer stop the gateway while they start a program. Before, every tool call that a rule in your agent policy covers started gbrain twice from the gateway itself, and each start stopped all agents for a moment: about 160 ms with 5 GB of memory in use. The plugins now start gbrain through OpenClaw's own helper process. What a rule blocks, asks about or lets through is unchanged, and the plugin that gbrain setup openclaw installs still works with an OpenClaw version that has no such helper (the @gbrain plugin from OpenClaw's plugin list needs OpenClaw 2026.12.18, which has it). An installed gateway gets this when you rerun the gbrain setup openclaw command that gbrain doctor shows and then restart the gateway.
