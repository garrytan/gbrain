---
kind: fix
---
gbrain embed --stale now includes pending paid multimodal image and OCR work in its cost estimate, non-TTY consent prompt, and preflight --max-usd cap even when the text embedding provider is local and free, and adds --no-images to skip the automatic image sweep. Slash-delimited local model IDs such as ollama/llama3 and ollama/qwen3-embedding:8b now keep their local provider across boot, consent, and execution instead of falling back to a hosted provider.
