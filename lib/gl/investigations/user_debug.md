# User Debug

Debug issues with a specific user's account, membership, or email delivery.

## Steps

1. **Lookup user:** `bin/gl call lookup_user '{"query": "<email or name>"}'`
2. **Check membership timeline:** `bin/gl sql "SELECT status, created_at, updated_at FROM memberships WHERE user_id = <id> ORDER BY updated_at DESC"`
3. **Check email delivery:** `bin/gl sql "SELECT event_type, COUNT(*) FROM email_events WHERE email = '<email>' GROUP BY event_type"`
4. **Check recent emails sent:** `bin/gl sql "SELECT subject, status, created_at FROM user_emails WHERE user_id = <id> ORDER BY created_at DESC LIMIT 10"`
5. **Check block list:** `bin/gl sql "SELECT * FROM block_list_matches WHERE user_id = <id>"`
6. **Check jobs:** `bin/gl call inspect_jobs '{"action": "failed"}'` — look for jobs related to this user
7. **Check logs:** `bin/gl call read_logs '{"pattern": "<email>", "lines": 100}'`
