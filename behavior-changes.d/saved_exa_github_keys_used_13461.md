---
kind: action
---
GBrain can now use the Exa and GitHub keys saved on the Connections page or with gbrain creds set. Before, they were stored and never used. Keys saved before this release stay off. To let gbrain dedupe --exa use a saved Exa key, run gbrain creds use exa on. A GitHub source without a token still reads nothing until you allow it: gbrain creds use github on --source <id> shows the public and private repositories it would read and asks first. A private repository you were not shown is never read with the saved key. EXA_API_KEY, GH_TOKEN, a GitHub App and a source's own token variable still win.
