---
kind: fix
---
When OpenClaw continues a chat by itself, for example after a background command has finished, GBrain's skill plugin now keeps the pinned skills and the operator rule that the last user turn in that chat got. Before, it left them out, which changed the system prompt and cost Claude its earlier thinking. A turn that belongs to someone else, or whose answer goes to someone else's chat, does not get the owner's rule or pins. Run gbrain setup openclaw again and restart the OpenClaw gateway once to get the new plugin code.
