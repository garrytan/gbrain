---
kind: fix
---
When a save over MCP is accepted but has not finished, and the call named no request_id, the reply now says retryable: false. It used to say the call could be retried, and repeating it without the id saves the same thing a second time. The reply names the id gbrain gave the write: check it with get_write_request, or repeat the call with that request_id. Calls that name a request_id are unchanged. edit_page, capture, add_timeline_entry, remember and forget now also accept wait_ms (up to 30000), which holds the reply until the save has finished.
