---
kind: default
---
Eligible personal host brains now auto-enroll private-by-default local execution history (forward-only, owner-local, zero remote readers) and automatically link already-authorized private voice references (`voice:v1:<sha256>`) with archived conversations via owner-private `raw_data`. Remote MCP publication (`mcp.publish_episodes`) remains off by default, and shared, unknown-audience, mounted, thin-client, and explicitly opted-out brains stay off with zero auto-capture. Opt out anytime with `gbrain config set episodes.personal_default.enabled false` or stop the enrolled partition with `gbrain episodes disable --source default --project personal`.
