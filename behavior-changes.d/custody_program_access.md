---
kind: add
---
The owner can let a program ask about an encrypted credential by naming both in ~/.gbrain/custody-policy.yaml. A program that uses gbrain/credentials learns where the file is. An agent over MCP gets two read-only tools, credentials_list and credentials_status, which say only whether a granted credential is ready. Nothing is granted by default, no existing token gets the tools, and gbrain never hands out a secret. See docs/guides/credential-custody.md.
