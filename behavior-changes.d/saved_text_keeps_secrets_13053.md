---
kind: fix
---
A page read shows a placeholder such as <REDACTED:github_token> where a note holds a secret. When an agent or the gbrain command line saves that text back, gbrain now keeps the stored secret instead of overwriting it with the placeholder, and the receipt says so in secrets_kept. If gbrain can't tell which secret a placeholder stands for, it saves nothing and says so. Leaving the placeholder out still deletes the secret, and putting other text there still replaces it.
