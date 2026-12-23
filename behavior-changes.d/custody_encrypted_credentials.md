---
kind: add
---
gbrain custody keeps SSH private keys, rclone configurations and other small secret files encrypted on this machine, and makes backups of them that open on another machine with one recovery key that the owner keeps. Nothing changes until the owner runs gbrain custody init. It needs no account and no brain. Agents connected over MCP cannot use it, and it does not change gbrain creds or gbrain secrets. See docs/guides/credential-custody.md.
