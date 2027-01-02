---
kind: add
---
GBrain can now take your 1Password keys from your own 1Password Connect server, where no daily limit counts: gbrain creds 1password connect --server with its address. Where OP_CONNECT_HOST and OP_CONNECT_TOKEN are set and 1Password is connected already, GBrain asks that server from now on. And gbrain creds run starts a script with a saved key, so agents and scripts no longer have to ask 1Password for one. Nothing for you to do.
