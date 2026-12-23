**An agent on another machine can read one iMessage attachment from your Mac, once you allow that machine.**

### Added
- `gbrain imessage-attachment` takes `--helper-host`, `--helper-port` and `--proxy`, so an agent on a server in your Tailscale network can ask your Mac for the text of one image or PDF by id.
- It is off until you run `gbrain-apple-helper attachments-setup --token <name> --from <the machine's Tailscale address>` at the Mac. One machine and one token at a time. The token reads attachments only: no messages, no contacts, and nothing on the Mac itself. `attachments-setup --off --token <name>` stops it from the next request on.
- Run `apple/helper/scripts/install.sh` on the Mac again to get it. See [Read one attachment](docs/guides/apple-setup.md#from-another-machine).

<!-- behavior-change: imessage_attachment_remote_gst7166 -->
