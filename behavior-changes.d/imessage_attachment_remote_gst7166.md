---
kind: add
---
New: an agent on one other machine in your Tailscale network, such as your server, can ask GBrain Helper on your Mac for the text of one iMessage attachment by id, with gbrain imessage-attachment and --helper-host. Nothing changes until you allow it at the Mac: update the helper with apple/helper/scripts/install.sh, save a new token without a scope, then run gbrain-apple-helper attachments-setup --token <name> --from <the machine's Tailscale address>. That token works only from that machine and reads attachments only, no messages or contacts. gbrain-apple-helper attachments-setup --off --token <name> turns it off from the next request on.
