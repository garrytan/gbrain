---
kind: fix
---
Once encryption is on, GBrain also encrypts the saved sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage, which were readable files in ~/.gbrain/connectors before. It moves the ones you already have by itself and removes each readable file after the encrypted sign-in has worked once; nobody has to sign in again. gbrain custody doctor names what is still readable. Before you go back to an older GBrain, run gbrain creds decrypt, or that version shows these services as not connected until you return. Without encryption nothing changes.
