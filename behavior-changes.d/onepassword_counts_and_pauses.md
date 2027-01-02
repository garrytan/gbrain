---
kind: default
---
The 1Password sync now keeps within the daily limit of your 1Password account. A sync with many new keys pauses and goes on in the next hours by itself, and a key that its service refuses is tried again after 1, 2, 4 hours and so on instead of every hour. To try everything at once, run gbrain creds 1password sync. gbrain creds 1password status shows how many requests GBrain sent. Nothing for you to do.
