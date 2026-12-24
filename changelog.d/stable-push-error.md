**When the `stable` tag can't be moved, the log now shows GitHub's whole answer.**

### For contributors
- `scripts/promote-stable.ts` kept only git's last line, "failed to push some refs", which never names the reason.
- `scripts/master-preserved-allowlist.json` allows #14438 to put `rust-next.yml` and its test back to their v0.60.886.0 version.
