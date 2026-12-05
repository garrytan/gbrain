---
kind: fix
---
Hermes user catalogs now build skill vectors when the brain has a supported embedding model and its key. A catalog build sends skill text to the configured embedding provider. With the Hermes resolver enabled, the resolver sends the current message, not the conversation history, to that provider. If the provider fails or times out, the resolver returns word matches. This change does not enable the resolver hook or model picker.
