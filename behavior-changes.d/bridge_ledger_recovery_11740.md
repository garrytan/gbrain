---
kind: fix
---
When the remote stdio bridge loses a reply to log_action or policy_reserve after sending it, it now returns write_outcome_unknown with retryable set to false. Check get_action with the original request_id. If you sent no ID, do not resend. Check ledger_entries or ask the host owner to check for a duplicate spend or hold.
