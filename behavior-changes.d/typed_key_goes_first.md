---
kind: add
---
An OpenAI, Anthropic, Gemini or Voyage key typed on the dashboard's Credentials page is now used before the server's own key from the environment or config.json, once the provider has accepted it. Removing it, switching it off or letting it expire brings the server's own key back. Keys saved before this version, with gbrain creds set, or by an import keep their place behind the server's key until someone types them on the page again.
